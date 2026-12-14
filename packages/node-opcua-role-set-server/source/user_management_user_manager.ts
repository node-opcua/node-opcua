/**
 * @module node-opcua-role-set-server
 *
 * Bridges an {@link IUserManagementStore} (and an optional role
 * {@link IIdentityMappingStore}) to the OPC UA server `userManager` interface so
 * that CreateSession / ActivateSession authenticate against the managed users.
 *
 * It records the StatusCode of the **last authentication** — in particular
 * `Good_PasswordChangeRequired` for a user that must change the password
 * (OPC 10000-18 §5.2.8). Because the OPC UA stack does not propagate that code
 * into the ActivateSession response, the status is recorded here:
 *  - per **session** ({@link IManagedUserManager.getSessionAuthStatus}),
 *    keyed by the SessionId the client also holds, so it can be observed in the
 *    context of the very session that activated;
 *  - per **user** ({@link IManagedUserManager.lastAuthStatus}) for convenience.
 *
 * The server `userManager` invokes `isValidUser` with `this` bound to the
 * ServerSession, which is how the SessionId is captured (non-breaking).
 */
import { WellKnownRoles } from "node-opcua-constants";
import { makeNodeId, type NodeId, type NodeIdLike } from "node-opcua-nodeid";
import type { AnyUserIdentityToken, IIdentityMappingStore, IUserManagementStore } from "node-opcua-role-set-common";
import { type StatusCode, StatusCodes } from "node-opcua-status-code";
import { type IdentityMappingRuleType, UserConfigurationMask, UserNameIdentityToken } from "node-opcua-types";

/** The subset of the ServerSession that `isValidUserAsync` is bound to (`this`). */
interface SessionThis {
    getSessionId?(): NodeId;
    /** Set so ActivateSession returns Good_PasswordChangeRequired (node-opcua-server). */
    passwordChangeRequired?: boolean;
}

/** node-opcua's callback-style credential check (`ValidUserAsyncFunc`). */
type ValidUserCallback = (err: Error | null, isAuthorized?: boolean) => void;

export interface IManagedUserManager {
    /**
     * Validate credentials (async, callback-style — the shape node-opcua's
     * `isValidUserAsync` option expects, so an external verifier can be plugged
     * in). Invokes the callback with `true` for Good and Good_PasswordChangeRequired.
     */
    isValidUserAsync(this: SessionThis, userName: string, password: string, callback: ValidUserCallback): void;
    /** Resolve the Roles granted to a user (only Anonymous while a change is required). */
    getUserRoles(userName: string): NodeId[];
    /**
     * The IdentityMappingRules configured for a Role. The server core binds each
     * Role's `Identities` Property to this, so it stays in sync with the same
     * identity store that drives {@link getUserRoles} — one source of truth.
     */
    getIdentitiesForRole(role: NodeId): IdentityMappingRuleType[];
    /**
     * StatusCode recorded at activation for the given session — `Good`,
     * `Good_PasswordChangeRequired`, or a `Bad_*` code. Pass the SessionId the
     * client holds (`clientSession.sessionId`). `undefined` if never activated.
     */
    getSessionAuthStatus(sessionId: NodeIdLike): StatusCode | undefined;
    /** StatusCode of the last authentication for each user (convenience). */
    readonly lastAuthStatus: ReadonlyMap<string, StatusCode>;
}

const has = (mask: number, bit: number): boolean => (mask & bit) === bit;

/** Options of {@link createUserManager}. */
export interface CreateUserManagerOptions {
    /**
     * Whether `getUserRoles(userName)` reads the Roles of that name from the
     * identity store. Default `true`: the user manager answers by name, so a
     * session matches by the name it carries (an X509 session by its certificate
     * CN), as for any plain `userManager`.
     *
     * With `false`, `getUserRoles` returns the Anonymous Role for a user who must
     * change the password, and no Role otherwise. The Roles then come from the
     * `RoleSetResolver` that `installRoleSet` registers: it sees the real identity
     * token and the session context, so the Role restrictions apply.
     */
    resolveRolesByName?: boolean;
}

/**
 * Create a server `userManager` backed by the given user store. By default,
 * Roles are resolved by name from `identityStore` (a UserName identity rule per
 * user); while a user must change the password, only the Anonymous Role is
 * granted. See {@link CreateUserManagerOptions.resolveRolesByName}.
 */
export function createUserManager(
    userStore: IUserManagementStore,
    identityStore: IIdentityMappingStore,
    options?: CreateUserManagerOptions
): IManagedUserManager {
    const resolveRolesByName = options?.resolveRolesByName !== false;
    const lastAuthStatus = new Map<string, StatusCode>();
    const statusBySession = new Map<string, StatusCode>();
    const anonymousOnly = (): NodeId[] => [makeNodeId(WellKnownRoles.Anonymous)];

    return {
        lastAuthStatus,

        getSessionAuthStatus(sessionId: NodeIdLike): StatusCode | undefined {
            return statusBySession.get(sessionId.toString());
        },

        isValidUserAsync(this: SessionThis, userName: string, password: string, callback: ValidUserCallback): void {
            // `this` is the ServerSession; the arrow callbacks below preserve it
            // across the async boundary.
            userStore.authenticate(userName, password).then(
                (result) => {
                    lastAuthStatus.set(userName, result.statusCode);
                    // key the status by the SessionId the client also holds, so the
                    // outcome can be observed per session.
                    const sessionId = this?.getSessionId?.();
                    if (sessionId) {
                        statusBySession.set(sessionId.toString(), result.statusCode);
                    }
                    // flag the session so ActivateSession returns Good_PasswordChangeRequired
                    if (this) {
                        this.passwordChangeRequired = result.statusCode === StatusCodes.GoodPasswordChangeRequired;
                    }
                    callback(
                        null,
                        result.statusCode === StatusCodes.Good || result.statusCode === StatusCodes.GoodPasswordChangeRequired
                    );
                },
                (err: unknown) => callback(err instanceof Error ? err : new Error(String(err)))
            );
        },

        getUserRoles(userName: string): NodeId[] {
            const user = userStore.getUsers().find((u) => u.userName === userName);
            if (user && has(user.userConfiguration, UserConfigurationMask.MustChangePassword)) {
                return anonymousOnly();
            }
            if (!resolveRolesByName) {
                return [];
            }
            const token: AnyUserIdentityToken = new UserNameIdentityToken({ userName });
            return identityStore.resolveRoles(token);
        },

        getIdentitiesForRole(role: NodeId): IdentityMappingRuleType[] {
            // Backs each Role's `Identities` Property via the server core, from the
            // same store as getUserRoles — so the two can never drift apart.
            return identityStore.getIdentitiesForRole(role);
        }
    };
}

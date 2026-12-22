/**
 * @module node-opcua-server
 */
import type {
    IAddressSpace,
    ISessionContext,
    RolePermissionTypeOptions,
    UAMethod,
    UAObject,
    UAVariable
} from "node-opcua-address-space";
import {
    checkKeyRingState,
    type KeyRingStateRejection,
    SecurityGroupKeyRing,
    type SecurityGroupKeyRingState
} from "node-opcua-common";
import { MethodIds, ObjectIds, ObjectTypeIds } from "node-opcua-constants";
import { NodeClass } from "node-opcua-data-model";
import { make_warningLog } from "node-opcua-debug";
import { resolveNodeId } from "node-opcua-nodeid";
import { StatusCodes } from "node-opcua-status-code";
import { type CallMethodResultOptions, MessageSecurityMode, PermissionType } from "node-opcua-types";
import { DataType, Variant, VariantArrayType } from "node-opcua-variant";

/**
 * The options of one SecurityGroup of a {@link PubSubKeyService}.
 *
 * @unstable The shape of this interface can change in any release. See `EXPERIMENTAL.md`.
 */
export interface SecurityGroupOptions {
    /**
     * The SecurityGroupId. It is also the BrowseName of the SecurityGroup Object:
     * OPC 10000-14 v1.05 §6.2.12.2 requires that the two are the same.
     */
    securityGroupId: string;
    /** The SecurityPolicy of the group. It must be a PubSub SecurityPolicy. */
    securityPolicyUri: string;
    /** The lifetime of one key, in milliseconds. */
    keyLifetime: number;
    /** The number of future keys that the service gives to a caller (OPC 10000-14 v1.05 §8.4.1). */
    maxFutureKeyCount: number;
    /** The number of past keys that the service keeps (OPC 10000-14 v1.05 §8.4.1). */
    maxPastKeyCount: number;
    /**
     * The RolePermissions of the SecurityGroup Object (OPC 10000-14 v1.05 §6.2.12.2, §8.3.2).
     * Only a Role that has the permission Call gets keys. The default is an empty list: no Role gets
     * keys, and this includes the Anonymous Role.
     */
    rolePermissions?: RolePermissionTypeOptions[];
    /**
     * The SecurityTokenId of the first key: 1 by default. An integer from 1 to 0xFFFFFFFF.
     * Use it to test the restart at 1 after 0xFFFFFFFF (OPC 10000-14 v1.05 §8.3.2, FirstTokenId),
     * or for a server that continues after a SecurityTokenId that it kept. Like the rest of this
     * interface, it is unstable.
     *
     * It is the first number only when there is no usable state from the `keyStore`. When the store
     * gives a usable state, the group continues with the keys of that state and this value is not
     * used. An application that wants new keys above a number gives no state, and sets this value.
     */
    firstTokenId?: number;
}

/**
 * A place where the keys of the SecurityGroups stay across a restart of the server.
 *
 * The state has the keys. The store must protect it like any other secret.
 *
 * @unstable The shape of this interface can change in any release. See `EXPERIMENTAL.md`.
 */
export interface SecurityGroupKeyStore {
    /**
     * Called one time, when the service makes the group. It is synchronous: an application with an
     * asynchronous storage reads the state before it makes the group. An error that it throws stops
     * the creation of the group, and no node is made.
     */
    load(securityGroupId: string): SecurityGroupKeyRingState | undefined;
    /**
     * Called before the service gives new keys to a caller. The service gives the keys only after the
     * promise resolves, so the promise must resolve only when the state is durable. A rejection or an
     * error gives `BadInternalError` to the callers that wait, and the next call tries again.
     */
    save(securityGroupId: string, state: SecurityGroupKeyRingState): Promise<void> | void;
}

/**
 * The options of {@link installPubSubKeyService}.
 *
 * @unstable The shape of this interface can change in any release. See `EXPERIMENTAL.md`.
 */
export interface PubSubKeyServiceOptions {
    /** The SecurityGroups to make at once. */
    securityGroups?: SecurityGroupOptions[];
    /** The clock, in milliseconds, that every key ring uses. Tests set it. */
    clock?: () => number;
    /** The source of a new key, for every key ring. Tests set it. */
    makeKey?: (securityPolicyUri: string) => Buffer;
    /**
     * Where the keys stay across a restart. The default is no store: the keys exist only in memory.
     * A second call on the same address space can give the same store, or none. Another store throws.
     */
    keyStore?: SecurityGroupKeyStore;
    /**
     * Called when the store gives a state that cannot be used for a new group. The service then makes
     * new keys. The first call of {@link installPubSubKeyService} on an address space sets this callback.
     */
    onKeyStateRejected?: (securityGroupId: string, reason: KeyRingStateRejection) => void;
}

interface SecurityGroupEntry {
    options: SecurityGroupOptions;
    ring: SecurityGroupKeyRing;
    node: UAObject;
    /** The highest revision of the ring that the store has saved. */
    savedRevision: number;
    /** The save that runs now, if any. */
    saving?: Promise<void>;
}

const warningLog = make_warningLog("pubsub_key_service");
const MAX_UINT32 = 0xffffffff;

/** The first SecurityTokenId after the last key of a state that cannot be used, or `undefined`. */
function tokenIdAfter(state: unknown): number | undefined {
    const s = state as Partial<SecurityGroupKeyRingState> | null;
    const isToken = (v: unknown): boolean => typeof v === "number" && Number.isInteger(v) && v >= 1 && v <= MAX_UINT32;
    if (typeof s !== "object" || s === null || !Array.isArray(s.keys) || s.keys.length === 0) {
        return undefined;
    }
    if (!isToken(s.firstTokenId) || !isToken(s.currentTokenId)) {
        return undefined;
    }
    const last = (((s.firstTokenId as number) - 1 + s.keys.length - 1) % MAX_UINT32) + 1;
    return (last % MAX_UINT32) + 1;
}

const services = new WeakMap<IAddressSpace, PubSubKeyService>();

/** One text for each entry, in a fixed order: the order of a RolePermissions list is not significant. */
function normalizeRolePermissions(rolePermissions: RolePermissionTypeOptions[] | undefined): string[] {
    return (rolePermissions ?? []).map((r) => `${resolveNodeId(r.roleId ?? 0).toString()}=${r.permissions ?? 0}`).sort();
}

function sameRolePermissions(a: RolePermissionTypeOptions[] | undefined, b: RolePermissionTypeOptions[] | undefined): boolean {
    const na = normalizeRolePermissions(a);
    const nb = normalizeRolePermissions(b);
    return na.length === nb.length && na.every((value, index) => value === nb[index]);
}

/**
 * The SecurityGroups of a server and the keys that they hold.
 *
 * Get one with {@link installPubSubKeyService}.
 *
 * @unstable The shape of this class can change in any release. See `EXPERIMENTAL.md`.
 */
export class PubSubKeyService {
    readonly #addressSpace: IAddressSpace;
    readonly #securityGroupsFolder: UAObject;
    readonly #clock?: () => number;
    readonly #makeKey?: (securityPolicyUri: string) => Buffer;
    readonly #keyStore?: SecurityGroupKeyStore;
    readonly #onKeyStateRejected?: (securityGroupId: string, reason: KeyRingStateRejection) => void;
    readonly #groups = new Map<string, SecurityGroupEntry>();

    /** @internal Use {@link installPubSubKeyService}. */
    constructor(
        addressSpace: IAddressSpace,
        securityGroupsFolder: UAObject,
        getSecurityKeysMethod: UAMethod,
        options: PubSubKeyServiceOptions
    ) {
        this.#addressSpace = addressSpace;
        this.#securityGroupsFolder = securityGroupsFolder;
        this.#clock = options.clock;
        this.#makeKey = options.makeKey;
        this.#keyStore = options.keyStore;
        this.#onKeyStateRejected = options.onKeyStateRejected;
        getSecurityKeysMethod.bindMethod((inputArguments: Variant[], context: ISessionContext) =>
            this.#getSecurityKeys(inputArguments, context)
        );
    }

    /** @internal The store that the first call of {@link installPubSubKeyService} gave, if any. */
    get keyStore(): SecurityGroupKeyStore | undefined {
        return this.#keyStore;
    }

    /**
     * Make a SecurityGroup, or complete the one that has this SecurityGroupId.
     *
     * A call with the same values as before returns the Object that exists. A call with other values
     * for an existing SecurityGroupId throws: the keys of a group must not change without a notice.
     * The values include `firstTokenId` (an absent value is 1) and `rolePermissions` (an absent
     * list is the empty list, and the order of the list is not significant). To change the RolePermissions of an existing group, call
     * `setRolePermissions` on its node: this call does not change them.
     *
     * For a new group, and when the service has a `keyStore`, the service calls `keyStore.load` one
     * time. A usable state gives the keys of the group, and `firstTokenId` is not used. A state that
     * cannot be used goes to `onKeyStateRejected`, and the group gets new keys: the first new
     * SecurityTokenId follows the last one of the state when the state has valid token numbers.
     * An error of `load` is not caught, and no node is made.
     */
    addSecurityGroup(options: SecurityGroupOptions): UAObject {
        if (typeof options.securityGroupId !== "string" || options.securityGroupId.length === 0) {
            throw new Error("securityGroupId must be a string that is not empty");
        }

        const existing = this.#groups.get(options.securityGroupId);
        if (existing) {
            // The values of an existing group were checked when it was made: equal values are valid.
            const old = existing.options;
            if (
                old.securityPolicyUri !== options.securityPolicyUri ||
                old.keyLifetime !== options.keyLifetime ||
                old.maxFutureKeyCount !== options.maxFutureKeyCount ||
                old.maxPastKeyCount !== options.maxPastKeyCount ||
                (old.firstTokenId ?? 1) !== (options.firstTokenId ?? 1) ||
                !sameRolePermissions(old.rolePermissions, options.rolePermissions)
            ) {
                throw new Error(`SecurityGroup "${options.securityGroupId}" exists with other values`);
            }
            return existing.node;
        }

        const ringOptions = {
            securityPolicyUri: options.securityPolicyUri,
            keyLifetime: options.keyLifetime,
            maxFutureKeyCount: options.maxFutureKeyCount,
            maxPastKeyCount: options.maxPastKeyCount,
            firstTokenId: options.firstTokenId,
            clock: this.#clock,
            makeKey: this.#makeKey
        };
        // The ring checks the values: a bad value throws before the service makes a node.
        // Without a store, or without a state, this is a ring as before.
        const loaded = this.#keyStore?.load(options.securityGroupId) ?? undefined;
        let ring: SecurityGroupKeyRing;
        if (loaded === undefined) {
            ring = new SecurityGroupKeyRing(ringOptions);
        } else {
            const reason = checkKeyRingState(loaded, {
                securityPolicyUri: options.securityPolicyUri,
                keyLifetime: options.keyLifetime,
                now: (this.#clock ?? Date.now)()
            });
            if (reason === undefined) {
                ring = new SecurityGroupKeyRing({ ...ringOptions, state: loaded });
            } else {
                this.#onKeyStateRejected?.(options.securityGroupId, reason);
                ring = new SecurityGroupKeyRing({ ...ringOptions, firstTokenId: tokenIdAfter(loaded) ?? options.firstTokenId });
            }
        }

        const namespace = this.#addressSpace.getOwnNamespace();
        let node = this.#securityGroupsFolder.getChildByName(options.securityGroupId, namespace.index) as UAObject | null;
        if (!node) {
            const securityGroupType = this.#addressSpace.findObjectType(resolveNodeId(ObjectTypeIds.SecurityGroupType));
            if (!securityGroupType) {
                throw new Error("the address space has no SecurityGroupType");
            }
            node = securityGroupType.instantiate({
                browseName: { name: options.securityGroupId, namespaceIndex: namespace.index },
                componentOf: this.#securityGroupsFolder
            });
        }
        const setProperty = (name: string, dataType: DataType, value: string | number) => {
            const property = node?.getChildByName(name) as UAVariable | null;
            if (!property) {
                throw new Error(`the SecurityGroup has no Property ${name}`);
            }
            property.setValueFromSource(new Variant({ dataType, value }));
        };
        // OPC 10000-14 v1.05 §8.4.1: the five mandatory Properties of SecurityGroupType
        setProperty("SecurityGroupId", DataType.String, options.securityGroupId);
        setProperty("KeyLifetime", DataType.Double, options.keyLifetime);
        setProperty("SecurityPolicyUri", DataType.String, options.securityPolicyUri);
        setProperty("MaxFutureKeyCount", DataType.UInt32, options.maxFutureKeyCount);
        setProperty("MaxPastKeyCount", DataType.UInt32, options.maxPastKeyCount);
        node.setRolePermissions(options.rolePermissions ?? []);

        this.#groups.set(options.securityGroupId, { options: { ...options }, ring, node, savedRevision: 0 });
        return node;
    }

    /**
     * Wait until the store has a state with at least this revision. One save runs at a time for a
     * group. A caller that needs a newer revision waits for the save that runs, and then asks again.
     * Rejects when a save fails.
     */
    async #saved(
        securityGroupId: string,
        entry: SecurityGroupEntry,
        revision: number,
        keyStore: SecurityGroupKeyStore
    ): Promise<void> {
        while (entry.savedRevision < revision) {
            if (!entry.saving) {
                const running = this.#saveOnce(securityGroupId, entry, keyStore).finally(() => {
                    entry.saving = undefined;
                });
                entry.saving = running;
            }
            await entry.saving;
        }
    }

    async #saveOnce(securityGroupId: string, entry: SecurityGroupEntry, keyStore: SecurityGroupKeyStore): Promise<void> {
        // the state and the revision are taken together, before the first await
        const revision = entry.ring.revision;
        const state = entry.ring.getState();
        try {
            await keyStore.save(securityGroupId, state);
        } catch (err) {
            // never the state: it has the keys
            warningLog(`the key store could not save the keys of SecurityGroup "${securityGroupId}": ${(err as Error)?.message}`);
            throw err;
        }
        entry.savedRevision = Math.max(entry.savedRevision, revision);
    }

    /** The body of the Method GetSecurityKeys (OPC 10000-14 v1.05 §8.3.2). */
    async #getSecurityKeys(inputArguments: Variant[], context: ISessionContext): Promise<CallMethodResultOptions> {
        // §8.3.2 Method Result Codes: BadSecurityModeInsufficient, "Encryption is required for this Method".
        if (context.session?.channel?.securityMode !== MessageSecurityMode.SignAndEncrypt) {
            return { statusCode: StatusCodes.BadSecurityModeInsufficient };
        }
        // The Method call path has checked the count and the types of the arguments already
        // (BadArgumentsMissing, BadTooManyArguments, BadTypeMismatch).
        const [groupId, startingTokenId, requestedKeyCount] = inputArguments;
        const entry = this.#groups.get(groupId.value as string);
        if (!entry) {
            return { statusCode: StatusCodes.BadNotFound };
        }
        // §8.3.2 requires the Call Permission of the user in the RolePermissions of the SecurityGroup.
        // A Session whose user resolves to no Role has no such permission.
        if (context.getCurrentUserRoles().length === 0 || !context.checkPermission(entry.node, PermissionType.Call)) {
            return { statusCode: StatusCodes.BadUserAccessDenied };
        }
        const result = entry.ring.getSecurityKeys(startingTokenId.value as number, requestedKeyCount.value as number);
        if (this.#keyStore) {
            // The keys leave only after the store has the keys that the ring made: a restart must
            // give the same bytes for the same SecurityTokenId.
            try {
                await this.#saved(groupId.value as string, entry, entry.ring.revision, this.#keyStore);
            } catch {
                return { statusCode: StatusCodes.BadInternalError };
            }
        }
        return {
            statusCode: StatusCodes.Good,
            outputArguments: [
                new Variant({ dataType: DataType.String, value: result.securityPolicyUri }),
                new Variant({ dataType: DataType.UInt32, value: result.firstTokenId }),
                new Variant({ dataType: DataType.ByteString, arrayType: VariantArrayType.Array, value: result.keys }),
                new Variant({ dataType: DataType.Double, value: result.timeToNextKey }),
                new Variant({ dataType: DataType.Double, value: result.keyLifetime })
            ]
        };
    }
}

/**
 * Give a server the SecurityGroups of PubSub and the Method `GetSecurityKeys`
 * (OPC 10000-14 v1.05 §8.3.2).
 *
 * The Method answers only on a SignAndEncrypt channel, and only to a user whose Role has the
 * permission Call on the SecurityGroup. A second call on the same address space returns the same
 * service and adds the new groups. A server that never calls this function does not change.
 *
 * @unstable The shape of this function can change in any release. See `EXPERIMENTAL.md`.
 */
export function installPubSubKeyService(addressSpace: IAddressSpace, options: PubSubKeyServiceOptions = {}): PubSubKeyService {
    let service = services.get(addressSpace);
    if (service && options.keyStore !== undefined && options.keyStore !== service.keyStore) {
        throw new Error("installPubSubKeyService: the service of this address space has another keyStore");
    }
    if (!service) {
        const publishSubscribe = addressSpace.findNode(resolveNodeId(ObjectIds.PublishSubscribe));
        const securityGroupsFolder = addressSpace.findNode(resolveNodeId(ObjectIds.PublishSubscribe_SecurityGroups));
        if (!publishSubscribe || !securityGroupsFolder || securityGroupsFolder.nodeClass !== NodeClass.Object) {
            throw new Error(
                "installPubSubKeyService: the address space has no PublishSubscribe object with a SecurityGroups folder"
            );
        }
        const method = addressSpace.findNode(resolveNodeId(MethodIds.PublishSubscribe_GetSecurityKeys)) as UAMethod | null;
        if (!method || method.nodeClass !== NodeClass.Method) {
            throw new Error("installPubSubKeyService: the address space has no Method PublishSubscribe.GetSecurityKeys");
        }
        service = new PubSubKeyService(addressSpace, securityGroupsFolder as UAObject, method, options);
        services.set(addressSpace, service);
    }
    for (const group of options.securityGroups ?? []) {
        service.addSecurityGroup(group);
    }
    return service;
}

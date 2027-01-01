/**
 * Rust-backed address space adapter for node-opcua (US-14.9).
 *
 * Wraps the NAPI CompactSpace (rust-opcua/address-space-napi) and provides
 * a node-opcua-like API. The Rust backend handles storage, fill, and the
 * full US-14.5 authorization engine; this adapter handles type conversion
 * and the JS-facing API.
 *
 * Benchmark (100k nodes, Apple Silicon):
 *   Fill:  85x faster than TS compact store (189ms vs 16s)
 *   Memory: 2.4x less (0.41KB vs 0.97KB per node)
 *   Read:  TS 9.7x faster (NAPI boundary + blob decode overhead)
 *
 * @module node-opcua-address-space-rust
 */

import { DataValue } from "node-opcua-data-value";
import { NodeId, NodeIdLike, resolveNodeId } from "node-opcua-nodeid";
import { StatusCode, StatusCodes } from "node-opcua-status-code";
import { DataType, Variant } from "node-opcua-variant";

// ─── NAPI boundary types (match index.d.ts from napi build) ───

export interface JsNodeHandle {
    index: number;
    generation: number;
}

export interface JsBatchEncoded {
    data: Buffer;
    offsets: number[];
}

export interface JsSessionInfo {
    roles: string[];
    securityMode: number;
}

export interface JsSessionContext {
    session?: JsSessionInfo;
    preferredLocales: string[];
}

export interface JsRolePermission {
    roleId: string;
    permissions: number;
}

export interface JsNamespaceDefaults {
    accessRestrictions: number;
    rolePermissions?: JsRolePermission[];
}

export interface JsAddVariableOptions {
    nodeId?: string;
    browseName: string;
    value: number;
    accessLevel?: number;
    userAccessLevel?: number;
    accessLevelEx?: number;
    accessRestrictions?: number;
    rolePermissions?: JsRolePermission[];
}

interface CompactSpaceNAPI {
    registerNamespace(uri: string): number;
    setDefaultNamespace(index: number): void;
    addVariable(nodeId: string | null | undefined, browseName: string, value: number): JsNodeHandle;
    addVariableWithOptions(options: JsAddVariableOptions): JsNodeHandle;
    readValue(handle: JsNodeHandle): number;
    readValueEncoded(handle: JsNodeHandle): Buffer;
    readValuesBatch(handles: JsNodeHandle[]): number[];
    readValuesEncodedBatch(handles: JsNodeHandle[]): JsBatchEncoded;
    setUnresolvedPermissionPolicy(policy: string): void;
    setNamespaceDefaults(namespaceIndex: number, defaults: JsNamespaceDefaults): void;
    checkRead(ctx: JsSessionContext, handle: JsNodeHandle): number;
    checkWrite(ctx: JsSessionContext, handle: JsNodeHandle): number;
    checkHistoryRead(ctx: JsSessionContext, handle: JsNodeHandle): number;
    getUserAccessLevel(ctx: JsSessionContext, handle: JsNodeHandle): number;
    canBrowse(ctx: JsSessionContext, handle: JsNodeHandle): boolean;
    isAccessRestricted(ctx: JsSessionContext, handle: JsNodeHandle): boolean;
    getPermissions(ctx: JsSessionContext, handle: JsNodeHandle): number;
}

interface CompactSpaceConstructor {
    new (): CompactSpaceNAPI;
}

function loadNAPI(): CompactSpaceConstructor {
    const path = process.env.RUST_OPCUA_NAPI_PATH
        ?? "/Users/etienne/sterfive/rust-opcua/address-space-napi/index.js";
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const mod = require(path);
    return mod.CompactSpace;
}

// ─── Public types ───

export interface RustAddressSpaceOptions {
    /** Path to the NAPI index.js (default: rust-opcua/address-space-napi/index.js) */
    napiPath?: string;
}

/** MessageSecurityMode enum values (OPC 10000-4). */
export enum MessageSecurityMode {
    Invalid = 0,
    None = 1,
    Sign = 2,
    SignAndEncrypt = 3,
}

/** Session context for authorization decisions. Mirrors node-opcua's ISessionContext. */
export interface SessionContext {
    /** `undefined` = in-process caller (granted everything, restricted nothing). */
    session?: {
        /** Role NodeIds (e.g. [resolveNodeId("ns=0;i=15680")] for operator). */
        roles: NodeId[];
        /** The channel's message security mode. */
        securityMode: MessageSecurityMode;
    };
    /** Reserved for localized-text selection; not evaluated yet. */
    preferredLocales?: string[];
}

export interface RolePermission {
    /** Role NodeId. */
    roleId: NodeIdLike;
    /** PermissionType bitmask. */
    permissions: number;
}

export interface NamespaceDefaults {
    /** AccessRestrictionType bitmask. */
    accessRestrictions: number;
    /** `undefined` = no policy at all (the unresolved policy decides). */
    rolePermissions?: RolePermission[];
}

export interface AddVariableOptions {
    /** NodeId — omitted for auto-generation, "i=234" for shorthand, "ns=X;i=N" for full */
    nodeId?: NodeIdLike;
    browseName: string;
    namespaceIndex?: number;
    value?: number;
    dataType?: DataType;
    accessLevel?: number;
    userAccessLevel?: number;
    accessLevelEx?: number;
    accessRestrictions?: number;
    rolePermissions?: RolePermission[];
}

// ─── Helpers ───

function toJsSessionContext(ctx: SessionContext): JsSessionContext {
    return {
        session: ctx.session
            ? {
                  roles: ctx.session.roles.map((r) => r.toString()),
                  securityMode: ctx.session.securityMode,
              }
            : undefined,
        preferredLocales: ctx.preferredLocales ?? [],
    };
}

function toJsRolePermissions(rps: RolePermission[]): JsRolePermission[] {
    return rps.map((rp) => ({
        roleId: typeof rp.roleId === "string" ? rp.roleId : rp.roleId.toString(),
        permissions: rp.permissions,
    }));
}

// ─── Adapter ───

/**
 * Rust-backed address space.
 *
 * Provides a node-opcua-like API over the Rust CompactAddressSpace.
 * Storage, fill, and the full US-14.5 authorization engine run in Rust;
 * this class handles type conversion and the JS-facing API.
 *
 * @example
 * ```ts
 * const space = new RustAddressSpace();
 * const ns = space.registerNamespace("urn:demo");
 * space.setDefaultNamespace(ns);
 *
 * // Auto NodeId
 * const h1 = space.addVariable({ browseName: "Temp", value: 42.5 });
 *
 * // With access control
 * const h2 = space.addVariable({
 *     browseName: "Pressure",
 *     value: 101.3,
 *     accessLevel: 0x03,
 *     userAccessLevel: 0x01,
 *     accessRestrictions: 0x01, // SigningRequired
 *     rolePermissions: [
 *         { roleId: "ns=0;i=15680", permissions: 33 }, // operator: Browse|Read
 *     ],
 * });
 *
 * // Authorization
 * const ctx: SessionContext = {
 *     session: {
 *         roles: [resolveNodeId("ns=0;i=15680")], // operator
 *         securityMode: MessageSecurityMode.Sign,
 *     },
 * };
 * const status = space.checkRead(ctx, h2); // StatusCodes.Good
 * const ual = space.getUserAccessLevel(ctx, h2); // effective UserAccessLevel
 * ```
 */
export class RustAddressSpace {
    private readonly _space: CompactSpaceNAPI;
    private readonly _namespaces: string[] = [];
    private readonly _handleToNodeId = new Map<string, NodeId>();

    constructor(options: RustAddressSpaceOptions = {}) {
        if (options.napiPath) {
            process.env.RUST_OPCUA_NAPI_PATH = options.napiPath;
        }
        const CompactSpace = loadNAPI();
        this._space = new CompactSpace();
    }

    // ─── Namespaces ───

    /** Register a namespace URI, returns its index. */
    public registerNamespace(uri: string): number {
        const index = this._space.registerNamespace(uri);
        this._namespaces[index] = uri;
        return index;
    }

    /** Get the namespace URI for an index. */
    public getNamespaceUri(index: number): string | undefined {
        return this._namespaces[index];
    }

    /** Set the default namespace for shorthand/auto NodeIds. */
    public setDefaultNamespace(index: number): void {
        this._space.setDefaultNamespace(index);
    }

    // ─── Node creation ───

    /**
     * Add a variable node. NodeId patterns mirror node-opcua:
     * - omitted → auto numeric NodeId (counter from 1000)
     * - "i=234" → shorthand, prepends default namespace
     * - "s=MyVar" → shorthand string NodeId
     * - "ns=X;i=N" → full NodeId
     */
    public addVariable(options: AddVariableOptions): JsNodeHandle {
        const nodeIdStr =
            options.nodeId != null
                ? typeof options.nodeId === "string"
                    ? options.nodeId
                    : options.nodeId.toString()
                : undefined;

        const handle = this._space.addVariableWithOptions({
            nodeId: nodeIdStr,
            browseName: options.browseName,
            value: options.value ?? 0,
            accessLevel: options.accessLevel,
            userAccessLevel: options.userAccessLevel,
            accessLevelEx: options.accessLevelEx,
            accessRestrictions: options.accessRestrictions,
            rolePermissions: options.rolePermissions
                ? toJsRolePermissions(options.rolePermissions)
                : undefined,
        });

        // Track the NodeId for this handle
        const key = `${handle.index}:${handle.generation}`;
        if (nodeIdStr) {
            try {
                this._handleToNodeId.set(key, resolveNodeId(nodeIdStr));
            } catch {
                // Shorthand — resolve with default namespace
            }
        }

        return handle;
    }

    // ─── Reads ───

    /** Read a variable's value as a number (decoded in Rust). */
    public readValue(handle: JsNodeHandle): number {
        return this._space.readValue(handle);
    }

    /** Read a variable's value as a node-opcua DataValue. */
    public readDataValue(handle: JsNodeHandle): DataValue {
        const value = this._space.readValue(handle);
        return new DataValue({
            value: new Variant({ dataType: DataType.Double, value }),
            statusCode: StatusCodes.Good,
        });
    }

    /** Read a variable's value as raw OPC UA binary-encoded bytes (zero-copy). */
    public readValueEncoded(handle: JsNodeHandle): Buffer {
        return this._space.readValueEncoded(handle);
    }

    /** Batch read: multiple values in one N-API call. Returns NaN for failures. */
    public readValuesBatch(handles: JsNodeHandle[]): number[] {
        return this._space.readValuesBatch(handles);
    }

    /**
     * Batch read: zero-copy encoded bytes.
     * Returns concatenated encoded DataValues + byte offsets.
     * Decode each value from data.slice(offsets[i], offsets[i+1]).
     */
    public readValuesEncodedBatch(handles: JsNodeHandle[]): JsBatchEncoded {
        return this._space.readValuesEncodedBatch(handles);
    }

    // ─── Authorization configuration ───

    /**
     * Set the unresolved-permission policy.
     * Applies when the session has no roles, or neither the node nor
     * its namespace declares a role-permission policy.
     */
    public setUnresolvedPermissionPolicy(policy: "allow" | "deny"): void {
        this._space.setUnresolvedPermissionPolicy(policy);
    }

    /** Set explicit namespace permission defaults for a namespace index. */
    public setNamespaceDefaults(namespaceIndex: number, defaults: NamespaceDefaults): void {
        this._space.setNamespaceDefaults(namespaceIndex, {
            accessRestrictions: defaults.accessRestrictions,
            rolePermissions: defaults.rolePermissions
                ? toJsRolePermissions(defaults.rolePermissions)
                : undefined,
        });
    }

    // ─── Authorization checks (US-14.5 full engine) ───

    /**
     * Check whether a session may read a node's Value.
     * @returns StatusCode — StatusCodes.Good or a Bad_* code.
     */
    public checkRead(ctx: SessionContext, handle: JsNodeHandle): StatusCode {
        const code = this._space.checkRead(toJsSessionContext(ctx), handle);
        return code === 0 ? StatusCodes.Good : new StatusCode(code);
    }

    /**
     * Check whether a session may write a node's Value.
     * @returns StatusCode — StatusCodes.Good or a Bad_* code.
     */
    public checkWrite(ctx: SessionContext, handle: JsNodeHandle): StatusCode {
        const code = this._space.checkWrite(toJsSessionContext(ctx), handle);
        return code === 0 ? StatusCodes.Good : new StatusCode(code);
    }

    /**
     * Check whether a session may history-read a node's Value.
     * @returns StatusCode — StatusCodes.Good or a Bad_* code.
     */
    public checkHistoryRead(ctx: SessionContext, handle: JsNodeHandle): StatusCode {
        const code = this._space.checkHistoryRead(toJsSessionContext(ctx), handle);
        return code === 0 ? StatusCodes.Good : new StatusCode(code);
    }

    /**
     * Get the effective UserAccessLevel attribute value for a session.
     * This is the derived value (stored ceiling ∩ accessLevel, masked by
     * role permissions), not the raw stored column.
     */
    public getUserAccessLevel(ctx: SessionContext, handle: JsNodeHandle): number {
        return this._space.getUserAccessLevel(toJsSessionContext(ctx), handle);
    }

    /** Check whether a session may see a node in a Browse. */
    public canBrowse(ctx: SessionContext, handle: JsNodeHandle): boolean {
        return this._space.canBrowse(toJsSessionContext(ctx), handle);
    }

    /**
     * Check whether the channel's security mode meets the node's
     * (or its namespace's) access restrictions.
     */
    public isAccessRestricted(ctx: SessionContext, handle: JsNodeHandle): boolean {
        return this._space.isAccessRestricted(toJsSessionContext(ctx), handle);
    }

    /**
     * Get the permissions the context's roles hold on the node.
     * Returns a PermissionType bitmask.
     */
    public getPermissions(ctx: SessionContext, handle: JsNodeHandle): number {
        return this._space.getPermissions(toJsSessionContext(ctx), handle);
    }

    // ─── Introspection ───

    /** Get the underlying NAPI space (for advanced use). */
    public get rawSpace(): CompactSpaceNAPI {
        return this._space;
    }
}

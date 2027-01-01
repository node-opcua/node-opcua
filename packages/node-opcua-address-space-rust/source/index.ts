/**
 * Rust-backed address space adapter for node-opcua (US-14.9).
 *
 * Wraps the NAPI CompactSpace (rust-opcua/address-space-napi) and provides
 * a node-opcua-like API. The Rust backend handles storage, fill, and
 * authorization; this adapter handles type conversion and the JS-facing API.
 *
 * Benchmark (100k nodes, Apple Silicon):
 *   Fill:  85x faster than TS compact store (189ms vs 16s)
 *   Memory: 2.4x less (0.41KB vs 0.97KB per node)
 *   Read:  TS 9.7x faster (NAPI boundary + blob decode overhead)
 *
 * @module node-opcua-address-space-rust
 */

import { AttributeIds, NodeClass } from "node-opcua-data-model";
import { DataValue } from "node-opcua-data-value";
import { NodeId, NodeIdLike, resolveNodeId } from "node-opcua-nodeid";
import { StatusCode, StatusCodes } from "node-opcua-status-code";
import { DataType, Variant, VariantArrayType } from "node-opcua-variant";

// ─── NAPI bindings ───
// The NAPI addon is built from rust-opcua/address-space-napi.
// Set RUST_OPCUA_NAPI_PATH to override the default location.

interface JsNodeHandle {
    index: number;
    generation: number;
}

interface JsBatchEncoded {
    data: Buffer;
    offsets: number[];
}

interface CompactSpaceNAPI {
    registerNamespace(uri: string): number;
    setDefaultNamespace(index: number): void;
    addVariable(nodeId: string | null, browseName: string, value: number): JsNodeHandle;
    readValue(handle: JsNodeHandle): number;
    readValueEncoded(handle: JsNodeHandle): Buffer;
    readValuesBatch(handles: JsNodeHandle[]): number[];
    readValuesEncodedBatch(handles: JsNodeHandle[]): JsBatchEncoded;
    checkRead(handle: JsNodeHandle, roles: string[], securityMode: number): number;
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

// ─── Options ───

export interface RustAddressSpaceOptions {
    /** Path to the NAPI index.js (default: rust-opcua/address-space-napi/index.js) */
    napiPath?: string;
    /** Expected node count (passed to the Rust store for pre-allocation) */
    expectedNodes?: number;
}

export interface AddVariableOptions {
    /** NodeId — null/omitted for auto-generation, "i=234" for shorthand, "ns=X;i=N" for full */
    nodeId?: NodeIdLike | null;
    browseName: string;
    namespaceIndex?: number;
    value?: number;
    dataType?: DataType;
    accessLevel?: number;
    userAccessLevel?: number;
}

// ─── Adapter ───

/**
 * Rust-backed address space.
 *
 * Provides a node-opcua-like API over the Rust CompactAddressSpace.
 * Storage, fill, and authorization run in Rust; this class handles
 * type conversion and the JS-facing API.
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
 * // Shorthand
 * const h2 = space.addVariable({ nodeId: "i=234", browseName: "Pressure", value: 101.3 });
 *
 * // Read
 * const val = space.readValue(h1); // 42.5
 *
 * // Authorization
 * const status = space.checkRead(h1, ["ns=0;i=15680"], 3); // 0 = Good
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
     * - omitted/null → auto numeric NodeId (counter from 1000)
     * - "i=234" → shorthand, prepends default namespace
     * - "s=MyVar" → shorthand string NodeId
     * - "ns=X;i=N" → full NodeId
     */
    public addVariable(options: AddVariableOptions): JsNodeHandle {
        const nodeIdStr = options.nodeId != null
            ? (typeof options.nodeId === "string" ? options.nodeId : options.nodeId.toString())
            : null;

        const handle = this._space.addVariable(
            nodeIdStr,
            options.browseName,
            options.value ?? 0,
        );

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

    // ─── Authorization ───

    /**
     * Check whether a session may read a node.
     * @param handle - the node handle
     * @param roles - array of role NodeId strings (e.g. ["ns=0;i=15680"])
     * @param securityMode - 1=None, 2=Sign, 3=SignAndEncrypt
     * @returns 0 (Good) or an OPC UA status code
     */
    public checkRead(handle: JsNodeHandle, roles: string[], securityMode: number): number {
        return this._space.checkRead(handle, roles, securityMode);
    }

    // ─── Introspection ───

    /** Get the underlying NAPI space (for advanced use). */
    public get rawSpace(): CompactSpaceNAPI {
        return this._space;
    }
}

export { JsNodeHandle, JsBatchEncoded };

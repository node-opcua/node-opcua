/**
 * @module node-opcua-server
 *
 * What serves the compact namespaces of a server: the compact address space of this thread, or,
 * in a front thread, the shared columns of the engine thread's store plus messages to the engine.
 * The accessor routes every NodeId of these namespaces here; the rest goes to the node objects.
 */
import type { CompactAddressSpace, ContinuationData, ISessionContext } from "node-opcua-address-space";
import { CompactAddressSpaceServices, getHistoryStore, historyReadThrough } from "node-opcua-address-space";
import type { DataValue, TimestampsToReturn } from "node-opcua-data-value";
import { getCurrentClock } from "node-opcua-date-time";
import { type NodeId, type NodeIdLike, resolveNodeId } from "node-opcua-nodeid";
import { type HistoryReadDetails, HistoryReadResult, type HistoryReadValueId } from "node-opcua-service-history";
import { coerceStatusCode, type StatusCode, StatusCodes } from "node-opcua-status-code";
import type {
    BrowseDescription,
    BrowsePath,
    BrowsePathResult,
    BrowseResult,
    CallMethodRequest,
    CallMethodResultOptions,
    ReadValueIdOptions,
    ReferenceDescription,
    WriteValue
} from "node-opcua-types";
import type { FoundNode } from "./monitorable_node.js";

/**
 * The port a compact namespace backend implements: the server routes every Read, Write,
 * Browse, TranslateBrowsePath, Call and HistoryRead of these namespaces through it.
 * LocalCompactBackend serves the compact address space of this thread; an external backend
 * (a Rust address space over napi/wasm, say) implements the same interface.
 *
 * The authorization contract for an implementer:
 *
 * - A method receives the full ISessionContext when the caller is a session: the resolved
 *   roles (getCurrentUserRoles), the channel's security mode (session.channel.securityMode)
 *   and the preferred locales. Everything authorization needs crosses here; nothing else
 *   must be fetched out of band. A null context is an in-process caller: access restrictions
 *   and role permissions are not applied to it, but AccessLevel still is. findNode receives
 *   no context at all.
 * - The backend enforces authorization itself, the way LocalCompactBackend does through
 *   StorePermissions: access restrictions against the security mode, AccessLevel, the role
 *   permissions, and the derived UserAccessLevel attribute (see StorePermissions#
 *   userAccessLevel). When the session has no roles, or neither the node nor its namespace
 *   declares a policy, StorePermissions falls back to unresolvedPermissionPolicy, which
 *   defaults to "allow": the answer is then fail-open, not fail-closed — with the default
 *   policy a session with no roles gets every permission, even on a node that declares one.
 *   An external backend must make that same call explicitly and document which behaviour it
 *   chose.
 * - findNode is part of the contract too: the node it returns serves monitored items
 *   through readAttribute(context, ...) and readValueAsync(), so the same enforcement
 *   applies on that path.
 * - The access columns (accessLevel, userAccessLevel, accessLevelEx, rolePermissions,
 *   accessRestrictions) and the value version counters are backend-internal: the columns
 *   never cross this interface (AccessLevel, AccessLevelEx and UserAccessLevel do cross it
 *   as attribute values). The one boundary where columns do cross a thread is the
 *   front-thread shared-column protocol (SharedStoreDescriptor), which is a separate
 *   contract from this one.
 */
export interface ICompactBackend {
    /** the namespace indexes served here */
    readonly namespaces: ReadonlySet<number>;
    /** one item of a Read, synchronously */
    read(
        context: ISessionContext | null,
        nodeToRead: ReadValueIdOptions,
        maxAge: number,
        timestampsToReturn?: TimestampsToReturn
    ): DataValue;
    /** the items of a Write that fall in these namespaces, in their order */
    write(context: ISessionContext | null, nodesToWrite: WriteValue[]): Promise<StatusCode[]>;
    browse(context: ISessionContext | null, description: BrowseDescription): Promise<BrowseResult>;
    /** the references these namespaces add to a node of another namespace (a folder of the base namespace) */
    references(context: ISessionContext | null, nodeId: NodeId, description: BrowseDescription): Promise<ReferenceDescription[]>;
    /** a path followed in these namespaces from its start; null when the start is not a node of theirs */
    translate(browsePath: BrowsePath, context?: ISessionContext | null): Promise<BrowsePathResult | null>;
    /** a call of a Method of these namespaces */
    call?(context: ISessionContext | null, request: CallMethodRequest): Promise<CallMethodResultOptions>;
    /** a HistoryRead of a Variable of these namespaces */
    historyRead?(
        context: ISessionContext,
        nodeToRead: HistoryReadValueId,
        historyReadDetails: HistoryReadDetails,
        continuationData: ContinuationData
    ): Promise<HistoryReadResult>;
    /** the node a monitored item watches; undefined where monitored items are not served yet */
    findNode?(nodeId: NodeIdLike): FoundNode | null;
}

/** the compact address space of this thread */
export class LocalCompactBackend implements ICompactBackend {
    readonly #space: CompactAddressSpace;
    readonly #services: CompactAddressSpaceServices;
    public readonly namespaces: ReadonlySet<number>;

    constructor(space: CompactAddressSpace, namespaces: ReadonlySet<number>) {
        this.#space = space;
        this.namespaces = namespaces;
        this.#services = new CompactAddressSpaceServices(space);
    }

    public read(
        context: ISessionContext | null,
        nodeToRead: ReadValueIdOptions,
        maxAge: number,
        timestampsToReturn?: TimestampsToReturn
    ): DataValue {
        return this.#services.read(context, nodeToRead, maxAge, timestampsToReturn);
    }

    public async write(context: ISessionContext | null, nodesToWrite: WriteValue[]): Promise<StatusCode[]> {
        // one clock for the whole Write (the accessor has read it into the context already)
        const now = (context?.currentTime ?? getCurrentClock()).timestamp.getTime();
        return nodesToWrite.map((writeValue) => coerceStatusCode(this.#services.write(context, writeValue, now)));
    }

    public async browse(context: ISessionContext | null, description: BrowseDescription): Promise<BrowseResult> {
        return this.#services.browse(context, description);
    }

    public async references(
        context: ISessionContext | null,
        nodeId: NodeId,
        description: BrowseDescription
    ): Promise<ReferenceDescription[]> {
        const node = this.#space.store.find(nodeId);
        if (node < 0) {
            return [];
        }
        const referenceType =
            description.referenceTypeId && description.referenceTypeId.value !== 0 ? description.referenceTypeId : undefined;
        return this.#services.references(context, node, description, referenceType, this.namespaces);
    }

    public async translate(browsePath: BrowsePath, context?: ISessionContext | null): Promise<BrowsePathResult | null> {
        const result = this.#services.translate(browsePath, context ?? null);
        // BadNodeIdUnknown means the START is not a node of these namespaces, so this backend has
        // nothing to say and the node objects' answer stands. Every other status - Good, and
        // BadNoMatch for a start it does own - is this backend's own answer and must be kept:
        // discarding a BadNoMatch here reported BadNodeIdUnknown for a node that plainly exists.
        return result.statusCode.equals(StatusCodes.BadNodeIdUnknown) ? null : result;
    }

    public call(context: ISessionContext | null, request: CallMethodRequest): Promise<CallMethodResultOptions> {
        return this.#services.call(context, request);
    }

    public async historyRead(
        context: ISessionContext,
        nodeToRead: HistoryReadValueId,
        historyReadDetails: HistoryReadDetails,
        continuationData: ContinuationData
    ): Promise<HistoryReadResult> {
        const space = this.#space;
        const index = space.store.find(resolveNodeId(nodeToRead.nodeId));
        if (index < 0 || space.store.nodes.isDeleted(index)) {
            return new HistoryReadResult({ statusCode: StatusCodes.BadNodeIdUnknown });
        }
        const historian = space.historians.get(index);
        const store = getHistoryStore(space);
        if (!historian && !store) {
            // not historized: what a node object without history answers
            return new HistoryReadResult({ statusCode: StatusCodes.BadNotReadable });
        }
        const view = space.viewOf(index);
        return historyReadThrough(
            {
                nodeId: view.nodeId,
                browseName: view.browseName,
                varHistorian: historian,
                historyStore: store,
                canUserReadHistory: (c) => space.permissions.historyReadStatus(c, index) === StatusCodes.Good.value
            },
            context,
            historyReadDetails as Parameters<typeof historyReadThrough>[2],
            nodeToRead.indexRange ?? null,
            nodeToRead.dataEncoding ?? null,
            continuationData
        );
    }

    public findNode(nodeId: NodeIdLike): FoundNode | null {
        return this.#space.findNode(resolveNodeId(nodeId)) as unknown as FoundNode | null;
    }
}

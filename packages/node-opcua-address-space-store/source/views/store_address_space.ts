/**
 * @module node-opcua-address-space-store
 *
 * An address space backed by the compact store. The store holds the data; the node objects
 * the application sees (`findNode()`, `folder.getChildByName()`) are views over a node index,
 * built on demand and kept in a bounded most-recently-used cache, so that a model of ten
 * million nodes costs ten million rows and only as many objects as are being looked at.
 */

import type { IHistoricalDataNodeOptions, IVariableHistorian, IVariableHistorianOptions } from "node-opcua-address-space-base";
import { AccessLevelFlag, NodeClass } from "node-opcua-data-model";
import type { DataValue } from "node-opcua-data-value";
import { type NodeId, resolveNodeId } from "node-opcua-nodeid";
import { AttributeReader } from "../attribute_reader.js";
import { Browser } from "../browser.js";
import {
    CompactStore,
    NAMESPACE_DEFAULT_RESTRICTIONS,
    NAMESPACE_DEFAULT_ROLE_PERMISSIONS,
    NAMESPACE_UNRESOLVED_DENY
} from "../compact_store.js";
import { DataTypeResolver } from "../data_type_resolver.js";
import { NO_NODE } from "../node_id_index.js";
import { type StoreMethodHandler, StoreMethodView } from "./store_method_view.js";
import {
    type StoreAddMethodOptions,
    type StoreAddNodeOptions,
    type StoreAddObjectOptions,
    type StoreAddVariableOptions,
    type StoreInstantiateOptions,
    StoreNodeBuilder
} from "./store_node_builder.js";
import { StoreNodeView, type VariableBinding } from "./store_node_view.js";
import { StoreObjectView } from "./store_object_view.js";
import { StorePermissions, type UnresolvedPermissionPolicy } from "./store_permissions.js";
import { StoreVariableView } from "./store_variable_view.js";

export interface StoreAddressSpaceOptions {
    expectedNodes?: number;
    /** how many views are kept alive at most; the least recently used go first */
    viewCacheSize?: number;
    /** what a session whose roles match no policy gets: everything (the default) or nothing */
    unresolvedPermissionPolicy?: UnresolvedPermissionPolicy;
    /** the columns in SharedArrayBuffers, for readers in other threads (see CompactStore#shareForReaders) */
    shared?: boolean;
}

/**
 * a bounded cache of views, replaced the CLOCK way: the views sit in a ring, a hit marks the
 * view used, and an insertion takes the first slot past the hand whose view was not used since
 * the hand last passed it, clearing the marks it walks over. Constant work per insertion, no
 * ordering kept, and a view the application holds keeps working after it left the ring.
 *
 * A view with listeners (a monitored item) gives up its ring slot but stays the view of its
 * node, so that every writer of the node reaches the listeners; it is forgotten when the last
 * listener leaves (see StoreNodeView#removeListener). A pinned view is out of the ring as well, and
 * stays the node's view until the node is deleted.
 */
class ViewCache {
    readonly #views = new Map<number, StoreNodeView>();
    readonly #ring: (StoreNodeView | undefined)[];
    // the indexes of the views kept out of the ring on purpose (see pin)
    readonly #pinned = new Set<number>();
    #hand = 0;
    constructor(capacity: number) {
        this.#ring = new Array(Math.max(16, capacity)).fill(undefined);
    }
    get(index: number): StoreNodeView | undefined {
        const view = this.#views.get(index);
        if (view !== undefined && view.lastUse !== -1) {
            // a view out of the ring (listeners) keeps its mark: it is forgotten by its last listener
            view.lastUse = 1;
        }
        return view;
    }
    set(index: number, view: StoreNodeView): void {
        const ring = this.#ring;
        const n = ring.length;
        let hand = this.#hand;
        for (;;) {
            const occupant = ring[hand];
            if (occupant === undefined) {
                break;
            }
            if (occupant.lastUse === 0 || occupant.isDisposed()) {
                if (occupant.hasListeners() && !occupant.isDisposed()) {
                    occupant.lastUse = -1; // out of the ring, still the node's view
                } else if (this.#views.get(occupant.index) === occupant) {
                    // only when it is still the view of its node, as `forget` checks: a view in a
                    // ring slot outlives its node, the store uses that index again, and the view of
                    // the new node would otherwise go with the one of the node that is gone
                    this.#views.delete(occupant.index);
                }
                break;
            }
            occupant.lastUse = 0;
            hand = hand + 1 === n ? 0 : hand + 1;
        }
        view.lastUse = 1;
        ring[hand] = view; // check-proto-pollution: ok - numeric ring position
        this.#hand = hand + 1 === n ? 0 : hand + 1;
        this.#views.set(index, view);
    }
    /**
     * keeps `view` as the node's view without a ring slot: it evicts nothing and nothing evicts it.
     * Only for an index the cache does not hold: a view that also sat in a ring slot would have its
     * mark cleared by the hand, and be evicted.
     */
    pin(index: number, view: StoreNodeView): void {
        view.lastUse = -1;
        this.#views.set(index, view);
        this.#pinned.add(index);
    }
    delete(index: number): void {
        // the ring slot is left to the hand: a disposed view is taken at the first pass
        this.#views.delete(index);
        // the node is gone and its index may be reused
        this.#pinned.delete(index);
    }
    /** the view, if it is the one the cache holds for its node */
    forget(view: StoreNodeView): void {
        if (this.#pinned.has(view.index)) {
            // the state of a refresh in flight lives on this view: it stays the node's view
            return;
        }
        if (this.#views.get(view.index) === view) {
            this.#views.delete(view.index);
        }
    }
    get size(): number {
        return this.#views.size;
    }
}

/** the changes of a node kept while a watch is pending: a watch takes a few turns to be registered */
const MAX_RECENT_CHANGES = 1000;

/** a value another thread wrote into the store, as numbers (see StoreAddressSpace.changedElsewhere) */
export enum WrittenField {
    Index = 0,
    Version = 1,
    DataType = 2,
    /** a boolean as 1 or 0 */
    Value = 3,
    StatusCode = 4,
    SourceTimestamp = 5,
    ServerTimestamp = 6
}
export const WRITTEN_FIELDS = 7;

export class StoreAddressSpace {
    public readonly store: CompactStore;
    public readonly browser: Browser;
    public readonly reader: AttributeReader;
    /** what each Variable's DataType accepts on a write */
    public readonly dataTypes: DataTypeResolver;
    public readonly namespaceUris: string[] = [];
    /** the getters, setters and refresh functions bound to Variables, by node index */
    public readonly bindings = new Map<number, VariableBinding>();
    #hasAsyncBindings = false;
    /**
     * true once a Variable of this space was bound with a function a read must wait for
     * (refreshFunc, timestampedGet): the first gate of `variableToRefresh`, so a space with no
     * such binding - the usual one - costs a Read nothing at all. It is never set back to false:
     * a space that had one may have it again, and the answer may only err towards work. Only
     * `bindVariable` sets it, through `noteAsyncBinding`: read-only here, like the other state the
     * space keeps of its nodes.
     */
    public get hasAsyncBindings(): boolean {
        return this.#hasAsyncBindings;
    }

    /** a Variable of this space was bound with a function a read must wait for (see bindVariable) */
    public noteAsyncBinding(): void {
        this.#hasAsyncBindings = true;
    }
    /** the functions bound to the Methods (see StoreMethodView.bindMethod) */
    public readonly methods = new Map<number, StoreMethodHandler>();
    /** the historians of the historized Variables (see installHistoricalDataNode) */
    public readonly historians = new Map<number, IVariableHistorian>();
    /** the historian a Variable gets when installHistoricalDataNode is given none (set by AddressSpace.createCompact) */
    public historianFactory: ((variable: StoreVariableView, options: IVariableHistorianOptions) => IVariableHistorian) | null =
        null;
    /** what a session may read: the access restrictions and role permissions of the nodes */
    public readonly permissions: StorePermissions;
    readonly #views: ViewCache;
    // while a watch begun in another thread is pending (see CompactStore.beginWatch): the changes told, by node
    readonly #recentChanges = new Map<number, { version: number; dataValue: DataValue }[]>();
    readonly #builder: StoreNodeBuilder;

    constructor(options: StoreAddressSpaceOptions = {}) {
        this.store = new CompactStore({ expectedNodes: options.expectedNodes ?? 4096, shared: options.shared });
        this.browser = new Browser(this.store);
        this.reader = new AttributeReader(this.store);
        this.dataTypes = new DataTypeResolver(this.store);
        this.permissions = new StorePermissions(this, options.unresolvedPermissionPolicy);
        this.#views = new ViewCache(options.viewCacheSize ?? 10000);
        this.#builder = new StoreNodeBuilder(this);
    }

    /**
     * called for each reference the running space adds between two nodes (after a load, through
     * addVariable, addObject, addFolder, addReference): a front-thread engine keeps track of the
     * nodes of other namespaces that lead into its own
     */
    public onLink: ((source: number, target: number) => void) | null = null;

    /**
     * the namespace policy table of the store, as readers in other threads see it: which
     * namespaces have default access restrictions or role permissions, and whether the
     * unresolved permission policy denies (see SharedStoreReader#isOpen)
     */
    public publishNamespacePolicy(): void {
        const table = this.store.namespacePolicy;
        const unresolved = this.permissions.unresolvedPermissionPolicy === "deny" ? NAMESPACE_UNRESOLVED_DENY : 0;
        for (let ns = 0; ns < this.namespaceUris.length; ns++) {
            const defaults = this.permissions.namespaceDefaults(ns);
            table[ns] = // check-proto-pollution: ok - typed array, namespace index
                (defaults.accessRestrictions !== 0 ? NAMESPACE_DEFAULT_RESTRICTIONS : 0) |
                (defaults.rolePermissions !== null ? NAMESPACE_DEFAULT_ROLE_PERMISSIONS : 0) |
                unresolved;
        }
    }

    // ---- loading
    /**
     * after a load wrote its records into the store (the nodeset loader of node-opcua-address-space
     * does, through its StoreRecordApplier): what was derived from the columns is derived again
     */
    public finishLoad(): void {
        this.#builder.invalidateMembers();
        this.browser.refresh();
        this.dataTypes.invalidate();
        this.permissions.invalidate();
        this.publishNamespacePolicy();
    }

    /** a namespace of the application: the index new nodes default to */
    public registerNamespace(uri: string): number {
        return this.namespaceIndexOf(uri);
    }

    /**
     * after a burst of additions: the reference rows re-indexed and the growth slack dropped,
     * as after a load. The rows added since the last index wait in per-node lists, which is
     * what a model built node by node mostly costs; this folds them into the table.
     */
    public compact(): void {
        this.store.finish();
        this.browser.refresh();
        this.dataTypes.invalidate();
        this.permissions.invalidate();
    }

    public namespaceIndexOf(uri: string): number {
        let index = this.namespaceUris.indexOf(uri);
        if (index === -1) {
            index = this.namespaceUris.push(uri) - 1;
        }
        return index;
    }

    // ---- nodes
    public get nodeCount(): number {
        return this.store.nodeCount;
    }

    public findNode(nodeId: NodeId | string): StoreNodeView | null {
        const index = this.store.find(resolveNodeId(nodeId));
        return index === NO_NODE ? null : this.viewOf(index);
    }

    /**
     * values other threads wrote into the store, WRITTEN_FIELDS numbers each (see WrittenField), and for
     * each the encoding of a value written as bytes (a string, an array), null for a number or a boolean:
     * their listeners are told, as after a write here. A node without a view has no listener
     */
    public changedElsewhere(written: readonly number[], encodings?: readonly (Uint8Array | null)[]): void {
        for (let at = 0, k = 0; at + WRITTEN_FIELDS <= written.length; at += WRITTEN_FIELDS, k++) {
            // a node without a view has no listener; while a watch is pending, its change is kept for it
            const index = written[at + WrittenField.Index];
            const view = this.store.watchesPending ? this.viewOf(index) : this.#views.get(index);
            if (view instanceof StoreVariableView) {
                view.changedElsewhere(
                    written[at + WrittenField.Version],
                    written[at + WrittenField.DataType],
                    written[at + WrittenField.Value],
                    written[at + WrittenField.StatusCode],
                    written[at + WrittenField.SourceTimestamp],
                    written[at + WrittenField.ServerTimestamp],
                    encodings?.[k] ?? null
                );
            }
        }
    }

    /**
     * a change told to the listeners of node `index`, at `version`: kept while a watch begun in another
     * thread is pending, for that watch to replay (see recentChanges); forgotten once none is
     */
    public noteChange(index: number, version: number, dataValue: DataValue): void {
        if (!this.store.watchesPending) {
            if (this.#recentChanges.size > 0) this.#recentChanges.clear();
            return;
        }
        let changes = this.#recentChanges.get(index);
        if (changes === undefined) {
            changes = [];
            this.#recentChanges.set(index, changes);
        }
        if (changes.length >= MAX_RECENT_CHANGES) changes.shift();
        changes.push({ version, dataValue });
    }

    /** the changes of node `index` told while a watch was pending, oldest first */
    public recentChanges(index: number): readonly { version: number; dataValue: DataValue }[] {
        return this.#recentChanges.get(index) ?? [];
    }

    /** the view of a node index: the one in the cache, or a new one */
    public viewOf(index: number): StoreNodeView {
        let view = this.#views.get(index);
        if (view === undefined) {
            view = this.#makeView(index);
            this.#views.set(index, view);
        }
        return view;
    }

    public get viewCount(): number {
        return this.#views.size;
    }

    /**
     * how many views this space has built since it was created. It only ever grows, and it is
     * what a test asserts on to keep a hot path from building a view per node it touches (see
     * `variableToRefresh`).
     */
    public get viewsBuilt(): number {
        return this.#viewsBuilt;
    }
    #viewsBuilt = 0;

    /**
     * how many times the member list of a type has been computed (not read from the memo) since this
     * space was created. It only ever grows, and a test asserts on it so that a change which clears
     * the memo too eagerly fails instead of quietly costing that.
     */
    public get membersComputed(): number {
        return this.#builder.membersComputed;
    }

    /**
     * the Variable of `nodeId` when a read of it has to wait for a function (`refreshFunc`,
     * `timestampedGet`), and null for everything else: an unknown node, a node of another class,
     * and above all a Variable with no such binding.
     *
     * BY DESIGN this is the only question a Read asks the space about a node it is about to read,
     * and the reason it exists is the answer it gives WITHOUT building a view for an UNBOUND
     * Variable. A Read that resolved its nodes through `findNode()` or `viewOf()` instead would
     * build a view for every node it touches and push the cache round the ring as it went, where
     * `StoreServices.read` reads an unbound Variable straight from the columns. Measured on 5000
     * unbound Variables with a cache of 1000: 0.4 ms and no view the way it is here, against 1.3 ms
     * and a view for each of them through a finder, plus the eviction of everything else in the
     * cache. (0.1 ms when nothing in the space is bound at all, which the gate below answers.) The
     * suite "a Read of unbound Variables builds no view" pins it with `viewsBuilt`, so a change that
     * gives this back a general finder fails rather than quietly costing that.
     *
     * A BOUND Variable does need its view, because the state of its refresh (the reads waiting, the
     * refresh in flight that a new read joins) lives on the view. That view is built once, and pinned
     * out of the ring, so that it neither evicts the others nor is evicted itself: through `viewOf`
     * a Read of 5000 bound Variables built 5000 views per Read with a cache of 1000, and pushed the
     * whole cache round the ring each time. Pinned, `viewsBuilt` grows once per bound Variable, ever.
     * The price is memory: about 240 bytes for each (measured on 20000 bound Variables, from the heap
     * after a forced collection), and the number of pinned views is the number of bound Variables, so
     * `viewCacheSize` does not cap them.
     */
    public variableToRefresh(nodeId: NodeId): StoreVariableView | null {
        if (!this.hasAsyncBindings) {
            // nothing in this space waits for a function, so no Read of it can have anything to do
            return null;
        }
        const index = this.store.find(resolveNodeId(nodeId));
        if (index === NO_NODE) {
            return null;
        }
        const binding = this.bindings.get(index);
        if (!binding || !(binding.refreshFunc || binding.timestampedGet || binding.timestamped_get)) {
            return null;
        }
        if (this.store.nodes.nodeClass(index) !== NodeClass.Variable) {
            return null;
        }
        // a view the cache holds already is the node's one view, and may hold a ring slot: left as it is
        const held = this.#views.get(index);
        if (held !== undefined) {
            return held as StoreVariableView;
        }
        const view = this.#makeView(index);
        this.#views.pin(index, view);
        return view as StoreVariableView;
    }

    /** a view that left the ring and lost its last listener: no longer the node's view */
    public forgetView(view: StoreNodeView): void {
        this.#views.forget(view);
    }

    #makeView(index: number): StoreNodeView {
        this.#viewsBuilt += 1;
        switch (this.store.nodes.nodeClass(index)) {
            case NodeClass.Variable:
                return new StoreVariableView(this, index);
            case NodeClass.Object:
                return new StoreObjectView(this, index);
            case NodeClass.Method:
                return new StoreMethodView(this, index);
            default:
                return new StoreNodeView(this, index);
        }
    }

    // ---- changes while running: the records go into the columns, the view comes back
    public addVariable(options: StoreAddVariableOptions): StoreVariableView {
        return this.#builder.addVariable(options);
    }
    public addObject(options: StoreAddObjectOptions): StoreNodeView {
        return this.#builder.addObject(options);
    }
    /**
     * the values of a Variable recorded as they are written, for HistoryRead: its Historizing
     * attribute set, HistoryRead added to its access levels. The historian of the options, or the
     * one historianFactory makes (the last values in memory).
     */
    public installHistoricalDataNode(
        variable: StoreVariableView | NodeId | string | null,
        options: IHistoricalDataNodeOptions = {}
    ): IVariableHistorian {
        if (variable === null) {
            throw new Error("installHistoricalDataNode: the variable is null (did findNode() find nothing?)");
        }
        if (variable instanceof StoreNodeView && variable.isDisposed()) {
            // a held view of a deleted node — or of an index a new node has reused — must not
            // historize the replacement
            throw new Error(`installHistoricalDataNode: this view's node was deleted (index ${variable.index})`);
        }
        const index =
            typeof variable === "object" && "index" in variable ? variable.index : this.store.find(resolveNodeId(variable));
        if (index === NO_NODE || this.store.nodes.nodeClass(index) !== NodeClass.Variable) {
            throw new Error("installHistoricalDataNode: not a Variable of this address space");
        }
        const view = this.viewOf(index) as StoreVariableView;
        const historian = options.historian ?? this.historianFactory?.(view, options as IVariableHistorianOptions);
        if (!historian) {
            throw new Error("installHistoricalDataNode: no historian given, and no historianFactory to make one");
        }
        const nodes = this.store.nodes;
        nodes.setHistorizing(index, true);
        nodes.setAccessLevels(
            index,
            nodes.accessLevel(index) | AccessLevelFlag.HistoryRead,
            nodes.userAccessLevel(index) | AccessLevelFlag.HistoryRead
        );
        this.historians.set(index, historian);
        return historian;
    }

    /** a Method with its InputArguments and OutputArguments; executable once a function is bound to it */
    public addMethod(options: StoreAddMethodOptions): StoreMethodView {
        return this.#builder.addMethod(options);
    }
    /**
     * a node of an ObjectType or a VariableType, with the members the modelling rules ask for (see
     * StoreNodeBuilder.instantiate). A Method member has no handler: call `bindMethod` on it.
     */
    public instantiate(options: StoreInstantiateOptions): StoreNodeView {
        return this.#builder.instantiate(options);
    }
    public addFolder(parent: StoreNodeView | NodeId | string | null, options: StoreAddNodeOptions | string): StoreNodeView {
        return this.#builder.addFolder(parent, options);
    }
    /** both ends written; false when the reference is there already */
    public addReference(
        source: StoreNodeView | NodeId | string | null,
        referenceType: NodeId | string,
        target: StoreNodeView | NodeId | string | null,
        forward = true
    ): boolean {
        return this.#builder.addReference(source, referenceType, target, forward);
    }
    public removeReference(
        source: StoreNodeView | NodeId | string | null,
        referenceType: NodeId | string,
        target: StoreNodeView | NodeId | string | null,
        forward = true
    ): boolean {
        return this.#builder.removeReference(source, referenceType, target, forward);
    }

    /**
     * forget a node: gone for clients at once, with its references from both ends; its index
     * goes to the next node added. A view the application still holds answers isDisposed()
     */
    public deleteNode(node: StoreNodeView | NodeId | string | number | null): void {
        if (node instanceof StoreNodeView && node.isDisposed()) {
            // a held view of a deleted node — or of an index a new node has reused — must not
            // delete the replacement; the nodeId is not resolved: read lazily, it may name it
            throw new Error(`StoreAddressSpace#deleteNode: this view's node was deleted (index ${node.index})`);
        }
        const index = typeof node === "number" ? node : this.#builder.indexOf(node);
        const view = this.#views.get(index);
        const nodeClass = this.store.nodes.nodeClass(index);
        this.store.deleteNode(index);
        this.bindings.delete(index);
        this.methods.delete(index);
        this.historians.delete(index);
        this.#views.delete(index);
        this.permissions.invalidate();
        this.#builder.invalidateMembers();
        if (nodeClass === NodeClass.ReferenceType) {
            this.browser.refresh();
        } else if (nodeClass === NodeClass.DataType) {
            this.dataTypes.invalidate();
        }
        // what a monitored item on the node listens to, as on the node objects
        view?.emit("dispose");
    }
}

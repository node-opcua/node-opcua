/**
 * @module node-opcua-address-space-store
 *
 * A node object over a node index of the store: what the application reads of a node, and
 * the methods it calls, answered from the columns. Holds the index, never a row position, so
 * it stays valid when the reference table is re-indexed.
 */

import { EventEmitter } from "node:events";
import type { ISessionContext } from "node-opcua-address-space-base";
import {
    AttributeIds,
    isDataEncoding,
    LocalizedText,
    NodeClass,
    type PermissionFlag,
    QualifiedName,
    type QualifiedNameLike
} from "node-opcua-data-model";
import { DataValue } from "node-opcua-data-value";
import { NodeId, NodeIdType } from "node-opcua-nodeid";
import type { NumericRange } from "node-opcua-numeric-range";
import { type StatusCode, StatusCodes } from "node-opcua-status-code";
import type { Variant } from "node-opcua-variant";
import type { BrowsedReference } from "../browser.js";
import { NO_NODE } from "../node_id_index.js";
import type { StoreAddressSpace } from "./store_address_space.js";
import { attributeDataValue, byteDataValue } from "./store_data_value.js";

const HIERARCHICAL_REFERENCES = new NodeId(NodeIdType.NUMERIC, 33, 0);
const AGGREGATES = new NodeId(NodeIdType.NUMERIC, 44, 0);
const HAS_COMPONENT = new NodeId(NodeIdType.NUMERIC, 47, 0);
const HAS_PROPERTY = new NodeId(NodeIdType.NUMERIC, 46, 0);
const HAS_TYPE_DEFINITION = new NodeId(NodeIdType.NUMERIC, 40, 0);

/** what binds a Variable to the application: see StoreVariableView#bindVariable */
export interface VariableBinding {
    get?: () => Variant;
    /** returns the status of the write, as a StatusCode or its number; Good when it returns nothing */
    set?: (value: Variant) => StatusCode | number | undefined | undefined;
    timestampedGet?: () => DataValue | Promise<DataValue>;
    /**
     * the name the node objects take for the same function (see namespace_impl, which tests
     * `options.value.timestamped_get`). An application that moves a Variable to a compact namespace
     * keeps its getter, instead of losing it without a word.
     */
    timestamped_get?: () => DataValue | Promise<DataValue>;
    refreshFunc?: (callback: (err: Error | null, dataValue?: DataValue) => void) => void;
}

/** a reference as the application sees it: the other end by NodeId, resolved to a view on request */
export class StoreReferenceView {
    constructor(
        private readonly space: StoreAddressSpace,
        public readonly referenceType: NodeId,
        public readonly isForward: boolean,
        public readonly targetIndex: number
    ) {}
    public get nodeId(): NodeId {
        return this.space.store.nodes.nodeId(this.targetIndex);
    }
    public get node(): StoreNodeView {
        return this.space.viewOf(this.targetIndex);
    }
}

export class StoreNodeView extends EventEmitter {
    public readonly space: StoreAddressSpace;
    public readonly index: number;
    /**
     * the view cache's mark: 1 when used since the hand last passed, 0 when not, -1 when the
     * ring let it go while it had listeners (a monitored item holds it): it then stays the
     * view of its node until the last listener leaves
     */
    public lastUse = 0;
    /** the generation of the node this view was built for: moved on, the view is of a deleted node */
    readonly #generation: number;
    #nodeId: NodeId | undefined;
    #browseName: QualifiedName | undefined;

    constructor(space: StoreAddressSpace, index: number) {
        super();
        // the listener table only when the first listener comes (see BaseNodeImpl)
        (this as unknown as { _events?: unknown })._events = undefined;
        this.space = space;
        this.index = index;
        this.#generation = space.store.nodes.generation(index);
    }

    // ---- attributes, straight from the columns
    public get nodeId(): NodeId {
        if (this.#nodeId === undefined) {
            this.#nodeId = this.space.store.nodes.nodeId(this.index);
        }
        return this.#nodeId;
    }
    public get nodeClass(): NodeClass {
        return this.space.store.nodes.nodeClass(this.index);
    }
    public get browseName(): QualifiedName {
        if (this.#browseName === undefined) {
            const nodes = this.space.store.nodes;
            this.#browseName = new QualifiedName({
                namespaceIndex: nodes.browseNameNamespace(this.index),
                name: nodes.browseName(this.index)
            });
        }
        return this.#browseName;
    }
    public get displayName(): LocalizedText[] {
        return [new LocalizedText({ text: this.space.store.nodes.displayName(this.index) })];
    }
    public get description(): LocalizedText {
        return new LocalizedText({ text: this.space.store.nodes.description(this.index) ?? "" });
    }
    public get namespaceIndex(): number {
        return this.space.store.nodes.namespace(this.index);
    }
    public get typeDefinition(): NodeId {
        const t = this.space.browser.typeDefinition(this.index, HAS_TYPE_DEFINITION);
        return t === NO_NODE ? new NodeId() : this.space.store.nodes.nodeId(t);
    }
    public get typeDefinitionObj(): StoreNodeView | null {
        const t = this.space.browser.typeDefinition(this.index, HAS_TYPE_DEFINITION);
        return t === NO_NODE ? null : this.space.viewOf(t);
    }
    public get parent(): StoreNodeView | null {
        // the parent the document declared wins, as it does in the object address space
        const declared = this.space.store.nodes.parent(this.index);
        if (declared !== NO_NODE) {
            return this.space.viewOf(declared);
        }
        const parents = this.space.browser.browse(this.index, { referenceType: AGGREGATES, includeSubtypes: true, forward: false });
        return parents.length > 0 ? this.space.viewOf(parents[0].target) : null;
    }
    public isDisposed(): boolean {
        const nodes = this.space.store.nodes;
        return nodes.isDeleted(this.index) || nodes.generation(this.index) !== this.#generation;
    }

    /** true when something listens to this view: a monitored item, the application */
    public hasListeners(): boolean {
        return (this as unknown as { _eventsCount: number })._eventsCount > 0;
    }

    public override removeListener(event: string | symbol, listener: (...args: unknown[]) => void): this {
        super.removeListener(event, listener);
        this.listenersChanged();
        this.#afterListenerRemoved();
        return this;
    }
    public override off(event: string | symbol, listener: (...args: unknown[]) => void): this {
        return this.removeListener(event, listener);
    }
    public override removeAllListeners(event?: string | symbol): this {
        super.removeAllListeners(event);
        this.listenersChanged();
        this.#afterListenerRemoved();
        return this;
    }
    /** after a listener was added or removed */
    protected listenersChanged(): void {}
    #afterListenerRemoved(): void {
        if (this.lastUse === -1 && !this.hasListeners()) {
            this.space.forgetView(this);
        }
    }

    // ---- references
    public findReferencesEx(referenceType: NodeId | string, forward = true): StoreReferenceView[] {
        const type = typeof referenceType === "string" ? wellKnownReferenceType(referenceType) : referenceType;
        return this.space.browser
            .browse(this.index, { referenceType: type, includeSubtypes: true, forward })
            .map((r) => this.#reference(r));
    }
    public findReferences(referenceType: NodeId | string, forward = true): StoreReferenceView[] {
        const type = typeof referenceType === "string" ? wellKnownReferenceType(referenceType) : referenceType;
        return this.space.browser
            .browse(this.index, { referenceType: type, includeSubtypes: false, forward })
            .map((r) => this.#reference(r));
    }
    public allReferences(): StoreReferenceView[] {
        return this.space.browser.browse(this.index).map((r) => this.#reference(r));
    }
    #reference(r: BrowsedReference): StoreReferenceView {
        return new StoreReferenceView(this.space, this.space.store.referenceTypeOf(r.referenceTypeOrdinal), r.forward, r.target);
    }

    // ---- children
    public getChildByName(name: string, namespaceIndex = this.namespaceIndex): StoreNodeView | null {
        return this.#child(name, namespaceIndex, HIERARCHICAL_REFERENCES);
    }
    public getComponentByName(name: string, namespaceIndex = this.namespaceIndex): StoreNodeView | null {
        return this.#child(name, namespaceIndex, HAS_COMPONENT);
    }
    public getPropertyByName(name: string, namespaceIndex = this.namespaceIndex): StoreNodeView | null {
        return this.#child(name, namespaceIndex, HAS_PROPERTY);
    }
    public getComponents(): StoreNodeView[] {
        return this.space.browser
            .browse(this.index, { referenceType: HAS_COMPONENT, forward: true })
            .map((r) => this.space.viewOf(r.target));
    }
    public getProperties(): StoreNodeView[] {
        return this.space.browser
            .browse(this.index, { referenceType: HAS_PROPERTY, forward: true })
            .map((r) => this.space.viewOf(r.target));
    }
    #child(name: string, namespaceIndex: number, referenceType: NodeId): StoreNodeView | null {
        // a child is looked up in the node's own namespace first, then in the base namespace
        let child = this.space.browser.child(this.index, namespaceIndex, name, referenceType);
        if (child === NO_NODE && namespaceIndex !== 0) {
            child = this.space.browser.child(this.index, 0, name, referenceType);
        }
        return child === NO_NODE ? null : this.space.viewOf(child);
    }

    // ---- read
    public readAttribute(
        context: ISessionContext | null,
        attributeId: AttributeIds,
        indexRange?: NumericRange | null,
        dataEncoding?: QualifiedNameLike | null
    ): DataValue {
        // a held view of a deleted node — or of an index a new node has reused — answers
        // BadNodeIdUnknown, never the row of the node that replaced it (isDisposed is
        // generation-aware, isDeleted alone is not)
        if (this.isDisposed()) {
            return new DataValue({ statusCode: StatusCodes.BadNodeIdUnknown });
        }
        // the Browse gate and the derived UserAccessLevel share one permission evaluation,
        // taken only for the attributes the gate applies to: the Value and RolePermissions
        // reads skip this Browse-gate lookup (a Value read still evaluates the permissions
        // in its own status chain)
        const gated =
            attributeId !== AttributeIds.Value &&
            attributeId !== AttributeIds.RolePermissions &&
            attributeId !== AttributeIds.UserRolePermissions;
        let permissions: PermissionFlag | undefined;
        if (gated) {
            permissions = this.space.permissions.permissions(context, this.index);
            if (!this.space.permissions.canBrowse(context, this.index, permissions)) {
                // as the Read service: the Browse permission lets a Client read the attributes other
                // than Value and RolePermissions (the Variable view answers the Value)
                return new DataValue({ statusCode: StatusCodes.BadUserAccessDenied });
            }
        }
        // the Value alone takes a range or an encoding (the Variable view answers it)
        if (indexRange?.isDefined()) {
            return new DataValue({ statusCode: StatusCodes.BadIndexRangeNoData });
        }
        if (isDataEncoding(dataEncoding)) {
            return new DataValue({ statusCode: StatusCodes.BadDataEncodingInvalid });
        }
        if (attributeId === AttributeIds.UserAccessLevel && this.nodeClass === NodeClass.Variable) {
            // derived per session at read time, as the Read service answers it; other node
            // classes fall through to the reader, which answers BadAttributeIdInvalid (a
            // deleted or reused node was already answered above)
            return byteDataValue(this.space.permissions.userAccessLevel(context, this.index, permissions));
        }
        return attributeDataValue(this.space.reader, this.index, attributeId);
    }

    public toString(): string {
        return `${this.nodeId.toString()} ${this.browseName.toString()}`;
    }
}

const wellKnown: Record<string, NodeId> = {
    HierarchicalReferences: HIERARCHICAL_REFERENCES,
    Aggregates: AGGREGATES,
    HasComponent: HAS_COMPONENT,
    HasProperty: HAS_PROPERTY,
    HasTypeDefinition: HAS_TYPE_DEFINITION,
    Organizes: new NodeId(NodeIdType.NUMERIC, 35, 0),
    HasSubtype: new NodeId(NodeIdType.NUMERIC, 45, 0),
    HasChild: new NodeId(NodeIdType.NUMERIC, 34, 0)
};
function wellKnownReferenceType(name: string): NodeId {
    const id = wellKnown[name];
    if (!id) {
        throw new Error(`StoreNodeView: unknown reference type name ${name}`);
    }
    return id;
}

export { AttributeIds };

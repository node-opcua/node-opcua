/**
 * @module node-opcua-address-space
 */

import type {
    AddEnumerationTypeOptions,
    AddMethodOptions,
    AddObjectOptions,
    AddObjectTypeOptions,
    AddReferenceOpts,
    AddReferenceTypeOptions,
    AddVariableOptions,
    AddVariableTypeOptions,
    AddViewOptions,
    AddYArrayItemOptions,
    BaseNode,
    BaseNodeEvents,
    CreateDataTypeOptions,
    CreateNodeOptions,
    NodesetExportOptions,
    RequiredModel,
    UADataType,
    UAEventType,
    UAMethod,
    UAObject,
    UAObjectType,
    UAReference,
    UAReferenceType,
    UAVariable,
    UAVariableType,
    UAView
} from "node-opcua-address-space-base";
import { assert } from "node-opcua-assert";
import {
    AccessRestrictionsFlag,
    BrowseDirection,
    coerceLocalizedText,
    coerceQualifiedName,
    NodeClass,
    QualifiedName,
    type QualifiedNameLike
} from "node-opcua-data-model";
import { dumpIf, make_errorLog, make_warningLog } from "node-opcua-debug";
import { coerceNodeId, NodeId, NodeIdType, resolveNodeId } from "node-opcua-nodeid";
import type { UAAnalogItem, UADataItem, UAInitialState, UAState } from "node-opcua-nodeset-ua";
import type { RolePermissionType, RolePermissionTypeOptions } from "node-opcua-types";
import { DataType, type VariantOptions } from "node-opcua-variant";
import type {
    AddMultiStateDiscreteOptions,
    AddMultiStateValueDiscreteOptions,
    AddTwoStateDiscreteOptions,
    AddTwoStateVariableOptions
} from "../api/address_space_ts.js";
import type {
    InstantiateAlarmConditionOptions,
    InstantiateLimitAlarmOptions,
    InstantiateOffNormalAlarmOptions,
    UATwoStateDiscreteEx,
    UAYArrayItemEx
} from "../api/index.js";
import type { InstantiateConditionOptions } from "../api/interfaces/alarms_and_conditions/instantiate_condition_options.js";
import type { InstantiateExclusiveDeviationAlarmOptions } from "../api/interfaces/alarms_and_conditions/instantiate_exclusive_deviation_alarm_options.js";
import type { InstantiateNonExclusiveDeviationAlarmOptions } from "../api/interfaces/alarms_and_conditions/instantiate_non_exclusive_deviation_alarm_options.js";
import type { InstantiateNonExclusiveLimitAlarmOptions } from "../api/interfaces/alarms_and_conditions/instantiate_non_exclusive_limit_alarm_options.js";
import type { UAAlarmConditionEx } from "../api/interfaces/alarms_and_conditions/ua_alarm_condition_ex.js";
import type { UAConditionEx } from "../api/interfaces/alarms_and_conditions/ua_condition_ex.js";
import type { UADiscreteAlarmEx } from "../api/interfaces/alarms_and_conditions/ua_discrete_alarm_ex.js";
import type { UAExclusiveDeviationAlarmEx } from "../api/interfaces/alarms_and_conditions/ua_exclusive_deviation_alarm_ex.js";
import type { UAExclusiveLimitAlarmEx } from "../api/interfaces/alarms_and_conditions/ua_exclusive_limit_alarm_ex.js";
import type { UALimitAlarmEx } from "../api/interfaces/alarms_and_conditions/ua_limit_alarm_ex.js";
import type { UANonExclusiveDeviationAlarmEx } from "../api/interfaces/alarms_and_conditions/ua_non_exclusive_deviation_alarm_ex.js";
import type { UANonExclusiveLimitAlarmEx } from "../api/interfaces/alarms_and_conditions/ua_non_exclusive_limit_alarm_ex.js";
import type { UAMultiStateDiscreteEx } from "../api/interfaces/data_access/ua_multistate_discrete_ex.js";
import type { UAMultiStateValueDiscreteEx } from "../api/interfaces/data_access/ua_multistate_value_discrete_ex.js";
import type { UAStateMachineEx } from "../api/interfaces/state_machine/ua_state_machine_type.js";
import type { UATransitionEx } from "../api/interfaces/state_machine/ua_transition_ex.js";
import type { NodesetRecord } from "../api/loader/nodeset_record.js";
import type { AddAnalogDataItemOptions, AddDataItemOptions } from "../api/namespace_data_access.js";
import type { UATwoStateVariableEx } from "../api/ua_two_state_variable_ex.js";
import { _handle_delete_node_model_change_event, _handle_model_change_event } from "./address_space_change_event_tools.js";
import type { AddressSpacePrivate } from "./address_space_private.js";
import type { UAAcknowledgeableConditionImpl } from "./alarms_and_conditions/index.js";
import type { UAOffNormalAlarmEx } from "./alarms_and_conditions/ua_off_normal_alarm_impl.js";
import { BaseNodeImpl } from "./base_node_impl.js";
import { BaseNode_getPrivate } from "./base_node_private.js";
import {
    instantiateAcknowledgeableCondition,
    instantiateAlarmCondition,
    instantiateCondition,
    instantiateDiscreteAlarm,
    instantiateExclusiveDeviationAlarm,
    instantiateExclusiveLimitAlarm,
    instantiateLimitAlarm,
    instantiateNonExclusiveDeviationAlarm,
    instantiateNonExclusiveLimitAlarm,
    instantiateOffNormalAlarm
} from "./condition_factory.js";
import { _coerce_parent, _handle_hierarchy_parent } from "./handle_hierarchy_parent.js";
//
import { type NamespacePrivate, UANamespace_process_modelling_rule } from "./namespace_private.js";
import {
    addAnalogDataItem,
    addDataItem,
    addEnumerationType,
    addEventType,
    addFolder,
    addMethod,
    addMultiStateDiscrete,
    addMultiStateValueDiscrete,
    addObject,
    addObjectType,
    addReferenceType,
    addState,
    addTransition,
    addTwoStateDiscrete,
    addTwoStateVariable,
    addVariable,
    addVariableType,
    addView,
    addYArrayItem,
    createDataType
} from "./node_factory.js";
import { type ConstructNodeIdOptions, NodeIdManager } from "./nodeid_manager.js";
import type { NamespaceToImageOptions, ToNodesetRecordsOptions } from "./nodeset_tools/nodeset_to_records.js";
import { coerceRolePermissions } from "./role_permissions.js";
import { UADataTypeImpl } from "./ua_data_type_impl.js";
import { UAMethodImpl } from "./ua_method_impl.js";
import { UAObjectImpl } from "./ua_object_impl.js";
import { UAObjectTypeImpl } from "./ua_object_type_impl.js";
import { UAReferenceTypeImpl } from "./ua_reference_type_impl.js";
import { UAVariableImpl } from "./ua_variable_impl.js";
import { UAVariableTypeImpl } from "./ua_variable_type_impl.js";
import { UAViewImpl } from "./ua_view_impl.js";

function _makeHashKey(nodeId: NodeId): string | number {
    switch (nodeId.identifierType) {
        case NodeIdType.STRING:
        case NodeIdType.GUID:
            return nodeId.value as string;
        case NodeIdType.NUMERIC:
            return nodeId.value as number;
        default:
            /* c8 ignore start */
            if (nodeId.identifierType !== NodeIdType.BYTESTRING) {
                throw new Error("invalid nodeIdType");
            }
            /* c8 ignore stop */
            return nodeId.value ? nodeId.value.toString() : "OPAQUE:0";
    }
}
const doDebug = false;
export const errorLog = make_errorLog("AddressSpace");
export const warningLog = make_warningLog("AddressSpace");

const regExp1 = /^(s|i|b|g)=/;
const regExpNamespaceDotBrowseName = /^[0-9]+:(.*)/;

export interface AddFolderOptions {
    browseName: QualifiedNameLike;
}

export interface AddVariableOptions2 extends AddVariableOptions {
    nodeClass?: NodeClass.Variable;
}

function detachNode(node: BaseNode) {
    const addressSpace = node.addressSpace;
    const nonHierarchicalReferences = node.findReferencesEx("NonHierarchicalReferences", BrowseDirection.Inverse);
    for (const ref of nonHierarchicalReferences) {
        assert(!ref.isForward);
        ref.node?.removeReference({
            isForward: !ref.isForward,
            nodeId: node.nodeId,
            referenceType: ref.referenceType
        });
    }
    const nonHierarchicalReferencesF = node.findReferencesEx("NonHierarchicalReferences", BrowseDirection.Forward);
    for (const ref of nonHierarchicalReferencesF) {
        if (!ref.node) {
            // could be a special case of a frequently use target node such as ModellingRule_Mandatory that do not back trace
            // their reference
            continue;
        }
        assert(ref.isForward);
        ref.node?.removeReference({
            isForward: !ref.isForward,
            nodeId: node.nodeId,
            referenceType: ref.referenceType
        });
    }

    // remove reversed Hierarchical references
    const hierarchicalReferences = node.findReferencesEx("HierarchicalReferences", BrowseDirection.Inverse);
    for (const ref of hierarchicalReferences) {
        assert(!ref.isForward);
        const parent = addressSpace.findNode(ref.nodeId) as BaseNode;
        parent.removeReference({
            isForward: !ref.isForward,
            nodeId: node.nodeId,
            referenceType: ref.referenceType
        });
    }
    (<BaseNodeImpl>node).unpropagate_back_references();
}

interface NamespaceConstructorOptions {
    addressSpace: AddressSpacePrivate;
    index: number;
    namespaceUri: string;
    publicationDate: Date;
    version: string;
}

export function toNodeId(nodeId: NodeId | { nodeId: NodeId } | string | number | undefined): NodeId | undefined {
    if (!nodeId) {
        return undefined;
    }
    if (nodeId instanceof NodeId) {
        return nodeId;
    }
    if (typeof nodeId === "string") {
        return coerceNodeId(nodeId);
    }
    if (typeof nodeId === "number") {
        return coerceNodeId(nodeId);
    }
    return nodeId.nodeId;
}

/**
 *
 * @constructor
 * @params options {Object}
 * @params options.namespaceUri {string}
 * @params options.addressSpace {IAddressSpace}
 * @params options.index {number}
 * @params options.version="" {string}
 * @params options.publicationDate="" {Date}
 *
 * @internal
 */
export class NamespaceImpl implements NamespacePrivate {
    public static _handle_hierarchy_parent = _handle_hierarchy_parent;
    public static isNonEmptyQualifiedName = isNonEmptyQualifiedName;

    public readonly namespaceUri: string;
    public addressSpace: AddressSpacePrivate;
    public readonly index: number;
    public emulateVersion103 = false;

    public version = "0.0.0";
    public publicationDate: Date = new Date(Date.UTC(1900, 0, 1));

    public registerSymbolicNames = false;

    private _requiredModels?: RequiredModel[];
    private _objectTypeMap: Map<string, UAObjectType>;
    private _variableTypeMap: Map<string, UAVariableType>;
    private _referenceTypeMap: Map<string, UAReferenceType>;
    private _dataTypeMap: Map<string, UADataType>;
    private _referenceTypeMapInv: Map<string, UAReferenceType>;
    private _nodeIdManager: NodeIdManager;
    private _nodeid_index: Map<string | number | Buffer, BaseNode>;
    private _aliases: Map<string, NodeId>;
    private defaultAccessRestrictions?: AccessRestrictionsFlag;
    private defaultRolePermissions?: RolePermissionType[];
    readonly #defaultPermissionsListeners: (() => void)[] = [];

    constructor(options: NamespaceConstructorOptions) {
        /* c8 ignore start */
        if (!(typeof options.namespaceUri === "string")) {
            throw new Error(`NamespaceImpl constructor: namespaceUri must exists and be a string : got ${options.namespaceUri}`);
        }
        /* c8 ignore stop */
        /* c8 ignore start */
        if (typeof options.index !== "number") {
            throw new Error("NamespaceImpl constructor: index must be a number");
        }
        /* c8 ignore stop */
        /* c8 ignore start */
        if (!options.addressSpace) {
            throw new Error("NamespaceImpl constructor: Must specify a valid address space");
        }
        /* c8 ignore stop */

        this.namespaceUri = options.namespaceUri;
        this.addressSpace = options.addressSpace;

        this.index = options.index;
        this._nodeid_index = new Map();
        this._aliases = new Map();
        this._objectTypeMap = new Map();
        this._variableTypeMap = new Map();
        this._referenceTypeMap = new Map();
        this._referenceTypeMapInv = new Map();
        this._dataTypeMap = new Map();
        this._nodeIdManager = new NodeIdManager(this.index, this.addressSpace);
    }

    public getDefaultNamespace(): NamespacePrivate {
        return this.index === 0 ? this : this.addressSpace.getDefaultNamespace();
    }

    public toJSON(): Record<string, string | number | undefined> {
        return {
            index: this.index,
            namespaceUri: this.namespaceUri,
            version: this.version
        };
    }

    public toString(): string {
        return `Namespace({ index: ${this.index}, namespaceUri: "${this.namespaceUri}" })`;
    }

    public [Symbol.for("nodejs.util.inspect.custom")](): string {
        return this.toString();
    }

    public dispose(): void {
        for (const node of this.nodeIterator()) {
            (<BaseNodeImpl>node).dispose();
        }

        this._nodeid_index = new Map();
        this._aliases = new Map();

        this.addressSpace = {} as AddressSpacePrivate;

        this._objectTypeMap = new Map();
        this._variableTypeMap = new Map();
        this._referenceTypeMap = new Map();
        this._referenceTypeMapInv = new Map();
        this._dataTypeMap = new Map();
    }

    public nodeIterator(): IterableIterator<BaseNode> {
        return this._nodeid_index.values();
    }

    public objectTypeIterator(): IterableIterator<UAObjectType> {
        return this._objectTypeMap.values();
    }

    public objectTypeCount(): number {
        return this._objectTypeMap.size;
    }

    public variableTypeIterator(): IterableIterator<UAVariableType> {
        return this._variableTypeMap.values();
    }

    public variableTypeCount(): number {
        return this._variableTypeMap.size;
    }

    public dataTypeIterator(): IterableIterator<UADataType> {
        return this._dataTypeMap.values();
    }

    public dataTypeCount(): number {
        return this._dataTypeMap.size;
    }

    public referenceTypeIterator(): IterableIterator<UAReferenceType> {
        return this._referenceTypeMap.values();
    }

    public referenceTypeCount(): number {
        return this._referenceTypeMap.size;
    }

    public aliasCount(): number {
        return this._aliases.size;
    }

    // The underscore spellings these had before they were published. Callers reached them
    // through a cast, so they cannot be removed without warning; they delegate and are
    // deprecated.

    /** @deprecated use `objectTypeIterator` */
    public _objectTypeIterator(): IterableIterator<UAObjectType> {
        return this.objectTypeIterator();
    }
    /** @deprecated use `objectTypeCount` */
    public _objectTypeCount(): number {
        return this.objectTypeCount();
    }
    /** @deprecated use `variableTypeIterator` */
    public _variableTypeIterator(): IterableIterator<UAVariableType> {
        return this.variableTypeIterator();
    }
    /** @deprecated use `variableTypeCount` */
    public _variableTypeCount(): number {
        return this.variableTypeCount();
    }
    /** @deprecated use `dataTypeIterator` */
    public _dataTypeIterator(): IterableIterator<UADataType> {
        return this.dataTypeIterator();
    }
    /** @deprecated use `dataTypeCount` */
    public _dataTypeCount(): number {
        return this.dataTypeCount();
    }
    /** @deprecated use `referenceTypeIterator` */
    public _referenceTypeIterator(): IterableIterator<UAReferenceType> {
        return this.referenceTypeIterator();
    }
    /** @deprecated use `referenceTypeCount` */
    public _referenceTypeCount(): number {
        return this.referenceTypeCount();
    }
    /** @deprecated use `aliasCount` */
    public _aliasCount(): number {
        return this.aliasCount();
    }

    public findNode2(nodeId: NodeId): BaseNode | null {
        // this one is faster assuming you have a nodeId
        assert(nodeId.namespace === this.index);
        return this._nodeid_index.get(_makeHashKey(nodeId)) || null;
    }
    public findNode(nodeId: string | NodeId): BaseNode | null {
        if (typeof nodeId === "string") {
            if (nodeId.match(regExp1)) {
                nodeId = `ns=${this.index};${nodeId}`;
            }
        }
        nodeId = resolveNodeId(nodeId);
        return this.findNode2(nodeId);
    }

    /**
     *
     * @param objectTypeName {String}
     * @return {UAObjectType|null}
     */
    public findObjectType(objectTypeName: string): UAObjectType | null {
        return this._objectTypeMap.get(objectTypeName) || null;
    }

    /**
     *
     * @param variableTypeName {String}
     * @returns {UAVariableType|null}
     */
    public findVariableType(variableTypeName: string): UAVariableType | null {
        return this._variableTypeMap.get(variableTypeName) || null;
    }
    /**
     *
     * @param dataTypeName {String}
     * @returns {UADataType|null}
     */
    public findDataType(dataTypeName: string): UADataType | null {
        return this._dataTypeMap.get(dataTypeName) || null;
    }

    /**
     *
     * @param referenceTypeName {String}
     * @returns  {ReferenceType|null}
     */
    public findReferenceType(referenceTypeName: string): UAReferenceType | null {
        return this._referenceTypeMap.get(referenceTypeName) || null;
    }

    /**
     * find a ReferenceType by its inverse name.

     * @param inverseName {String} the inverse name of the ReferenceType to find
     * @return {ReferenceType}
     */
    public findReferenceTypeFromInverseName(inverseName: string): UAReferenceType | null {
        assert(typeof inverseName === "string");
        const node = this._referenceTypeMapInv.get(inverseName);
        assert(!node || (node.nodeClass === NodeClass.ReferenceType && node.inverseName.text === inverseName));
        return node ? node : null;
    }

    /**
     *

     * @param alias_name {String} the alias name
     * @param nodeId {NodeId} NodeId must belong to this namespace
     */
    public addAlias(alias_name: string, nodeId: NodeId): void {
        assert(typeof alias_name === "string");
        assert(nodeId instanceof NodeId);
        assert(nodeId.namespace === this.index);
        this._aliases.set(alias_name, nodeId);
    }

    public resolveAlias(name: string): NodeId | null {
        return this._aliases.get(name) || null;
    }

    /**
     * add a new Object type to the address space

     * @param options
     * @param options.browseName {String} the object type name
     * @param [options.displayName] {String|LocalizedText} the display name
     * @param [options.subtypeOf="BaseObjectType"] {String|NodeId|BaseNode} the base class
     * @param [options.nodeId] {String|NodeId} an optional nodeId for this objectType,
     *                                         if not provided a new nodeId will be created
     * @param [options.isAbstract = false] {Boolean}
     * @param [options.eventNotifier = 0] {Integer}
     * @param [options.postInstantiateFunc = null] {Function}
     *
     */
    public addObjectType(options: AddObjectTypeOptions): UAObjectType {
        return addObjectType.call(this, options);
    }

    /**
     * add a new Variable type to the address space

     * @param options
     * @param options.browseName {String} the object type name
     * @param [options.displayName] {String|LocalizedText} the display name
     * @param [options.subtypeOf="BaseVariableType"] {String|NodeId|BaseNode} the base class
     * @param [options.nodeId] {String|NodeId} an optional nodeId for this objectType,
     *                                             if not provided a new nodeId will be created
     * @param [options.isAbstract = false] {Boolean}
     * @param options.dataType {String|NodeId} the variable DataType
     * @param [options.valueRank = -1]
     * @param [options.arrayDimensions = null] { Array<Int>>
     *
     */
    public addVariableType(options: AddVariableTypeOptions): UAVariableType {
        return addVariableType.call(this, options);
    }

    /**
     * add a variable as a component of the parent node
     */
    public addVariable(options: AddVariableOptions): UAVariable {
        return addVariable.call(this, options);
    }

    public addView(options: AddViewOptions): UAView {
        return addView.call(this, options);
    }

    public addObject(options1: AddObjectOptions): UAObject {
        return addObject.call(this, options1);
    }

    /**
     *

     * @param parentFolder
     * @param options {String|Object}
     * @param options.browseName {String} the name of the folder
     * @param [options.nodeId] {NodeId}. An optional nodeId for this object
     *
     * @return {BaseNode}
     */
    public addFolder(parentFolder: UAObject, options: AddFolderOptions | string): UAObject {
        return addFolder.call(this, parentFolder, options);
    }

    /**

     * @param options
     * @param options.isAbstract
     * @param options.browseName
     * @param options.inverseName
     */
    public addReferenceType(options: AddReferenceTypeOptions): UAReferenceType {
        return addReferenceType.call(this, options);
    }

    /**
     */
    // returns the published type, not UAMultiStateDiscreteImpl: two generic signatures are
    // compared with their parameters erased to constraints, so declaring the narrower one
    // here makes this method fail to satisfy the very interface it implements
    public addMultiStateDiscrete<T, DT extends DataType>(options: AddMultiStateDiscreteOptions): UAMultiStateDiscreteEx<T, DT> {
        return addMultiStateDiscrete.call(this, options) as UAMultiStateDiscreteEx<T, DT>;
    }

    /**

     */
    public createDataType(options: CreateDataTypeOptions): UADataType {
        return createDataType.call(this, options);
    }

    /**

     * @param options
     * @param options.nodeClass
     * @param [options.nodeVersion {String} = "0" ] install nodeVersion
     * @param [options.modellingRule {String} = null]
     * @internal
     */
    public createNode(options: CreateNodeOptions): BaseNode {
        let node: BaseNode = null as unknown as BaseNode;

        const addressSpace = this.addressSpace;
        addressSpace.modelChangeTransaction(() => {
            assert(isNonEmptyQualifiedName(options.browseName));
            // xx assert(Object.prototype.hasOwnProperty.call(options,"browseName") && options.browseName.length > 0);

            assert(Object.hasOwn(options, "nodeClass"));
            options.references = addressSpace.normalizeReferenceTypes(options.references);

            const references = _copy_references(options.references);

            _handle_hierarchy_parent(addressSpace, references, options);

            _handle_event_hierarchy_parent(addressSpace, references, options);

            UANamespace_process_modelling_rule(references, options.modellingRule);

            options.references = references;

            node = this.internalCreateNode(options);
            assert(node.nodeId instanceof NodeId);

            node.propagate_back_references();

            node.install_extra_properties();

            _create_node_version_if_needed(node, options);

            _handle_model_change_event(node as BaseNodeImpl);
        });
        return node;
    }

    /**
     * remove the specified Node from the address space
     *

     * @param  nodeOrNodeId
     *
     *
     */
    public deleteNode(nodeOrNodeId: NodeId | BaseNode): void {
        let node: BaseNodeImpl | null = null;
        let nodeId: NodeId = new NodeId();
        if (nodeOrNodeId instanceof NodeId) {
            nodeId = nodeOrNodeId;
            node = this.findNode(nodeId) as BaseNodeImpl;
            /* c8 ignore start */
            if (!node) {
                throw new Error(` deleteNode : cannot find node with nodeId${nodeId.toString()}`);
            }
            /* c8 ignore stop */
        } else if (nodeOrNodeId instanceof BaseNodeImpl) {
            node = nodeOrNodeId;
            nodeId = node.nodeId;
        }
        /* c8 ignore start */
        if (nodeId.namespace !== this.index) {
            throw new Error("this node doesn't belong to this namespace");
        }
        /* c8 ignore stop */

        const addressSpace = this.addressSpace;

        addressSpace.modelChangeTransaction(() => {
            /* c8 ignore start */
            if (!node) {
                throw new Error("this node doesn't belong to this namespace");
            }
            /* c8 ignore stop */
            // notify parent that node is being removed
            const hierarchicalReferences = node.findReferencesEx("HierarchicalReferences", BrowseDirection.Inverse);
            for (const ref of hierarchicalReferences) {
                assert(!ref.isForward);
                const parent = addressSpace.findNode(ref.nodeId) as BaseNodeImpl;
                assert(parent);
                parent._on_child_removed(node);
            }

            function deleteNodePointedByReference(ref: { nodeId: NodeId }) {
                const o = addressSpace.findNode(ref.nodeId) as BaseNode;
                addressSpace.deleteNode(o.nodeId);
            }

            // recursively delete all nodes below in the hierarchy of nodes
            // TODO : a better idea would be to extract any references of type "HasChild"
            const components = node.findReferencesEx("HasComponent", BrowseDirection.Forward);
            const properties = node.findReferencesEx("HasProperty", BrowseDirection.Forward);
            // TODO: shall we delete nodes pointed by "Organizes" links here ?
            const subFolders = node.findReferencesEx("Organizes", BrowseDirection.Forward);

            for (const r of components) {
                deleteNodePointedByReference(r);
            }
            for (const r of properties) {
                deleteNodePointedByReference(r);
            }
            for (const r of subFolders) {
                deleteNodePointedByReference(r);
            }

            _handle_delete_node_model_change_event(node);

            detachNode(node);

            // delete nodes from global index
            const namespace = addressSpace.getNamespace(node.nodeId.namespace);
            namespace._deleteNode(node);
        });
    }

    /**
     * Empty the namespace: every node it holds goes, and so does every reference that crossed
     * between one of them and a node of another namespace. The namespace object itself survives,
     * registered under the same index and uri, ready to be populated again - this is a recycle,
     * not a {@link dispose}.
     *
     * Only the references that cross out are severed. A reference between two nodes of this
     * namespace needs no work at all: both ends are about to be dropped and nothing outside will
     * ever ask about them again. On a model grafted onto loaded base nodesets the crossing
     * references are a small fraction of the total, which is what makes this cheaper than
     * deleting the nodes one by one.
     *
     * @internal
     *
     * Callers want {@link IAddressSpace.deleteNamespace}: the rest of the operation - the single
     * model-change transaction, the DataType factory of this namespace, the address space's set
     * of historizing nodes - is address-space state that a namespace has no business reaching
     * into.
     */
    public _deleteAllNodes(): void {
        const addressSpace = this.addressSpace;
        const index = this.index;

        // a node deleted while someone watches for model changes still has to say so; the probe
        // is skipped wholesale when nobody is listening (see AddressSpace#suspendModelChangeEvents)
        for (const node of this._nodeid_index.values()) {
            _handle_delete_node_model_change_event(node);
        }

        for (const node of this._nodeid_index.values()) {
            const _private = BaseNode_getPrivate(node);
            // snapshot first: removing the far end of a reference mutates this node's own indexes
            const crossing: UAReference[] = [];
            for (const ref of _private._referenceIdx.values()) {
                if (ref.nodeId.namespace !== index) {
                    crossing.push(ref);
                }
            }
            for (const ref of _private._back_referenceIdx.values()) {
                if (ref.nodeId.namespace !== index) {
                    crossing.push(ref);
                }
            }
            for (const ref of crossing) {
                const other = addressSpace.findNode(ref.nodeId);
                if (!other) {
                    // the other end was never there, or has gone already: nothing holds this
                    continue;
                }
                // removeReference copes with the reference being held by either end, and undoes
                // the child accessor, the hierarchical index and the memoized scans on both
                other.removeReference({
                    isForward: !ref.isForward,
                    nodeId: node.nodeId,
                    referenceType: ref.referenceType
                });
            }
        }

        for (const node of this._nodeid_index.values()) {
            (<BaseNodeImpl>node).dispose();
        }

        // the per-node unregister of _deleteNode would walk every map entry; emptying them
        // outright says the same thing and is what makes the namespace reusable
        this._nodeid_index = new Map();
        this._aliases = new Map();
        this._objectTypeMap = new Map();
        this._variableTypeMap = new Map();
        this._referenceTypeMap = new Map();
        this._referenceTypeMapInv = new Map();
        this._dataTypeMap = new Map();

        // the counter restarts, so a second population hands out the same ids as the first; the
        // symbolic name table is kept, for the same reason
        this._nodeIdManager.reset();

        // the header the nodeset carried, which the next population will set again
        this._requiredModels = undefined;
        this.version = "0.0.0";
        this.publicationDate = new Date(Date.UTC(1900, 0, 1));
    }

    /**
     * @internal
     */
    public getStandardsNodeIds(): { referenceTypeIds: { [key: string]: string }; objectTypeIds: { [key: string]: string } } {
        const standardNodeIds = {
            objectTypeIds: {} as { [key: string]: string },
            referenceTypeIds: {} as { [key: string]: string }
        };

        for (const referenceType of this._referenceTypeMap.values()) {
            standardNodeIds.referenceTypeIds[referenceType?.browseName?.name as string] = referenceType.nodeId.toString();
        }
        for (const objectType of this._objectTypeMap.values()) {
            standardNodeIds.objectTypeIds[objectType?.browseName?.name as string] = objectType.nodeId.toString();
        }
        return standardNodeIds;
    }

    // - Events --------------------------------------------------------------------------------------
    /**
     * add a new event type to the address space

     * @param options
     * @param options.browseName {String} the eventType name
     * @param [options.subtypeOf ="BaseEventType"]
     * @param [options.isAbstract = true]
     * @return {UAObjectType} : the object type
     *
     * @example
     *
     *      var evtType = namespace.addEventType({
     *          browseName: "MyAuditEventType",
     *          subtypeOf:  "AuditEventType"
     *      });
     *      var myConditionType = namespace.addEventType({
     *          browseName: "MyConditionType",
     *          subtypeOf:  "ConditionType",
     *          isAbstract: false
     *      });
     *
     */
    public addEventType(options: AddObjectTypeOptions): UAObjectType {
        return addEventType.call(this, options);
    }

    // ---------------------------------------------------------------------------------------------------
    /**
     *
     */
    public addDataItem<T, DT extends DataType>(options: AddDataItemOptions): UADataItem<T, DT> {
        return addDataItem.call(this, options) as UADataItem<T, DT>;
    }

    /**
     *

     *
     * AnalogDataItem DataItems that represent continuously-variable physical quantities ( e.g., length, temperature),
     * in contrast to the digital representation of data in discrete  items
     * NOTE Typical examples are the values provided by temperature sensors or pressure sensors. OPC UA defines a
     * specific UAVariableType to identify an AnalogItem. Properties describe the possible ranges of  AnalogItems.
     *
     *
     * @example:
     *
     *
     *   namespace.add_analog_dataItem({
     *      componentOf: parentObject,
     *      browseName: "TemperatureSensor",
     *
     *      definition: "(tempA -25) + tempB",
     *      valuePrecision: 0.5,
     *      //-
     *      instrumentRange: { low: 100 , high: 200}, // optional
     *      engineeringUnitsRange: { low: 100 , high: 200}, // mandatory
     *      engineeringUnits: standardUnits.degree_celsius,, // optional
     *
     *      // access level
     *      accessLevel: 1
     *      minimumSamplingInterval: 10,
     *
     *   });
     *
  
     * @return {UAVariable}
     */
    public addAnalogDataItem<T, DT extends DataType>(options: AddAnalogDataItemOptions): UAAnalogItem<T, DT> {
        return addAnalogDataItem.call(this, options) as UAAnalogItem<T, DT>;
    }

    /**
     *

     * @param options {Object}
     * @param options.browseName {String}
     * @param [options.nodeId  {NodeId}]
     * @param [options.value {UInt32} = 0 }
     * @param options.enumValues { EnumValueType[]| {Key,Value} }
     * @return {Object|UAVariable}
     *
     * @example
     *
     *
     *      namespace.addMultiStateValueDiscrete({
     *          componentOf:parentObj,
     *          browseName: "myVar",
     *          enumValues: {
     *              "Red":    0xFF0000,
     *              "Green":  0x00FF00,
     *              "Blue":   0x0000FF
     *          }
     *      });
     *      addMultiStateValueDiscrete(parentObj,{
     *          browseName: "myVar",
     *          enumValues: [
     *              {
     *                 value: 0xFF0000,
     *                 displayName: "Red",
     *                 description: " The color Red"
     *              },
     *              {
     *                 value: 0x00FF000,
     *                 displayName: "Green",
     *                 description: " The color Green"
     *              },
     *              {
     *                 value: 0x0000FF,
     *                 displayName: "Blue",
     *                 description: " The color Blue"
     *              }
     *
     *          ]
     *      });
     */
    public addMultiStateValueDiscrete<T, DT extends DataType>(
        options: AddMultiStateValueDiscreteOptions
    ): UAMultiStateValueDiscreteEx<T, DT> {
        return addMultiStateValueDiscrete.call(this, options) as UAMultiStateValueDiscreteEx<T, DT>;
    }

    // -
    /**
     *

     * @param options
     * @param options.componentOf {NodeId}
     * @param options.browseName {String}
     * @param options.title {String}
     * @param [options.instrumentRange]
     * @param [options.instrumentRange.low] {Double}
     * @param [options.instrumentRange.high] {Double}
     * @param options.engineeringUnitsRange.low {Double}
     * @param options.engineeringUnitsRange.high {Double}
     * @param options.engineeringUnits {String}
     * @param [options.nodeId = {NodeId}]
     * @param options.accessLevel
     * @param options.userAccessLevel
     * @param options.title {String}
     * @param options.axisScaleType {AxisScaleEnumeration}
     *
     * @param options.xAxisDefinition {AxisInformation}
     * @param options.xAxisDefinition.engineeringUnits  EURange
     * @param options.xAxisDefinition.range
     * @param options.xAxisDefinition.range.low
     * @param options.xAxisDefinition.range.high
     * @param options.xAxisDefinition.title  {LocalizedText}
     * @param options.xAxisDefinition.axisScaleType {AxisScaleEnumeration}
     * @param options.xAxisDefinition.axisSteps = <null>  {Array<Double>}
     * @param options.value
     */
    public addYArrayItem<DT extends DataType.Double | DataType.Float>(options: AddYArrayItemOptions): UAYArrayItemEx<DT> {
        return addYArrayItem.call(this, options) as UAYArrayItemEx<DT>;
    }

    // - Methods ----------------------------------------------------------------------------------------------------
    /**

     * @param parentObject {Object}
     * @param options {Object}
     * @param [options.nodeId=null] {NodeId} the object nodeid.
     * @param [options.browseName=""] {String} the object browse name.
     * @param [options.description=""] {String} the object description.
     * @param options.inputArguments  {Array<Argument>}
     * @param options.outputArguments {Array<Argument>}
     * @return {Object}
     */
    public addMethod(parentObject: UAObject, options: AddMethodOptions): UAMethod {
        return addMethod.call(this, parentObject, options);
    }

    // - Enumeration ------------------------------------------------------------------------------------------------

    /**
     *

     * @param options
     * @param options.browseName  {String}
     * @param options.enumeration {Array}
     * @param options.enumeration[].displayName {String|LocalizedText}
     * @param options.enumeration[].value       {Number}
     * @param options.enumeration[].description {String|LocalizedText|null}
     */
    public addEnumerationType(options: AddEnumerationTypeOptions): UADataType {
        return addEnumerationType.call(this, options);
    }

    // -------------------------------------------------------------------------
    // State and Transition
    // -------------------------------------------------------------------------
    public toNodeset2XML(_options?: NodesetExportOptions): string {
        return "<toNodeset2XML>has not be installed</toNodeset2XML>!";
    }
    // installed by impl/nodeset_tools/nodeset_to_records.ts
    public toNodesetRecords(_options?: ToNodesetRecordsOptions): Iterable<NodesetRecord> {
        throw new Error("toNodesetRecords has not been installed");
    }
    public toNodesetImage(_options?: NamespaceToImageOptions): Promise<Uint8Array> {
        throw new Error("toNodesetImage has not been installed");
    }
    public setRequiredModels(requiredModels: RequiredModel[]): void {
        this._requiredModels = requiredModels;
    }
    public getRequiredModels(): RequiredModel[] | undefined {
        return this._requiredModels;
    }

    // -------------------------------------------------------------------------
    // State and Transition
    // -------------------------------------------------------------------------
    /**
     */
    public addState(
        component: UAStateMachineEx,
        stateName: QualifiedNameLike,
        stateNumber: number,
        isInitialState: boolean
    ): UAState | UAInitialState {
        return addState.call(this, component, stateName, stateNumber, isInitialState);
    }

    /**
     */
    public addTransition(
        component: UAStateMachineEx,
        fromState: string,
        toState: string,
        transitionNumber: number,
        browseName?: QualifiedNameLike
    ): UATransitionEx {
        return addTransition.call(this, component, fromState, toState, transitionNumber, browseName);
    }

    /**

     *
     * @return {UATwoStateVariable}
     */
    public addTwoStateVariable(options: AddTwoStateVariableOptions): UATwoStateVariableEx {
        return addTwoStateVariable.call(this, options);
    }

    /**

     *
     * Add a TwoStateDiscrete Variable
     * @return {UATwoStateDiscrete}
     */
    public addTwoStateDiscrete(options: AddTwoStateDiscreteOptions): UATwoStateDiscreteEx {
        return addTwoStateDiscrete.call(this, options);
    }

    // --- Alarms & Conditions -------------------------------------------------
    public instantiateCondition(
        conditionTypeId: UAEventType | NodeId | string,
        options: InstantiateConditionOptions,
        data: Record<string, VariantOptions>
    ): UAConditionEx {
        return instantiateCondition.call(this, conditionTypeId, options, data);
    }

    public instantiateAcknowledgeableCondition(
        conditionTypeId: UAEventType | NodeId | string,
        options: InstantiateAlarmConditionOptions,
        data?: Record<string, VariantOptions>
    ): UAAcknowledgeableConditionImpl {
        return instantiateAcknowledgeableCondition.call(this, conditionTypeId, options, data);
    }

    public instantiateAlarmCondition(
        alarmConditionTypeId: UAEventType | NodeId | string,
        options: InstantiateAlarmConditionOptions,
        data?: Record<string, VariantOptions>
    ): UAAlarmConditionEx {
        return instantiateAlarmCondition.call(this, alarmConditionTypeId, options, data);
    }

    public instantiateLimitAlarm(
        limitAlarmTypeId: UAEventType | NodeId | string,
        options: InstantiateLimitAlarmOptions,
        data?: Record<string, VariantOptions>
    ): UALimitAlarmEx {
        return instantiateLimitAlarm.call(this, limitAlarmTypeId, options, data);
    }

    public instantiateExclusiveLimitAlarm(
        exclusiveLimitAlarmTypeId: UAEventType | NodeId | string,
        options: InstantiateLimitAlarmOptions,
        data?: Record<string, VariantOptions>
    ): UAExclusiveLimitAlarmEx {
        return instantiateExclusiveLimitAlarm.call(this, exclusiveLimitAlarmTypeId, options, data);
    }

    public instantiateExclusiveDeviationAlarm(
        options: InstantiateExclusiveDeviationAlarmOptions,
        data?: Record<string, VariantOptions>
    ): UAExclusiveDeviationAlarmEx {
        return instantiateExclusiveDeviationAlarm.call(this, options, data);
    }

    public instantiateNonExclusiveLimitAlarm(
        nonExclusiveLimitAlarmTypeId: UAEventType | NodeId | string,
        options: InstantiateNonExclusiveLimitAlarmOptions,
        data?: Record<string, VariantOptions>
    ): UANonExclusiveLimitAlarmEx {
        return instantiateNonExclusiveLimitAlarm.call(this, nonExclusiveLimitAlarmTypeId, options, data);
    }

    public instantiateNonExclusiveDeviationAlarm(
        options: InstantiateNonExclusiveDeviationAlarmOptions,
        data?: Record<string, VariantOptions>
    ): UANonExclusiveDeviationAlarmEx {
        return instantiateNonExclusiveDeviationAlarm.call(this, options, data);
    }

    public instantiateDiscreteAlarm(
        discreteAlarmType: UAEventType | NodeId | string,
        options: InstantiateAlarmConditionOptions,
        data?: Record<string, VariantOptions>
    ): UADiscreteAlarmEx {
        return instantiateDiscreteAlarm.call(this, discreteAlarmType, options, data);
    }
    public instantiateOffNormalAlarm(
        options: InstantiateOffNormalAlarmOptions,
        data?: Record<string, VariantOptions>
    ): UAOffNormalAlarmEx {
        return instantiateOffNormalAlarm.call(this, options, data);
    }

    // default roles and permissions
    public setDefaultRolePermissions(rolePermissions: RolePermissionTypeOptions[] | null): void {
        this.defaultRolePermissions = rolePermissions ? coerceRolePermissions(rolePermissions) : undefined;
        this.#notifyDefaultPermissionsChanged();
    }
    public getDefaultRolePermissions(): RolePermissionType[] | null {
        return this.defaultRolePermissions || null;
    }
    public setDefaultAccessRestrictions(accessRestrictions: AccessRestrictionsFlag): void {
        this.defaultAccessRestrictions = accessRestrictions;
        this.#notifyDefaultPermissionsChanged();
    }
    public onDefaultPermissionsChanged(listener: () => void): () => void {
        this.#defaultPermissionsListeners.push(listener);
        return () => {
            const i = this.#defaultPermissionsListeners.indexOf(listener);
            if (i >= 0) this.#defaultPermissionsListeners.splice(i, 1);
        };
    }
    #notifyDefaultPermissionsChanged(): void {
        for (const listener of this.#defaultPermissionsListeners.slice()) {
            listener();
        }
    }
    public getDefaultAccessRestrictions(): AccessRestrictionsFlag {
        return this.defaultAccessRestrictions || AccessRestrictionsFlag.None;
    }

    // --- internal stuff
    public constructNodeId(options: ConstructNodeIdOptions): NodeId {
        return this._nodeIdManager.constructNodeId({
            registerSymbolicNames: this.registerSymbolicNames,
            ...options
        });
    }

    public _register(node: BaseNode): void {
        assert(node instanceof BaseNodeImpl, "Expecting a instance of BaseNode in _register");
        assert(node.nodeId instanceof NodeId, "Expecting a NodeId");
        /* c8 ignore start */
        if (node.nodeId.namespace !== this.index) {
            throw new Error(
                "node must belong to this namespace : " +
                    node.nodeId.toString() +
                    "  " +
                    " node.browseName = " +
                    node.browseName.toString() +
                    " this.index = " +
                    this.index
            );
        }
        /* c8 ignore stop */
        assert(node.nodeId.namespace === this.index, "node must belongs to this namespace");
        assert(Object.hasOwn(node, "browseName"), "Node must have a browseName");

        const hashKey = _makeHashKey(node.nodeId);

        /* c8 ignore start */
        if (this._nodeid_index.has(hashKey)) {
            const existingNode = this.findNode(node.nodeId);
            throw new Error(
                "node " +
                    node.browseName.toString() +
                    " nodeId = " +
                    node.nodeId.displayText() +
                    " already registered " +
                    node.nodeId.toString() +
                    "\n" +
                    " in namespace " +
                    this.namespaceUri +
                    " index = " +
                    this.index +
                    "\n" +
                    "existing node = " +
                    existingNode?.toString() +
                    "this parent : " +
                    node.parentNodeId?.toString()
            );
        }
        /* c8 ignore stop */

        this._nodeid_index.set(hashKey, node);

        switch (node.nodeClass) {
            case NodeClass.ObjectType:
                this._registerObjectType(node as UAObjectType);
                break;
            case NodeClass.VariableType:
                this._registerVariableType(node as UAVariableType);
                break;
            case NodeClass.ReferenceType:
                this._registerReferenceType(node as UAReferenceType);
                break;
            case NodeClass.DataType:
                this._registerDataType(node as UADataType);
                break;
            case NodeClass.Object:
            case NodeClass.Variable:
            case NodeClass.Method:
            case NodeClass.View:
                break;
            default:
                errorLog("Invalid class Name", node.nodeClass);
                throw new Error("Invalid class name specified");
        }
    }

    /**

     * @internal
     */
    public internalCreateNode(options: CreateNodeOptions): BaseNode {
        assert(options.nodeClass !== undefined, " options.nodeClass must be specified");
        assert(options.browseName, "options.browseName must be specified");
        // xx assert(options.browseName instanceof QualifiedName
        // ? (options.browseName.namespaceIndex === this.index): true,
        // "Expecting browseName to have the same namespaceIndex as the namespace");

        options.description = coerceLocalizedText(options.description) || "";

        // browseName adjustment
        if (typeof options.browseName === "string") {
            const match = options.browseName.match(regExpNamespaceDotBrowseName);
            if (match) {
                const correctedName = match[1];
                // the application is using an old scheme
                warningLog(
                    "Warning : since node-opcua 0.4.2 " + "namespace index should not be prepended to the browse name anymore"
                );
                warningLog("   ", options.browseName, " will be replaced with ", correctedName);
                warningLog(" Please update your code");

                const indexVerify = parseInt(match[0], 10);
                if (indexVerify !== this.index) {
                    errorLog(
                        "Error: namespace index used at the front of the browseName " +
                            indexVerify +
                            " do not match the index of the current namespace (" +
                            this.index +
                            ")"
                    );
                    errorLog(
                        " Please fix your code so that the created node is inserted in the correct namespace," +
                            " please refer to the NodeOPCUA documentation"
                    );
                }
            }

            options.browseName = new QualifiedName({ name: options.browseName, namespaceIndex: this.index });
        } else if (!(options.browseName instanceof QualifiedName)) {
            options.browseName = new QualifiedName(options.browseName);
        }
        assert(options.browseName instanceof QualifiedName, "Expecting options.browseName to be instanceof  QualifiedName ");

        // ------------- set display name
        if (!options.displayName) {
            assert(typeof options.browseName.name === "string");
            // kept as a string: the node builds the LocalizedText on first read, and most
            // nodes are never asked for their display name
            options.displayName = options.browseName.name || "";
        }
        if (!options.nodeClass || options.nodeClass === undefined) {
            throw new Error("nodeclass must be specified");
        }
        // --- nodeId adjustment
        options.nodeId = this.constructNodeId(options as ConstructNodeIdOptions);
        dumpIf(!options.nodeId, options); // missing node Id
        assert(options.nodeId instanceof NodeId);

        // assert(options.browseName.namespaceIndex === this.index,"Expecting browseName to have
        // the same namespaceIndex as the namespace");

        const Constructor = _constructors_map[NodeClass[options.nodeClass] as keyof typeof _constructors_map];

        if (!Constructor) {
            throw new Error(` missing constructor for NodeClass ${NodeClass[options.nodeClass]}`);
        }

        options.addressSpace = this.addressSpace as AddressSpacePrivate;

        const node = new Constructor(options);
        this._register(node);

        // object shall now be registered
        /* c8 ignore start */
        if (doDebug) {
            assert(this.findNode(node.nodeId) !== null && typeof this.findNode(node.nodeId) === "object");
        }
        /* c8 ignore stop */
        return node;
    }

    public _deleteNode(node: BaseNode): void {
        assert(node instanceof BaseNodeImpl);

        const hashKey = _makeHashKey(node.nodeId);
        /* c8 ignore start */
        if (!this._nodeid_index.has(hashKey)) {
            throw new Error(`deleteNode : nodeId ${node.nodeId.displayText()} is not registered ${node.nodeId.toString()}`);
        }
        /* c8 ignore stop */
        switch (node.nodeClass) {
            case NodeClass.ObjectType:
                this._unregisterObjectType(node as UAObjectType);
                break;
            case NodeClass.VariableType:
                this._unregisterVariableType(node as UAVariableType);
                break;
            case NodeClass.ReferenceType:
                this._unregisterReferenceType(node as UAReferenceType);
                break;
            case NodeClass.DataType:
                this._unregisterDataType(node as UADataType);
                break;
            case NodeClass.Object:
            case NodeClass.Variable:
            case NodeClass.Method:
            case NodeClass.View:
                break;
            default:
                warningLog("Invalid class Name", node.nodeClass);
                throw new Error("Invalid class name specified");
        }
        const deleted = this._nodeid_index.delete(hashKey);
        assert(deleted);
        (<BaseNodeImpl>node).dispose();
    }

    // private  _adjust_options(options: any) {
    //     const ns = this.addressSpace.getNamespaceIndex(this.namespaceUri);
    //     if (!options.nodeId) {
    //         const id = this._getNextAvailableId();
    //         options.nodeId = new NodeId(NodeId.NodeIdType.NUMERIC, id, ns);
    //     }
    //     options.nodeId = NodeId.coerce(options.nodeId);
    //     if (typeof options.browseName === "string") {
    //         options.browseName = new QualifiedName({
    //             name: options.browseName,
    //             namespaceIndex: ns
    //         });
    //     }
    //     return options;
    // }

    private _registerObjectType(node: UAObjectType) {
        assert(this.index === node.nodeId.namespace);
        const key = node.browseName.name || "";
        if (this._objectTypeMap.has(key)) {
            throw new Error(` UAObjectType already declared ${node.browseName.toString()}  ${node.nodeId.toString()}`);
        }
        this._objectTypeMap.set(key, node);
    }

    private _registerVariableType(node: UAVariableType) {
        assert(this.index === node.nodeId.namespace);
        const key = node.browseName.name || "";
        assert(!this._variableTypeMap.has(key), " UAVariableType already declared");
        this._variableTypeMap.set(key, node);
    }

    private _registerReferenceType(node: UAReferenceType) {
        assert(this.index === node.nodeId.namespace);
        assert(node.browseName instanceof QualifiedName);
        const key: string = node.browseName.name || "";
        this._referenceTypeMap.set(key, node);
        this._referenceTypeMapInv.set(node.inverseName.text || "", node);
    }

    private _registerDataType(node: UADataType) {
        assert(this.index === node.nodeId.namespace);
        const key = node.browseName.name || "";
        assert(node.browseName instanceof QualifiedName);
        assert(!this._dataTypeMap.has(key), " DataType already declared");
        this._dataTypeMap.set(key, node);
    }

    private _unregisterObjectType(node: UAObjectType): void {
        const key = node.browseName.name || "";
        this._objectTypeMap.delete(key);
    }

    private _unregisterVariableType(node: UAVariableType): void {
        const key = node.browseName.name || "";
        this._variableTypeMap.delete(key);
    }

    /**
     * the mirror of `_registerReferenceType`: both maps it fills have to be emptied, the inverse
     * one keyed on the inverse name rather than the browse name.
     *
     * Only an entry that still points at this very node goes: `_registerReferenceType` does not
     * refuse a duplicate key the way the object/variable/dataType ones do, so a second reference
     * type of the same browse name (or the same inverse name) would otherwise have its entry
     * removed by the deletion of the first.
     */
    private _unregisterReferenceType(node: UAReferenceType): void {
        const key = node.browseName.name || "";
        if (this._referenceTypeMap.get(key) === node) {
            this._referenceTypeMap.delete(key);
        }
        const inverseKey = node.inverseName?.text || "";
        if (this._referenceTypeMapInv.get(inverseKey) === node) {
            this._referenceTypeMapInv.delete(inverseKey);
        }
    }

    private _unregisterDataType(node: UADataType): void {
        const key = node.browseName.name || "";
        if (this._dataTypeMap.get(key) === node) {
            this._dataTypeMap.delete(key);
        }
    }
}

// each concrete constructor below takes a different, incompatible options type (UADataTypeOptions,
// UAVariableOptions, ...) — the map is only ever indexed by nodeClass and invoked with the matching
// options shape by the caller, so a wider `new (options: any) => ...` signature is required here.
// biome-ignore lint/suspicious/noExplicitAny: see comment above
const _constructors_map: Record<keyof Omit<typeof NodeClass, "Unspecified">, new (options: any) => BaseNodeImpl<BaseNodeEvents>> = {
    DataType: UADataTypeImpl,
    Method: UAMethodImpl,
    Object: UAObjectImpl,
    ObjectType: UAObjectTypeImpl,
    ReferenceType: UAReferenceTypeImpl,
    Variable: UAVariableImpl,
    VariableType: UAVariableTypeImpl,
    View: UAViewImpl
};

function _handle_event_hierarchy_parent(
    addressSpace: AddressSpacePrivate,
    references: AddReferenceOpts[],
    options: CreateNodeOptions
) {
    options.eventSourceOf = _coerce_parent(addressSpace, options.eventSourceOf, addressSpace._coerceNode);
    options.notifierOf = _coerce_parent(addressSpace, options.notifierOf, addressSpace._coerceNode);
    if (options.eventSourceOf) {
        assert(!options.notifierOf, "notifierOf shall not be provided with eventSourceOf ");
        references.push({
            isForward: false,
            nodeId: options.eventSourceOf.nodeId,
            referenceType: "HasEventSource"
        });

        options.eventNotifier = options.eventNotifier || 1;
    } else if (options.notifierOf) {
        assert(!options.eventSourceOf, "eventSourceOf shall not be provided with notifierOf ");
        references.push({
            isForward: false,
            nodeId: options.notifierOf.nodeId,
            referenceType: "HasNotifier"
        });
    }
}
function _copy_reference(reference: UAReference | AddReferenceOpts): AddReferenceOpts {
    assert(Object.hasOwn(reference, "referenceType"));
    assert(Object.hasOwn(reference, "isForward"));
    assert(Object.hasOwn(reference, "nodeId"));
    assert(reference.nodeId instanceof NodeId);
    return {
        isForward: reference.isForward,
        nodeId: reference.nodeId,
        referenceType: reference.referenceType
    };
}

function _copy_references(references?: UAReference[] | AddReferenceOpts[] | null): AddReferenceOpts[] {
    references = references || [];
    return references.map(_copy_reference);
}

export function isNonEmptyQualifiedName(browseName: QualifiedNameLike): boolean {
    if (!browseName) {
        return false;
    }
    if (typeof browseName === "string") {
        return browseName.length >= 0;
    }
    if (!(browseName instanceof QualifiedName)) {
        browseName = new QualifiedName(browseName);
    }
    assert(browseName instanceof QualifiedName);
    return (browseName.name?.length || 0) > 0;
}

function _create_node_version_if_needed(node: BaseNode, options: { nodeVersion?: string }) {
    assert(options);
    if (typeof options.nodeVersion === "string") {
        assert(node.nodeClass === NodeClass.Variable || node.nodeClass === NodeClass.Object);
        /* c8 ignore start */
        if (node.getNodeVersion()) {
            return; // already exists
        }
        /* c8 ignore stop */

        const namespace = node.namespace;
        const nodeVersion = namespace.addVariable({
            browseName: coerceQualifiedName({ name: "NodeVersion", namespaceIndex: 0 }),
            dataType: DataType.String,
            propertyOf: node
        });
        const initialValue = typeof options.nodeVersion === "string" ? options.nodeVersion : "0";
        nodeVersion.setValueFromSource({ dataType: "String", value: initialValue });
    }
}

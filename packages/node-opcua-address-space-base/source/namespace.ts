import type { UInt32 } from "node-opcua-basic-types";
import type { AccessRestrictionsFlag, LocalizedTextLike, NodeClass, QualifiedNameLike } from "node-opcua-data-model";
import type { DataValueOptions } from "node-opcua-data-value";
import type { NodeId, NodeIdLike } from "node-opcua-nodeid";
import type {
    ArgumentOptions,
    AxisInformationOptions,
    AxisScaleEnumeration,
    EnumFieldOptions,
    EUInformationOptions,
    RangeOptions,
    RolePermissionType,
    RolePermissionTypeOptions,
    StructureFieldOptions
} from "node-opcua-types";
import type { Variant, VariantLike } from "node-opcua-variant";

import type { IAddressSpace } from "./address_space.js";
import type { AddReferenceOpts, BaseNode, ConstructNodeIdOptions } from "./base_node.js";
import type { BindVariableOptions } from "./bind_variable.js";
import type { ModellingRuleType } from "./modelling_rule_type.js";
import type { INamespaceIterable } from "./namespace_iteration.js";
import type { UADataType } from "./ua_data_type.js";
import type { UAEventType } from "./ua_event_type.js";
import type { UAMethod } from "./ua_method.js";
import type { UAObject } from "./ua_object.js";
import type { UAObjectType } from "./ua_object_type.js";
import type { UAReference } from "./ua_reference.js";
import type { UAReferenceType } from "./ua_reference_type.js";
import type { UAVariable } from "./ua_variable.js";
import type { UAVariableType } from "./ua_variable_type.js";
import type { UAView } from "./ua_view.js";

/**
 * Decides what an export of a namespace to a NodeSet2 document leaves out.
 */
export interface NodesetExportFilter {
    /**
     * Called for every node of the exported namespaces; false: the node is not exported. The
     * verdict is final and concerns that node only: rejecting a node does not reject its children
     * (they may belong to another parent too), so to leave out a subtree reject each of its nodes.
     */
    node?(node: BaseNode): boolean;
    /** false: this reference of an exported node is not written */
    reference?(node: BaseNode, reference: UAReference): boolean;
}

/** the options of `INamespace.toNodeset2XML` */
export interface NodesetExportOptions {
    /** what to leave out; every node and every reference is written when absent */
    filter?: NodesetExportFilter;
    /**
     * the value written for a Variable or VariableType: a Variant to write instead of the stored value,
     * undefined to write the stored one. It applies with or without a filter.
     */
    value?(node: UAVariable | UAVariableType): Variant | undefined;
    /**
     * the order of the namespaces in the document's namespace table.
     * "dependency" (the default): by loading priority, a namespace after those it depends on.
     * "index": by index in the address space, so that the namespaces of the document keep their relative order.
     */
    namespaceOrder?: "dependency" | "index";
    /**
     * true: every namespace passed for export stays in the namespace table and keeps its Model,
     * even when the filter left it without any node. With `namespaceOrder: "index"` and every
     * namespace exported, a NodeId keeps its namespace index in the document.
     * false (the default): a namespace nothing is written from or to is left out.
     */
    keepEmptyNamespaces?: boolean;
}

export interface CreateNodeOptions {
    addressSpace?: IAddressSpace;
    browseName: QualifiedNameLike;
    nodeId?: NodeIdLike | BaseNode | null;
    nodeClass?: NodeClass;

    displayName?: LocalizedTextLike | LocalizedTextLike[] | null;
    description?: LocalizedTextLike | null;

    rolePermissions?: RolePermissionTypeOptions[];
    accessRestrictions?: AccessRestrictionsFlag;

    references?: AddReferenceOpts[];

    typeDefinition?: NodeIdLike | BaseNode | null;
    componentOf?: NodeIdLike | BaseNode | null;
    eventSourceOf?: NodeIdLike | BaseNode | null;
    notifierOf?: NodeIdLike | BaseNode | null;
    organizedBy?: NodeIdLike | BaseNode | null;
    propertyOf?: NodeIdLike | BaseNode | null;

    subtypeOf?: NodeIdLike | string | BaseNode | null;

    /**
     * the parent the document declares (the `ParentNodeId` attribute of a NodeSet2 node).
     * A node reached by several hierarchical references (an add-in re-exposed from a folder)
     * is parented by the one named here, when it is among them; otherwise the first
     * aggregating reference met is the parent, and a node with none is parented by its single
     * organizing parent.
     */
    parentNodeId?: NodeIdLike | BaseNode | null;

    isAbstract?: boolean;

    nodeVersion?: string;

    modellingRule?: ModellingRuleType;
    eventNotifier?: number;

    postInstantiateFunc?: (instance: BaseNode, tpyeNode: BaseNode, opts?: unknown) => void;
}
export interface AddBaseNodeOptions {
    browseName: QualifiedNameLike;
    nodeId?: NodeIdLike;

    displayName?: LocalizedTextLike | LocalizedTextLike[];
    description?: LocalizedTextLike;

    componentOf?: NodeIdLike | BaseNode;
    eventSourceOf?: NodeIdLike | BaseNode;
    notifierOf?: NodeIdLike | BaseNode;
    organizedBy?: NodeIdLike | BaseNode;
    propertyOf?: NodeIdLike | BaseNode;
    /** the declared parent, see {@link CreateNodeOptions.parentNodeId}; an organizer named here is the parent */
    parentNodeId?: NodeIdLike | BaseNode;

    modellingRule?: ModellingRuleType;

    references?: AddReferenceOpts[];

    /**
     *
     */
    accessRestrictions?: AccessRestrictionsFlag;
    /**
     *
     */
    rolePermissions?: RolePermissionTypeOptions[];
}

export interface AddObjectTypeOptions extends AddBaseNodeOptions {
    isAbstract?: boolean;
    /**
     * @default BaseObjectType
     */
    subtypeOf?: string | UAObjectType;
    eventNotifier?: number;
    postInstantiateFunc?: (node: UAObject) => void;
}

export interface AddVariableTypeOptions extends AddBaseNodeOptions, VariableStuff {
    isAbstract?: boolean;
    /**
     * @default BaseVariableType
     */
    subtypeOf?: string | UAVariableType;
    postInstantiateFunc?: (node: UAVariableType) => void;
    value?: VariantLike;
}

export interface AddReferenceTypeOptions extends AddBaseNodeOptions {
    isAbstract?: boolean;
    inverseName: string;
    subtypeOf?: string | NodeId | UAReferenceType;
}

export interface EnumerationItem {
    description?: LocalizedTextLike;
    displayName: LocalizedTextLike;
    value: number;
}

export interface AddEnumerationTypeOptions extends AddBaseNodeOptions {
    enumeration: string[] | EnumerationItem[];
}

export interface AddObjectOptions extends AddBaseNodeOptions {
    eventNotifier?: number;
    // default value is "BaseObjectType";
    typeDefinition?: string | NodeId | UAObjectType;
    nodeVersion?: string;
    encodingOf?: NodeId | BaseNode;

    addInOf?: NodeId | BaseNode;
}

export interface AddViewOptions extends AddBaseNodeOptions {
    //
    typeDefinition?: string | NodeId | UAObjectType;
}

export interface AddMethodOptions {
    nodeId?: NodeIdLike;
    browseName: QualifiedNameLike;
    displayName?: LocalizedTextLike;
    description?: LocalizedTextLike;
    inputArguments?: ArgumentOptions[];
    modellingRule?: ModellingRuleType;
    outputArguments?: ArgumentOptions[];
    componentOf?: NodeIdLike | BaseNode;
    executable?: boolean;
    userExecutable?: boolean;
    accessRestrictions?: AccessRestrictionsFlag;
    rolePermissions?: RolePermissionTypeOptions[];
}

export type AccessLevelString = string;

// element common between AddVariableTypeOptions and AddVariableOptions
export interface VariableStuff {
    dataType?: string | NodeIdLike | UADataType;
    /**
     * This Attribute indicates whether the Value Attribute of the Variable is an array and how many dimensions
     * the array has.
     * It may have the following values:
     *  n > 1:                      the Value is an array with the specified number of dimensions.
     *  OneDimension (1):           The value is an array with one dimension.
     *  OneOrMoreDimensions (0):    The value is an array with one or more dimensions.
     *  Scalar (-1):                The value is not an array.
     *  Any (-2):                   The value can be a scalar or an array with any number of dimensions.
     *  ScalarOrOneDimension (-3):  The value can be a scalar or a one dimensional array.
     *  NOTE All DataTypes are considered to be scalar, even if they have array-like semantics
     *  like ByteString and String.
     */

    valueRank?: UInt32;
    /**
     * This Attribute specifies the length of each dimension for an array value. T
     * The Attribute is intended to describe the capability of the Variable, not the current size.
     * The number of elements shall be equal to the value of the ValueRank Attribute. Shall be null
     * if ValueRank ? 0.
     * A value of 0 for an individual dimension indicates that the dimension has a variable length.
     * For example, if a Variable is defined by the following C array:
     * Int32 myArray[346];
     *     then this Variables DataType would point to an Int32, the Variable�s ValueRank has the
     *     value 1 and the ArrayDimensions is an array with one entry having the value 346.
     *     Note that the maximum length of an array transferred on the wire is 2147483647 (max Int32)
     *     and a multi-dimensional array is encoded as a one dimensional array.
     */
    arrayDimensions?: UInt32[] | null;

    /**
     * The AccessLevel Attribute is used to indicate how the Value of a Variable can be accessed
     * (read/write) and if it contains current and/or historic data. The AccessLevel does not take
     * any user access rights into account, i.e. although the Variable is writable this may be
     * restricted to a certain user / user group.
     *
     * https://reference.opcfoundation.org/v104/Core/docs/Part3/8.57/
     */
    accessLevel?: UInt32 | AccessLevelString;

    /**
     * The UserAccessLevel Attribute is used to indicate how the Value of a Variable can be accessed
     * (read/write) and if it contains current or historic data taking user access rights into account.
     * https://reference.opcfoundation.org/v104/Core/docs/Part3/8.57/
     */
    userAccessLevel?: UInt32 | AccessLevelString;

    /**
     * The minimumSamplingInterval Attribute indicates how 'current' the Value of the Variable will
     * be kept.
     *  It specifies (in milliseconds) how fast the Server can reasonably sample the value
     * for changes (see Part 4 for a detailed description of sampling interval).
     * A minimumSamplingInterval of 0 indicates that the Server is to monitor the item continuously.
     * A minimumSamplingInterval of -1 means indeterminate.
     */
    minimumSamplingInterval?: number;

    /**
     * The Historizing Attribute indicates whether the Server is actively collecting data for the
     * history of the Variable.
     *  This differs from the AccessLevel Attribute which identifies if the
     * Variable has any historical data. A value of TRUE indicates that the Server is actively
     * collecting data. A value of FALSE indicates the Server is not actively collecting data.
     * Default value is FALSE.
     */
    historizing?: boolean;

    dataValue?: DataValueOptions;
}

export interface AddVariableOptionsWithoutValue extends AddBaseNodeOptions, VariableStuff {}
export interface AddVariableOptions extends AddVariableOptionsWithoutValue {
    // default value is "BaseVariableType";
    typeDefinition?: string | NodeId | UAVariableType;
    value?: BindVariableOptions;
    postInstantiateFunc?: (node: UAVariable) => void;
}

export interface CreateDataTypeOptions extends AddBaseNodeOptions {
    isAbstract: boolean;
    subtypeOf?: string | NodeId | UADataType;
    partialDefinition?: StructureFieldOptions[] | EnumFieldOptions[];
}

// -
/**
 *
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
export interface AddYArrayItemOptions extends AddVariableOptions {
    title: string;
    instrumentRange?: RangeOptions;
    engineeringUnitsRange?: RangeOptions;
    engineeringUnits?: EUInformationOptions;
    axisScaleType: AxisScaleEnumeration | string;
    xAxisDefinition?: AxisInformationOptions;
}

export interface RequiredModel {
    modelUri: string;
    version: string;
    publicationDate: Date;
}

export declare interface INamespace extends INamespaceIterable {
    version: string;
    publicationDate: Date;
    namespaceUri: string;
    addressSpace: IAddressSpace;
    index: number;

    $emulateVersion103?: boolean;

    getRequiredModels(): RequiredModel[] | undefined;

    constructNodeId(options: ConstructNodeIdOptions): NodeId;

    // -------------------------------------------------------------------------

    findObjectType(objectType: string): UAObjectType | null;

    findVariableType(variableType: string): UAVariableType | null;

    findDataType(dataType: string): UADataType | null;

    findReferenceType(referenceType: string): UAReferenceType | null;

    findReferenceTypeFromInverseName(referenceType: string): UAReferenceType | null;

    findNode(nodeId: NodeIdLike): BaseNode | null;
    findNode2(nodeId: NodeId): BaseNode | null;

    // -------------------------------------------------------------------------

    addAlias(aliasName: string, nodeId: NodeId): void;

    addObjectType(options: AddObjectTypeOptions): UAObjectType;

    addVariableType(options: AddVariableTypeOptions): UAVariableType;

    addReferenceType(options: AddReferenceTypeOptions): UAReferenceType;

    addEnumerationType(options: AddEnumerationTypeOptions): UADataType;

    createDataType(options: CreateDataTypeOptions): UADataType;

    addVariable(options: AddVariableOptions): UAVariable;

    addObject(options: AddObjectOptions): UAObject;

    addView(options: AddViewOptions): UAView;

    addFolder(parentFolder: NodeIdLike | UAObject, options: AddBaseNodeOptions | string): UAObject;

    createNode(options: CreateNodeOptions): BaseNode;

    /** @private */
    internalCreateNode(options: CreateNodeOptions): BaseNode;

    // -------------------------------------------------------------------------

    deleteNode(node: NodeId | BaseNode): void;

    /**
     * add a new event type to the address space
     * @example
     *
     *      const evtType = namespace.addEventType({
     *          browseName: "MyAuditEventType",
     *          subtypeOf:  "AuditEventType"
     *      });
     *      const myConditionType = namespace.addEventType({
     *          browseName: "MyConditionType",
     *          subtypeOf:  "ConditionType",
     *          isAbstract: false
     *      });
     *
     */
    addEventType(options: {
        browseName: QualifiedNameLike;
        /**
         * @default BaseEventType
         */
        subtypeOf?: string | UAEventType;
        isAbstract?: boolean;
    }): UAEventType;

    /**
     *
     */

    addMethod(parent: UAObject | UAObjectType, options: AddMethodOptions): UAMethod;

    toNodeset2XML(options?: NodesetExportOptions): string;
    /**
     * @internal
     */
    getStandardsNodeIds(): {
        referenceTypeIds: { [key: string]: string };
        objectTypeIds: { [key: string]: string };
    };

    // roles& Permission & access Restrictions
    setDefaultRolePermissions(rolePermissions: RolePermissionTypeOptions[] | null): void;
    getDefaultRolePermissions(): RolePermissionType[] | null;
    setDefaultAccessRestrictions(accessRestrictions: AccessRestrictionsFlag): void;
    getDefaultAccessRestrictions(): AccessRestrictionsFlag;
    /**
     * calls `listener` each time setDefaultRolePermissions() or setDefaultAccessRestrictions()
     * changes the defaults of this namespace: a copy of the defaults kept elsewhere (the compact
     * address space) follows them. Returns the function that removes the listener.
     */
    onDefaultPermissionsChanged?(listener: () => void): () => void;
}

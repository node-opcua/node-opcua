/**
 * @module node-opcua-address-space
 *
 * NamespaceImpl methods moved out of the class as `this:`-typed functions, so the class file
 * keeps only what is genuinely about the node itself. Delegates in the class call these.
 */

import type {
    AddBaseNodeOptions,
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
    CreateDataTypeOptions,
    CreateNodeOptions,
    EnumerationItem,
    ModellingRuleType,
    UADataType,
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
import { coerceInt64 } from "node-opcua-basic-types";
import { AxisScaleEnumeration } from "node-opcua-data-access";
import { coerceLocalizedText, NodeClass, type QualifiedNameLike } from "node-opcua-data-model";
import type { ExtensionObject } from "node-opcua-extension-object";
import { NodeId, type NodeIdLike, sameNodeId } from "node-opcua-nodeid";
import type { UAAnalogItem, UADataItem, UAInitialState, UAState } from "node-opcua-nodeset-ua";
import { StatusCodes } from "node-opcua-status-code";
import {
    Argument,
    type ArgumentOptions,
    AxisInformation,
    EnumDefinition,
    EnumField,
    EnumValueType,
    EUInformation,
    Range
} from "node-opcua-types";
import { isNullOrUndefined } from "node-opcua-utils";
import { DataType, Variant, VariantArrayType, type VariantOptions, verifyRankAndDimensions } from "node-opcua-variant";
import type {
    AddMultiStateDiscreteOptions,
    AddMultiStateValueDiscreteOptions,
    AddTwoStateDiscreteOptions,
    AddTwoStateVariableOptions
} from "../api/address_space_ts.js";
import type { UATwoStateDiscreteEx, UAYArrayItemEx } from "../api/index.js";
import type { UAMultiStateDiscreteEx } from "../api/interfaces/data_access/ua_multistate_discrete_ex.js";
import type { UAMultiStateValueDiscreteEx } from "../api/interfaces/data_access/ua_multistate_value_discrete_ex.js";
import type { UAStateMachineEx } from "../api/interfaces/state_machine/ua_state_machine_type.js";
import type { UATransitionEx } from "../api/interfaces/state_machine/ua_transition_ex.js";
import type { AddAnalogDataItemOptions, AddDataItemOptions } from "../api/namespace_data_access.js";
import type { UATwoStateVariableEx } from "../api/ua_two_state_variable_ex.js";
import { BaseNodeImpl } from "./base_node_impl.js";
import { installDataItemOptionalProperties } from "./data_access/install_dataItem_optional_properties.js";
import { _addMultiStateDiscrete } from "./data_access/ua_multistate_discrete_impl.js";
import { _addMultiStateValueDiscrete } from "./data_access/ua_multistate_value_discrete_impl.js";
import { _addTwoStateDiscrete } from "./data_access/ua_two_state_discrete_impl.js";
import { _handle_hierarchy_parent } from "./handle_hierarchy_parent.js";
import {
    type AddFolderOptions,
    type AddVariableOptions2,
    errorLog,
    isNonEmptyQualifiedName,
    type NamespaceImpl,
    toNodeId,
    warningLog
} from "./namespace_impl.js";
import { UANamespace_process_modelling_rule } from "./namespace_private.js";
import type { UAStateMachineImpl, UATransitionImpl } from "./state_machine/finite_state_machine.js";
import { _addTwoStateVariable } from "./state_machine/ua_two_state_variable.js";
import { UADataTypeImpl } from "./ua_data_type_impl.js";
import { UAObjectImpl } from "./ua_object_impl.js";
import type { UAVariableImpl } from "./ua_variable_impl.js";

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
export function addObjectType(this: NamespaceImpl, options: AddObjectTypeOptions): UAObjectType {
    assert(!Object.hasOwn(options, "dataType"), "an objectType should not have a dataType");
    assert(!Object.hasOwn(options, "valueRank"), "an objectType should not have a valueRank");
    assert(!Object.hasOwn(options, "arrayDimensions"), "an objectType should not have a arrayDimensions");
    return _addObjectOrVariableType.call(this, options, "BaseObjectType", NodeClass.ObjectType) as UAObjectType;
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
export function addVariableType(this: NamespaceImpl, options: AddVariableTypeOptions): UAVariableType {
    assert(!Object.hasOwn(options, "arrayDimension"), "Do you mean ArrayDimensions ?");

    // dataType
    options.dataType = options.dataType || "Int32";
    options.dataType = this.addressSpace._coerce_DataType(options.dataType);

    // valueRank/ arrayDimensions
    verifyRankAndDimensions(options);

    // arrayDimensions
    const variableType = _addObjectOrVariableType.call(this, options, "BaseVariableType", NodeClass.VariableType) as UAVariableType;

    variableType.dataType = options.dataType;
    variableType.valueRank = options.valueRank || 0;
    variableType.arrayDimensions = options.arrayDimensions || [];

    return variableType as UAVariableType;
}

/**
 * add a variable as a component of the parent node
 */
export function addVariable(this: NamespaceImpl, options: AddVariableOptions): UAVariable {
    if (Object.hasOwn(options, "propertyOf") && options.propertyOf) {
        assert(!options.typeDefinition || options.typeDefinition === "PropertyType");
        options.typeDefinition = options.typeDefinition || "PropertyType";
    } else {
        assert(!options.typeDefinition || options.typeDefinition !== "PropertyType");
    }
    return _addVariable.call(this, options as AddVariableOptions2);
}

export function addView(this: NamespaceImpl, options: AddViewOptions): UAView {
    assert(Object.hasOwn(options, "browseName"));
    assert(Object.hasOwn(options, "organizedBy"));
    const browseName = options.browseName;
    assert(typeof browseName === "string");

    const addressSpace = this.addressSpace;
    const baseDataVariableTypeId = addressSpace.findVariableType("BaseDataVariableType")?.nodeId;

    // ------------------------------------------ TypeDefinition
    const _typeDefinition = options.typeDefinition || baseDataVariableTypeId;
    options.references = options.references || [];

    options.references.push({
        isForward: true,
        nodeId: toNodeId(_typeDefinition) || NodeId.nullNodeId,
        referenceType: "HasTypeDefinition"
    });

    const createOptions = options as CreateNodeOptions;
    assert(!createOptions.nodeClass);
    createOptions.nodeClass = NodeClass.View;

    const view = this.createNode(createOptions) as UAView;
    assert(view.nodeId instanceof NodeId);
    assert(view.nodeClass === NodeClass.View);
    return view;
}

export function addObject(this: NamespaceImpl, options1: AddObjectOptions): UAObject {
    const options: CreateNodeOptions = options1 as CreateNodeOptions;

    assert(!options.nodeClass || options.nodeClass === NodeClass.Object);
    options.nodeClass = NodeClass.Object;

    const typeDefinition = options.typeDefinition || "BaseObjectType";
    options.references = options.references || [];
    options.references.push({ referenceType: "HasTypeDefinition", isForward: true, nodeId: typeDefinition });
    options.eventNotifier = +(options.eventNotifier || 0);
    const obj = this.createNode(options) as UAObject;
    assert(obj instanceof UAObjectImpl);
    assert(obj.nodeClass === NodeClass.Object);
    return obj;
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
export function addFolder(this: NamespaceImpl, parentFolder: UAObject, options: AddFolderOptions | string): UAObject {
    if (typeof options === "string") {
        options = { browseName: options };
    }

    const addressSpace = this.addressSpace;

    assert(!(options as CreateNodeOptions).typeDefinition, "addFolder does not expect typeDefinition to be defined ");
    const typeDefinition = addressSpace._coerceTypeDefinition("FolderType");
    parentFolder = addressSpace._coerceFolder(parentFolder) as UAObject;
    (options as CreateNodeOptions).nodeClass = NodeClass.Object;
    (options as CreateNodeOptions).references = [
        { referenceType: "HasTypeDefinition", isForward: true, nodeId: typeDefinition },
        { referenceType: "Organizes", isForward: false, nodeId: parentFolder.nodeId }
    ];
    const node = this.createNode(options as CreateNodeOptions) as UAObject;
    return node;
}

/**

     * @param options
     * @param options.isAbstract
     * @param options.browseName
     * @param options.inverseName
     */
export function addReferenceType(this: NamespaceImpl, options: AddReferenceTypeOptions): UAReferenceType {
    const addressSpace = this.addressSpace;

    const options1 = options as CreateNodeOptions;
    options1.nodeClass = NodeClass.ReferenceType;
    options1.references = options.references || [];
    options1.nodeId = options.nodeId;

    if (options.subtypeOf) {
        const subtypeOfNodeId = addressSpace._coerceType(options.subtypeOf, "References", NodeClass.ReferenceType);

        assert(subtypeOfNodeId);

        options1.references.push({
            isForward: false,
            nodeId: subtypeOfNodeId,
            referenceType: "HasSubtype"
        });
    }
    const node = this.internalCreateNode(options1) as UAReferenceType;

    node.propagate_back_references();

    return node;
}

/**
 */
// returns the published type, not UAMultiStateDiscreteImpl: two generic signatures are
// compared with their parameters erased to constraints, so declaring the narrower one
// here makes this method fail to satisfy the very interface it implements
export function addMultiStateDiscrete<T, DT extends DataType>(
    this: NamespaceImpl,
    options: AddMultiStateDiscreteOptions
): UAMultiStateDiscreteEx<T, DT> {
    return _addMultiStateDiscrete<T, DT>(this, options);
}

/**

     */
export function createDataType(this: NamespaceImpl, options: CreateDataTypeOptions): UADataType {
    assert(Object.hasOwn(options, "isAbstract"), "must provide isAbstract");
    assert(!Object.hasOwn(options, "nodeClass"));
    assert(Object.hasOwn(options, "browseName"), "must provide a browseName");

    const options1 = options as unknown as { nodeClass: NodeClass; references: AddReferenceOpts[]; subtypeOf: UADataType };
    options1.nodeClass = NodeClass.DataType;
    options1.references = options.references || [];

    if (options1.references.length === 0) {
        if (!options1.subtypeOf) {
            throw new Error("must provide a subtypeOf");
        }
    }
    if (options1.subtypeOf) {
        if (!(options1.subtypeOf instanceof UADataTypeImpl)) {
            options1.subtypeOf = this.addressSpace.findDataType(options1.subtypeOf) as UADataType;
        }
        if (!options1.subtypeOf) {
            throw new Error("cannot find subtypeOf ");
        }
        options1.references.push({
            isForward: false,
            nodeId: options1.subtypeOf.nodeId,
            referenceType: "HasSubtype"
        });
    }
    const node = this.internalCreateNode(options) as UADataType;

    node.propagate_back_references();

    return node;
}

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
export function addEventType(this: NamespaceImpl, options: AddObjectTypeOptions): UAObjectType {
    options.subtypeOf = options.subtypeOf || "BaseEventType";
    // are eventType always abstract ?? No => Condition can be instantiated!
    // but, by default is abstract is true
    options.isAbstract = Object.hasOwn(options, "isAbstract") ? !!options.isAbstract : true;
    return this.addObjectType(options);
}

/**
 *
 */
export function addDataItem<T, DT extends DataType>(this: NamespaceImpl, options: AddDataItemOptions): UADataItem<T, DT> {
    const addressSpace = this.addressSpace;
    const dataType = options.dataType || "Number";

    const dataItemType = addressSpace.findVariableType("DataItemType");
    if (!dataItemType) {
        throw new Error("Cannot find DataItemType");
    }
    const variable = this.addVariable({
        ...options,
        dataType,
        typeDefinition: dataItemType.nodeId
    });

    installDataItemOptionalProperties(variable, options);

    variable.install_extra_properties();
    return variable as UADataItem<T, DT>;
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
export function addAnalogDataItem<T, DT extends DataType>(
    this: NamespaceImpl,
    options: AddAnalogDataItemOptions
): UAAnalogItem<T, DT> {
    assert(Object.hasOwn(options, "engineeringUnitsRange"), "expecting engineeringUnitsRange");

    const variable = createAnalogVariable(this, options);

    installDataItemOptionalProperties(variable, options);

    // mandatory (EURange in the specs)
    // OPC Unified Architecture, Part 8  6  Release 1.02
    // EURange  defines the value range likely to be obtained in normal operation. It is intended for such
    // use as automatically scaling a bar graph display
    // Sensor or instrument failure or deactivation can result in a return ed item value which is actually
    // outside  of  this range. Client software must be prepared to deal with this   possibility. Similarly a client
    // may attempt to write a value that is outside  of  this range back to the server. The exact behavior
    // (accept, reject, clamp, etc.) in this case is server - dependent. However ,   in general servers  shall  be
    // prepared to handle this.
    //     Example:    EURange ::= {-200.0,1400.0}
    ensureRangeProperty(this, variable, "EURange", new Range(options.engineeringUnitsRange), {
        modellingRule: options.modellingRule
    });

    // the SemanticsChanged wiring of EURange/InstrumentRange/EngineeringUnits is generic and
    // lives in impl/data_access/semantics_changed.ts: it covers DataItems built any other way too.

    if (Object.hasOwn(options, "instrumentRange")) {
        ensureRangeProperty(this, variable, "InstrumentRange", new Range(options.instrumentRange), {
            accessLevel: "CurrentRead | CurrentWrite",
            modellingRule: options.modellingRule ? "Mandatory" : undefined
        });
    }
    (variable as unknown as { acceptValueOutOfRange?: boolean }).acceptValueOutOfRange = options.acceptValueOutOfRange;

    if (Object.hasOwn(options, "engineeringUnits")) {
        // EngineeringUnits  specifies the units for the   DataItem's value (e.g., degree, hertz, seconds).   The
        // EUInformation   type is specified in   5.6.3.
        const engineeringUnits = new EUInformation(options.engineeringUnits);
        assert(engineeringUnits instanceof EUInformation, "expecting engineering units");
        ensureExtensionObjectProperty(this, variable, "EngineeringUnits", "EUInformation", engineeringUnits, {
            accessLevel: "CurrentRead",
            modellingRule: options.modellingRule ? "Mandatory" : undefined
        });
    }

    variable.install_extra_properties();

    return variable as unknown as UAAnalogItem<T, DT>;
}

/** creates the variable, instantiating the requested typeDefinition when it is a strict AnalogItemType subtype */
function createAnalogVariable(namespace: NamespaceImpl, options: AddAnalogDataItemOptions): UAVariableImpl {
    const addressSpace = namespace.addressSpace;
    const dataType = options.dataType || "Number";

    const analogItemType = addressSpace.findVariableType("AnalogItemType");

    if (!analogItemType) {
        throw new Error("expecting AnalogItemType to be defined , check nodeset xml file");
    }

    // options.typeDefinition may designate a subtype of AnalogItemType (e.g. a companion
    // specification's own AnalogItemType-derived VariableType). In that case we must honor it
    // so that the subtype's identity - and its own mandatory members - are preserved, instead of
    // silently downgrading the variable to a plain AnalogItemType.
    let requestedTypeDefinition = analogItemType;
    if (options.typeDefinition) {
        const t =
            options.typeDefinition instanceof BaseNodeImpl
                ? (options.typeDefinition as unknown as UAVariableType)
                : addressSpace.findVariableType(options.typeDefinition as NodeIdLike);
        if (!t) {
            throw new Error(`cannot find requested typeDefinition ${options.typeDefinition.toString()}`);
        }
        if (!t.isSubtypeOf(analogItemType)) {
            throw new Error(`typeDefinition ${t.browseName.toString()} shall be a subtype of AnalogItemType`);
        }
        requestedTypeDefinition = t;
    }
    const isStrictSubtype = !sameNodeId(requestedTypeDefinition.nodeId, analogItemType.nodeId);

    if (isStrictSubtype) {
        // instantiate the requested subtype so that its own mandatory members
        // (in addition to the AnalogItemType ones) get materialized.
        const optionals: string[] = [];
        if (Object.hasOwn(options, "instrumentRange")) {
            optionals.push("InstrumentRange");
        }
        if (Object.hasOwn(options, "engineeringUnits")) {
            optionals.push("EngineeringUnits");
        }
        return requestedTypeDefinition.instantiate({
            browseName: options.browseName,
            componentOf: options.componentOf,
            dataType: addressSpace._coerce_DataType(dataType as NodeIdLike),
            modellingRule: options.modellingRule,
            nodeId: options.nodeId,
            notifierOf: options.notifierOf,
            eventSourceOf: options.eventSourceOf,
            organizedBy: options.organizedBy,
            optionals
        }) as unknown as UAVariableImpl;
    }
    const clone_options = { ...options, dataType, typeDefinition: analogItemType.nodeId } as AddVariableOptions;
    return namespace.addVariable(clone_options) as unknown as UAVariableImpl;
}

/**
 * creates a Range property of the variable, or reuses the one a strict-subtype instantiation already
 * materialized, and (re)sets its value. when `variable` was instantiated from a strict AnalogItemType
 * subtype, EURange/InstrumentRange/EngineeringUnits may already exist as cloned mandatory/optional
 * members of that subtype - reuse them instead of creating duplicate property nodes.
 */
function ensureRangeProperty(
    namespace: NamespaceImpl,
    variable: UAVariableImpl,
    propertyName: "EURange" | "InstrumentRange",
    range: Range,
    options: { accessLevel?: string; modellingRule?: ModellingRuleType }
): UAVariableImpl {
    const existing = variable.getPropertyByName(propertyName) as UAVariableImpl | null;
    const prop =
        existing ||
        (namespace.addVariable({
            accessLevel: options.accessLevel,
            browseName: { name: propertyName, namespaceIndex: 0 },
            dataType: "Range",
            minimumSamplingInterval: 0,
            modellingRule: options.modellingRule,
            propertyOf: variable,
            typeDefinition: "PropertyType",
            value: new Variant({
                dataType: DataType.ExtensionObject,
                value: range
            })
        }) as unknown as UAVariableImpl);
    if (existing) {
        prop.setValueFromSource(new Variant({ dataType: DataType.ExtensionObject, value: range }), StatusCodes.Good);
    }
    assert(prop.readValue().value.value instanceof Range);
    return prop;
}

/** creates an extension-object property of the variable, or reuses and resets an existing one */
function ensureExtensionObjectProperty(
    namespace: NamespaceImpl,
    variable: UAVariableImpl,
    propertyName: string,
    dataTypeName: string,
    extensionObject: ExtensionObject,
    options: { accessLevel?: string; modellingRule?: ModellingRuleType }
): UAVariableImpl {
    const existing = variable.getPropertyByName(propertyName) as UAVariableImpl | null;
    const prop =
        existing ||
        (namespace.addVariable({
            accessLevel: options.accessLevel,
            browseName: { name: propertyName, namespaceIndex: 0 },
            dataType: dataTypeName,
            minimumSamplingInterval: 0,
            modellingRule: options.modellingRule,
            propertyOf: variable,
            typeDefinition: "PropertyType",
            value: new Variant({
                dataType: DataType.ExtensionObject,
                value: extensionObject
            })
        }) as unknown as UAVariableImpl);
    if (existing) {
        prop.setValueFromSource(new Variant({ dataType: DataType.ExtensionObject, value: extensionObject }), StatusCodes.Good);
    }
    return prop;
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
export function addMultiStateValueDiscrete<T, DT extends DataType>(
    this: NamespaceImpl,
    options: AddMultiStateValueDiscreteOptions
): UAMultiStateValueDiscreteEx<T, DT> {
    return _addMultiStateValueDiscrete<T, DT>(this, options);
}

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
export function addYArrayItem<DT extends DataType.Double | DataType.Float>(
    this: NamespaceImpl,
    options: AddYArrayItemOptions
): UAYArrayItemEx<DT> {
    assert(Object.hasOwn(options, "engineeringUnitsRange"), "expecting engineeringUnitsRange");
    assert(Object.hasOwn(options, "axisScaleType"), "expecting axisScaleType");
    assert(options.xAxisDefinition !== null && typeof options.xAxisDefinition === "object", "expecting a xAxisDefinition");

    const addressSpace = this.addressSpace;

    const YArrayItemType = addressSpace.findVariableType("YArrayItemType");
    if (!YArrayItemType) {
        throw new Error("expecting YArrayItemType to be defined , check nodeset xml file");
    }

    const dataType = toNodeId(options.dataType as unknown as NodeId) || toNodeId((options.value as Variant)?.dataType);
    const optionals = [];
    if (Object.hasOwn(options, "instrumentRange")) {
        optionals.push("InstrumentRange");
    }
    const variable = YArrayItemType.instantiate({
        browseName: options.browseName,
        componentOf: options.componentOf,
        dataType,
        optionals
    }) as UAYArrayItemEx<DataType.Float | DataType.Double>;

    function coerceAxisScale(value: unknown) {
        const ret = AxisScaleEnumeration[value as keyof typeof AxisScaleEnumeration];
        assert(!isNullOrUndefined(ret));
        return ret;
    }

    variable.setValueFromSource(options.value as Variant, StatusCodes.Good);

    variable.euRange.setValueFromSource(
        new Variant({
            dataType: DataType.ExtensionObject,
            value: new Range(options.engineeringUnitsRange)
        })
    );

    if (Object.hasOwn(options, "instrumentRange") && variable.instrumentRange) {
        variable.instrumentRange.setValueFromSource(
            new Variant({
                dataType: DataType.ExtensionObject,
                value: new Range(options.instrumentRange)
            })
        );
    }

    variable.title.setValueFromSource(
        new Variant({
            dataType: DataType.LocalizedText,
            value: coerceLocalizedText(options.title || "")
        })
    );

    // Linear/Log/Ln
    variable.axisScaleType.setValueFromSource(
        new Variant({
            dataType: DataType.Int32,
            value: coerceAxisScale(options.axisScaleType)
        })
    );

    variable.xAxisDefinition.setValueFromSource(
        new Variant({
            dataType: DataType.ExtensionObject,
            value: new AxisInformation(options.xAxisDefinition)
        })
    );

    return variable as unknown as UAYArrayItemEx<DT>;
}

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
export function addMethod(this: NamespaceImpl, parentObject: UAObject, options: AddMethodOptions): UAMethod {
    const addressSpace = this.addressSpace;

    assert(
        parentObject !== null && typeof parentObject === "object" && parentObject instanceof BaseNodeImpl,
        "expecting a valid parent object"
    );
    assert(Object.hasOwn(options, "browseName"));
    options.componentOf = parentObject;

    const method = _addMethod.call(this, options);

    const propertyTypeId = addressSpace._coerce_VariableTypeIds("PropertyType");

    const nodeId_ArgumentDataType = "Argument"; // makeNodeId(DataTypeIds.Argument);

    if (options.inputArguments) {
        const _inputArgs = new Variant({
            arrayType: VariantArrayType.Array,
            dataType: DataType.ExtensionObject,
            value: options.inputArguments.map((opt: ArgumentOptions) => new Argument(opt))
        });

        const inputArguments = this.addVariable({
            accessLevel: "CurrentRead",
            arrayDimensions: [_inputArgs.value.length],
            browseName: { name: "InputArguments", namespaceIndex: 0 },
            dataType: nodeId_ArgumentDataType,
            description:
                "the definition of the input argument of method " +
                parentObject.browseName.toString() +
                "." +
                method.browseName.toString(),
            minimumSamplingInterval: -1,
            modellingRule: "Mandatory",
            propertyOf: method,
            typeDefinition: "PropertyType",
            value: _inputArgs,
            valueRank: 1
        });
        inputArguments.setValueFromSource(_inputArgs);
        assert(inputArguments.typeDefinition.toString() === propertyTypeId.toString());
        assert(Array.isArray(inputArguments.arrayDimensions));
    }

    if (options.outputArguments) {
        const _outputArgs = new Variant({
            arrayType: VariantArrayType.Array,
            dataType: DataType.ExtensionObject,
            value: options.outputArguments.map((opts) => new Argument(opts))
        });

        const outputArguments = this.addVariable({
            accessLevel: "CurrentRead",
            arrayDimensions: [_outputArgs.value.length],
            browseName: { name: "OutputArguments", namespaceIndex: 0 },
            dataType: nodeId_ArgumentDataType,
            description:
                "the definition of the output arguments of method " +
                parentObject.browseName.toString() +
                "." +
                method.browseName.toString(),
            minimumSamplingInterval: -1,
            modellingRule: "Mandatory",
            propertyOf: method,
            typeDefinition: "PropertyType",
            value: _outputArgs,
            valueRank: 1
        });
        outputArguments.setValueFromSource(_outputArgs);

        assert(outputArguments.typeDefinition.toString() === propertyTypeId.toString());
        assert(Array.isArray(outputArguments.arrayDimensions));
    }

    // verifying post-conditions
    parentObject.install_extra_properties();

    return method;
}

/**
     *

     * @param options
     * @param options.browseName  {String}
     * @param options.enumeration {Array}
     * @param options.enumeration[].displayName {String|LocalizedText}
     * @param options.enumeration[].value       {Number}
     * @param options.enumeration[].description {String|LocalizedText|null}
     */
export function addEnumerationType(this: NamespaceImpl, options: AddEnumerationTypeOptions): UADataType {
    // Release 1.03 OPC Unified Architecture, Part 3 - page 34
    // Enumeration DataTypes are DataTypes that represent discrete sets of named values.
    // Enumerations are always encoded as Int32 on the wire as defined in Part 6. Enumeration
    // DataTypes inherit directly or indirectly from the DataType Enumeration defined in 8.14.
    // Enumerations have no encodings exposed in the IAddressSpace. To expose the human readable
    // representation of an enumerated value the DataType Node may have the EnumString
    // Property that contains an array of LocalizedText. The Integer representation of the enumeration
    // value points to a position within that array. EnumValues Property can be used instead of the
    // EnumStrings to support integer representation of enumerations that are not zero-based or have
    // gaps. It contains an array of a Structured DataType containing the integer representation as
    // well as the human-readable representation. An example of an enumeration DataType containing
    // a sparse list of Integers is NodeClass which is defined in 8.30.

    // OPC Unified Architecture, Part 3  Release 1.03 page 35
    // Table 11 – DataType NodeClass
    // EnumStrings O LocalizedText[] The EnumStrings Property only applies for Enumeration DataTypes.
    //                               It shall not be applied for other DataTypes. If the EnumValues
    //                               Property is provided, the EnumStrings Property shall not be provided.
    //                               Each entry of the array of LocalizedText in this Property represents
    //                               the human-readable representation of an enumerated value. The
    //                               Integer representation of the enumeration value points to a position
    //                               of the array.
    // EnumValues O EnumValueType[]  The EnumValues Property only applies for Enumeration DataTypes.
    //                               It shall not be applied for other DataTypes. If the EnumStrings
    //                               Property is provided, the EnumValues Property shall not be provided.
    //                               Using the EnumValues Property it is possible to represent.
    //                               Enumerations with integers that are not zero-based or have gaps
    //                               (e.g. 1, 2, 4, 8, 16).
    //                               Each entry of the array of EnumValueType in this Property
    //                               represents one enumeration value with its integer notation, human readable
    //                                representation and help information.
    // The Property EnumStrings contains human-readable representations of enumeration values and is
    // only applied to Enumeration DataTypes. Instead of the EnumStrings Property an Enumeration
    // DataType can also use the EnumValues Property to represent Enumerations with integer values that are not
    // zero-based or containing gaps. There are no additional Properties defined for DataTypes in this standard.
    // Additional parts of this series of standards may define additional Properties for DataTypes.

    // 8.40 EnumValueType
    // This Structured DataType is used to represent a human-readable representation of an
    // Enumeration. Its elements are described inTable 27. When this type is used in an array representing
    // human-readable representations of an enumeration, each Value shall be unique in that array.
    // Table 27 – EnumValueType Definition
    // Name               Type            Description
    // EnumValueType structure
    // Value              Int64           The Integer representation of an Enumeration.
    // DisplayName        LocalizedText   A human-readable representation of the Value of the Enumeration.
    // Description        LocalizedText   A localized description of the enumeration value. This field can
    //                                    contain an empty string if no description is available.
    // Note that the EnumValueType has been defined with a Int64 Value to meet a variety of usages.
    // When it is used to define the string representation of an Enumeration DataType, the value range
    // is limited to Int32, because the Enumeration DataType is a subtype of Int32. Part 8 specifies
    // other usages where the actual value might be between 8 and 64 Bit.

    assert(typeof options.browseName === "string");
    assert(Array.isArray(options.enumeration));

    const enumType = createEnumerationDataTypeNode(this, options);

    if (typeof options.enumeration[0] === "string") {
        installEnumStringsProperty(this, enumType, options.enumeration as string[]);
    } else {
        installEnumValuesProperty(this, enumType, options.enumeration as EnumerationItem[]);
    }
    return enumType;
}

/** creates the DataType node itself, a subtype of Enumeration */
function createEnumerationDataTypeNode(namespace: NamespaceImpl, options: AddEnumerationTypeOptions): UADataType {
    const addressSpace = namespace.addressSpace;
    const enumerationType = addressSpace.findDataType("Enumeration") as UADataType;
    assert(enumerationType.nodeId instanceof NodeId);
    assert(enumerationType instanceof UADataTypeImpl);
    const references = [{ referenceType: "HasSubtype", isForward: false, nodeId: enumerationType.nodeId }];
    const opts = {
        browseName: options.browseName,
        definition: undefined,
        description: coerceLocalizedText(options.description) || null,
        displayName: options.displayName || null,
        isAbstract: false,
        nodeClass: NodeClass.DataType,
        references
    };

    const enumType = namespace.internalCreateNode(opts) as UADataType; //  as UAEnumeration;

    enumType.propagate_back_references();
    return enumType;
}

/** installs the EnumStrings property (array of LocalizedText) and the $fullDefinition of a string-based enumeration */
function installEnumStringsProperty(namespace: NamespaceImpl, enumType: UADataType, enumeration: string[]): void {
    // enumeration is a array of string
    const definition = enumeration.map((str: string, _index: number) => coerceLocalizedText(str));

    const value = new Variant({
        arrayType: VariantArrayType.Array,
        dataType: DataType.LocalizedText,
        value: definition
    });

    const enumStrings = namespace.addVariable({
        browseName: { name: "EnumStrings", namespaceIndex: 0 },
        dataType: "LocalizedText",
        description: "",
        modellingRule: "Mandatory",
        propertyOf: enumType,
        value,
        valueRank: 1
    });
    assert(enumStrings.browseName.toString() === "EnumStrings");

    // set $definition
    // EnumDefinition
    //   This Structured DataType is used to provide the metadata for a custom Enumeration or
    //   OptionSet DataType. It is derived from the DataType DataTypeDefinition.
    // Enum Field:
    //   This Structured DataType is used to provide the metadata for a field of a custom Enumeration
    //   or OptionSet DataType. It is derived from the DataType EnumValueType. If used for an
    //   OptionSet, the corresponding Value in the base type contains the number of the bit associated
    //   with the field. The EnumField is formally defined in Table 37.
    (enumType as unknown as { $fullDefinition?: EnumDefinition }).$fullDefinition = new EnumDefinition({
        fields: enumeration.map(
            (x: string, index: number) =>
                new EnumField({
                    name: x,

                    description: coerceLocalizedText(x),
                    value: coerceInt64(index)
                })
        )
    });
}

/** installs the EnumValues property (array of EnumValueType) and the $fullDefinition of a value-based enumeration */
function installEnumValuesProperty(namespace: NamespaceImpl, enumType: UADataType, enumeration: EnumerationItem[]): void {
    // construct the definition object
    const definition = enumeration.map((enumItem: EnumerationItem) => {
        return new EnumValueType({
            description: coerceLocalizedText(enumItem.description),
            displayName: coerceLocalizedText(enumItem.displayName),
            value: coerceInt64(enumItem.value)
        });
    });

    const value = new Variant({
        arrayType: VariantArrayType.Array,
        dataType: DataType.ExtensionObject,
        value: definition
    });

    const enumValues = namespace.addVariable({
        browseName: { name: "EnumValues", namespaceIndex: 0 },
        dataType: "EnumValueType",
        description: undefined,
        modellingRule: "Mandatory",
        propertyOf: enumType,
        value,
        valueRank: 1
    });
    assert(enumValues.browseName.toString() === "EnumValues");

    (enumType as unknown as { $fullDefinition?: EnumDefinition }).$fullDefinition = new EnumDefinition({
        fields: enumeration.map(
            (x: EnumerationItem, _index: number) =>
                new EnumField({
                    name: x.displayName.toString(),

                    description: x.description || "",
                    value: coerceInt64(x.value)
                })
        )
    });
}

/**
 */
export function addState(
    this: NamespaceImpl,
    component: UAStateMachineEx,
    stateName: QualifiedNameLike,
    stateNumber: number,
    isInitialState: boolean
): UAState | UAInitialState {
    const addressSpace = this.addressSpace;

    isInitialState = !!isInitialState;

    const _component = component as UAStateMachineImpl;

    assert(_component.nodeClass === NodeClass.Object || _component.nodeClass === NodeClass.ObjectType);

    const initialStateType = addressSpace.findObjectType("InitialStateType");
    const stateType = addressSpace.findObjectType("StateType");

    if (!initialStateType) {
        throw new Error("Cannot find InitialStateType");
    }
    if (!stateType) {
        throw new Error("Cannot find StateType");
    }

    let state: UAState | UAInitialState;
    if (isInitialState) {
        state = initialStateType.instantiate({
            browseName: stateName,
            componentOf: _component
        }) as UAInitialState;
    } else {
        state = stateType.instantiate({
            browseName: stateName,
            componentOf: _component
        }) as UAState;
    }
    // ensure state number is unique
    state.stateNumber.setValueFromSource({
        dataType: DataType.UInt32,
        value: stateNumber
    });
    return state;
}

/**
 */
export function addTransition(
    this: NamespaceImpl,
    component: UAStateMachineEx,
    fromState: string,
    toState: string,
    transitionNumber: number,
    browseName?: QualifiedNameLike
): UATransitionEx {
    const addressSpace = this.addressSpace;

    const _component = component as UAStateMachineImpl;

    assert(_component.nodeClass === NodeClass.Object || _component.nodeClass === NodeClass.ObjectType);
    assert(typeof fromState === "string");
    assert(typeof toState === "string");
    assert(Number.isFinite(transitionNumber));

    const fromStateNode = _component.getComponentByName(fromState);

    /* c8 ignore start */
    if (!fromStateNode) {
        throw new Error(`Cannot find state with name ${fromState}`);
    }
    /* c8 ignore stop */
    assert(fromStateNode.browseName.name?.toString() === fromState);

    const toStateNode = _component.getComponentByName(toState);

    /* c8 ignore start */
    if (!toStateNode) {
        throw new Error(`Cannot find state with name ${toState}`);
    }
    /* c8 ignore stop */
    assert(toStateNode.browseName.name?.toString() === toState);

    const transitionType = addressSpace.findObjectType("TransitionType");
    if (!transitionType) {
        throw new Error("Cannot find TransitionType");
    }

    browseName = browseName || `${fromState}To${toState}`; //  "Transition";

    const transition = transitionType.instantiate({
        browseName,
        componentOf: _component
    }) as UATransitionImpl;

    transition.addReference({
        isForward: true,
        nodeId: toStateNode.nodeId,
        referenceType: "ToState"
    });
    transition.addReference({
        isForward: true,
        nodeId: fromStateNode.nodeId,
        referenceType: "FromState"
    });

    transition.transitionNumber.setValueFromSource({
        dataType: DataType.UInt32,
        value: transitionNumber
    });

    return transition;
}

/**

     *
     * @return {UATwoStateVariable}
     */
export function addTwoStateVariable(this: NamespaceImpl, options: AddTwoStateVariableOptions): UATwoStateVariableEx {
    return _addTwoStateVariable(this, options);
}

/**

     *
     * Add a TwoStateDiscrete Variable
     * @return {UATwoStateDiscrete}
     */
export function addTwoStateDiscrete(this: NamespaceImpl, options: AddTwoStateDiscreteOptions): UATwoStateDiscreteEx {
    return _addTwoStateDiscrete(this, options);
}

export function _addObjectOrVariableType<_T>(
    this: NamespaceImpl,
    options1: AddBaseNodeOptions,
    topMostBaseType: string,
    nodeClass: NodeClass.ObjectType | NodeClass.VariableType
) {
    const addressSpace = this.addressSpace;

    assert(typeof topMostBaseType === "string");
    assert(nodeClass === NodeClass.ObjectType || nodeClass === NodeClass.VariableType);

    const options = options1 as CreateNodeOptions;
    assert(!options.nodeClass);
    assert(options.browseName);
    assert(typeof options.browseName === "string");
    if (Object.hasOwn(options, "references")) {
        throw new Error("options.references should not be provided, use options.subtypeOf instead");
    }
    const references: UAReference[] = [];

    function processSubtypeOfOptions(this: NamespaceImpl, options2: CreateNodeOptions, references1: AddReferenceOpts[]) {
        // check common misspelling mistake
        assert(!(options2 as unknown as Record<string, unknown>).subTypeOf, "misspell error : it should be 'subtypeOf' instead");
        if (Object.hasOwn(options2, "hasTypeDefinition")) {
            throw new Error("hasTypeDefinition option is invalid. Do you mean typeDefinition instead ?");
        }
        assert(!options2.typeDefinition, " do you mean subtypeOf ?");

        // subtypeOf is optional: _coerceType defaults to topMostBaseType when it's falsy.
        const subtypeOfNodeId = addressSpace._coerceType(
            options2.subtypeOf as unknown as string | NodeId | BaseNode,
            topMostBaseType,
            nodeClass
        );

        assert(subtypeOfNodeId);
        references1.push({
            isForward: false,
            nodeId: subtypeOfNodeId,
            referenceType: "HasSubtype"
        });
    }

    processSubtypeOfOptions.call(this, options, references);

    const objectType = this.internalCreateNode({
        browseName: options.browseName,
        displayName: options.displayName,
        description: options.description,
        eventNotifier: +(options.eventNotifier || 0),
        isAbstract: !!options.isAbstract,
        nodeClass,
        nodeId: options.nodeId,
        references
    });

    objectType.propagate_back_references();

    objectType.install_extra_properties();

    if (options.postInstantiateFunc) {
        (<BaseNodeImpl>objectType).installPostInstallFunc(options.postInstantiateFunc);
    }
    return objectType;
}

/**
 * the ValueRank that the first value of a variable has, when the application names no rank and no dimensions:
 * 1 for an array, the number of dimensions for a matrix, and -1 (Scalar) in all other cases.
 */
function valueRankOfFirstValue(options: AddVariableOptions2): number {
    const value = options.value as (VariantOptions & Record<string, unknown>) | undefined;
    // a value that a function gives has no shape that is known now
    if (!value || typeof value !== "object" || value.dataType === undefined || value.dataType === null) {
        return -1;
    }
    let variant: Variant;
    try {
        variant = value instanceof Variant ? value : new Variant(value);
    } catch (_err) {
        return -1; // the creation of the variable reports the invalid value
    }
    if (variant.arrayType === VariantArrayType.Matrix) {
        return variant.dimensions?.length || -1;
    }
    return variant.arrayType === VariantArrayType.Array ? 1 : -1;
}

/**
 * @private
 */
export function _addVariable(this: NamespaceImpl, options: AddVariableOptions2): UAVariable {
    const addressSpace = this.addressSpace;

    const baseDataVariableType = addressSpace.findVariableType("BaseDataVariableType");
    if (!baseDataVariableType) {
        throw new Error("cannot find BaseDataVariableType");
    }
    const baseDataVariableTypeId = baseDataVariableType.nodeId;

    assert(Object.hasOwn(options, "browseName"), "options.browseName must be provided");
    assert(Object.hasOwn(options, "dataType"), "options.dataType must be provided");

    options.historizing = !!options.historizing;

    /* c8 ignore start */
    if (Object.hasOwn(options, "hasTypeDefinition")) {
        throw new Error("hasTypeDefinition option is invalid. Do you mean typeDefinition instead ?");
    }
    /* c8 ignore stop */
    // ------------------------------------------ TypeDefinition
    let typeDefinition = options.typeDefinition || baseDataVariableTypeId;
    if (typeDefinition instanceof BaseNodeImpl) {
        /* c8 ignore start */
        if (typeDefinition.nodeClass !== NodeClass.VariableType) {
            const message = `invalid typeDefinition expecting a VariableType got ${NodeClass[typeDefinition.nodeClass]}`;
            errorLog(message);
            throw new Error(message);
        }
        /* c8 ignore stop */
    }
    typeDefinition = addressSpace._coerce_VariableTypeIds(typeDefinition);
    assert(typeDefinition instanceof NodeId);

    // ------------------------------------------ DataType
    options.dataType = addressSpace._coerce_DataType(options.dataType || DataType.Null);

    options.valueRank = isNullOrUndefined(options.valueRank)
        ? options.arrayDimensions
            ? options.arrayDimensions.length
            : valueRankOfFirstValue(options)
        : options.valueRank;
    assert(typeof options.valueRank === "number" && Number.isFinite(options.valueRank));

    options.arrayDimensions = options.arrayDimensions || null;
    assert(options.arrayDimensions === null || Array.isArray(options.arrayDimensions));

    // -----------------------------------------------------
    const hasGetter = (options: AddVariableOptions2) => {
        return typeof options.value?.get === "function" || typeof options.value?.timestamped_get === "function";
    };

    /* c8 ignore start */
    if (options.minimumSamplingInterval === undefined && hasGetter(options)) {
        // a getter has been specified and no options.minimumSamplingInterval has been specified
        warningLog(
            "[NODE-OPCUA-W30",
            "namespace#addVariable a getter has been specified and minimumSamplingInterval is missing.\nMinimumSamplingInterval has been adjusted to 1000 ms\nvariable = " +
                options?.browseName?.toString()
        );
        options.minimumSamplingInterval = 1000;
    }
    /* c8 ignore stop */

    options.minimumSamplingInterval = options.minimumSamplingInterval !== undefined ? +options.minimumSamplingInterval : 0;

    /* c8 ignore start */
    if (options.minimumSamplingInterval === 0 && hasGetter(options)) {
        warningLog(
            "[NODE-OPCUA-W31",
            "namespace#addVariable a getter has been specified and minimumSamplingInterval is 0.\nThis may conduct to an unpredictable behavior.\nPlease specify a non zero minimum sampling interval"
        );
    }
    /* c8 ignore stop */

    let references = options.references || ([] as AddReferenceOpts[]);

    references = ([] as AddReferenceOpts[]).concat(references, [
        {
            isForward: true,
            nodeId: typeDefinition,
            referenceType: "HasTypeDefinition"
        }
    ]);

    assert(!options.nodeClass || options.nodeClass === NodeClass.Variable);
    options.nodeClass = NodeClass.Variable;

    options.references = references;

    const variable = this.createNode(options as CreateNodeOptions) as UAVariable;
    return variable;
}

/**
 * @private
 */
export function _addMethod(this: NamespaceImpl, options: AddMethodOptions & { eventNotifier?: number }): UAMethod {
    const addressSpace = this.addressSpace;

    assert(isNonEmptyQualifiedName(options.browseName));

    const references: UAReference[] = [];
    assert(isNonEmptyQualifiedName(options.browseName));

    _handle_hierarchy_parent(addressSpace, references, options);

    UANamespace_process_modelling_rule(references, options.modellingRule);

    const method = this.internalCreateNode({
        browseName: options.browseName,
        description: options.description || "",
        displayName: options.displayName,
        eventNotifier: +(options.eventNotifier || 0),
        isAbstract: false,
        nodeClass: NodeClass.Method,
        nodeId: options.nodeId,
        references,
        rolePermissions: options.rolePermissions
    }) as UAMethod;
    assert(method.nodeId !== null);
    method.propagate_back_references();
    assert(!method.typeDefinition);

    return method;
}

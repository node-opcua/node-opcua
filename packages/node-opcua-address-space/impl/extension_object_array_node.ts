/**
 * @module node-opcua-address-space.Private
 */

import type {
    BindVariableOptionsVariation1,
    INamespace,
    UADynamicVariableArray,
    UAObject,
    UAVariable
} from "node-opcua-address-space-base";
import { assert } from "node-opcua-assert";
import { BrowseDirection, NodeClass, type QualifiedName, type QualifiedNameLike } from "node-opcua-data-model";
import { checkDebugFlag, make_debugLog, make_errorLog, make_warningLog } from "node-opcua-debug";
import { ExtensionObject } from "node-opcua-extension-object";
import type { NodeId } from "node-opcua-nodeid";
import { DataType, Variant, VariantArrayType } from "node-opcua-variant";
import { UAVariableImpl } from "./ua_variable_impl.js";

const _doDebug = checkDebugFlag("extension_object_array_node");
const _debugLog = make_debugLog("extension_object_array_node");
const errorLog = make_errorLog("extension_object_array_node");
const warningLog = make_warningLog("extension_object_array_node");

/*
 * define a complex Variable containing a array of extension objects
 * each element of the array is also accessible as a component variable.
 *
 */

function getExtObjArrayNodeValue<T extends ExtensionObject>(this: UADynamicVariableArray<T>) {
    return new Variant({
        arrayType: VariantArrayType.Array,
        dataType: DataType.ExtensionObject,
        value: this.$$extensionObjectArray
    });
}

function removeElementByIndex<T extends ExtensionObject>(uaArrayVariableNode: UADynamicVariableArray<T>, elementIndex: number) {
    const _array = uaArrayVariableNode.$$extensionObjectArray;

    assert(typeof elementIndex === "number");

    const addressSpace = uaArrayVariableNode.addressSpace;
    const extObj = _array[elementIndex];
    const browseName = uaArrayVariableNode.$$getElementBrowseName(extObj, elementIndex);

    // remove element from global array (inefficient)
    uaArrayVariableNode.$$extensionObjectArray.splice(elementIndex, 1);
    if (uaArrayVariableNode.$$extensionObjectArray !== uaArrayVariableNode.$dataValue.value.value) {
        //    throw new Error("internal error");
    }
    uaArrayVariableNode.touchValue();

    // remove matching component
    const node = uaArrayVariableNode.getComponentByName(browseName);
    if (!node) {
        throw new Error(" cannot find component ");
    }

    const hasComponent = uaArrayVariableNode.addressSpace.findReferenceType("HasComponent");
    /* c8 ignore start */
    if (!hasComponent) {
        throw new Error("cannot find HasComponent reference type: please check your nodeset file");
    }
    /* c8 ignore stop */

    // remove the hasComponent reference toward node
    uaArrayVariableNode.removeReference({
        isForward: true,
        nodeId: node.nodeId,
        referenceType: hasComponent.nodeId
    });

    // now check if node has still some parent
    const parents = node.findReferencesEx("HasChild", BrowseDirection.Inverse);
    if (parents.length === 0) {
        addressSpace.deleteNode(node.nodeId);
    }
}

export interface CreateExtObjArrayNodeOptions {
    browseName: QualifiedNameLike;
    complexVariableType: string | NodeId;
    variableType: string | NodeId;
    indexPropertyName: string;
    minimumSamplingInterval?: number;
}

/**
 *
 * create a node Variable that contains a array of ExtensionObject of a given type
 */
export function createExtObjArrayNode<T extends ExtensionObject>(
    parentFolder: UAObject,
    options: CreateExtObjArrayNodeOptions
): UADynamicVariableArray<T> {
    assert(typeof options.variableType === "string");
    assert(typeof options.indexPropertyName === "string");

    const addressSpace = parentFolder.addressSpace;
    const namespace = parentFolder.namespace;

    const complexVariableType = addressSpace.findVariableType(options.complexVariableType);
    /* c8 ignore start */
    if (!complexVariableType) {
        throw new Error("cannot find complex variable type");
    }
    /* c8 ignore stop */
    assert(!complexVariableType.nodeId.isEmpty());

    const variableType = addressSpace.findVariableType(options.variableType);
    if (!variableType) {
        throw new Error("cannot find variable Type");
    }
    assert(!variableType.nodeId.isEmpty());

    const structure = addressSpace.findDataType("Structure");
    /* c8 ignore start */
    if (!structure) {
        throw new Error("Structure Type not found: please check your nodeset file");
    }
    /* c8 ignore stop */

    const dataType = addressSpace.findDataType(variableType.dataType);

    /* c8 ignore start */
    if (!dataType) {
        errorLog(variableType.toString());
        throw new Error("cannot find Data Type");
    }
    /* c8 ignore stop */

    assert(dataType.isSubtypeOf(structure), "expecting a structure (= ExtensionObject) here ");

    const inner_options = {
        componentOf: parentFolder,

        browseName: options.browseName,
        dataType: dataType.nodeId,
        typeDefinition: complexVariableType.nodeId,
        value: { dataType: DataType.ExtensionObject, value: [], arrayType: VariantArrayType.Array },
        valueRank: 1
    };

    const uaArrayVariableNode = namespace.addVariable(inner_options) as UADynamicVariableArray<T>;

    if (options.minimumSamplingInterval !== undefined) {
        uaArrayVariableNode.minimumSamplingInterval = options.minimumSamplingInterval;
    }

    bindExtObjArrayNode(uaArrayVariableNode, options.variableType, options.indexPropertyName);

    return uaArrayVariableNode;
}

function _getElementBrowseName<T extends ExtensionObject>(
    this: UADynamicVariableArray<T>,
    extObj: ExtensionObject,
    _index: number | number[]
) {
    const indexPropertyName1 = this.$$indexPropertyName;

    if (!Object.hasOwn(extObj, indexPropertyName1)) {
        warningLog(" extension object does not have ", indexPropertyName1, extObj);
    }
    // assert(extObj.constructor === addressSpace.constructExtensionObject(dataType));
    assert(Object.hasOwn(extObj, indexPropertyName1));
    const browseName = (extObj as unknown as Record<string, { toString(): string }>)[indexPropertyName1].toString();
    return browseName;
}

export function bindExtObjArrayNode<T extends ExtensionObject>(
    uaArrayVariableNode: UADynamicVariableArray<T>,
    variableTypeNodeId: string | NodeId,
    indexPropertyName: string
): UAVariable {
    assert(uaArrayVariableNode.valueRank === 1, "expecting a one dimension array");

    const addressSpace = uaArrayVariableNode.addressSpace;

    const variableType = addressSpace.findVariableType(variableTypeNodeId);
    /* c8 ignore start */
    if (!variableType || variableType.nodeId.isEmpty()) {
        throw new Error(`Cannot find VariableType ${variableTypeNodeId.toString()}`);
    }
    /* c8 ignore stop */

    const structure = addressSpace.findDataType("Structure");
    /* c8 ignore start */
    if (!structure) {
        throw new Error("Structure Type not found: please check your nodeset file");
    }
    /* c8 ignore stop */

    let dataType = addressSpace.findDataType(variableType.dataType);
    /* c8 ignore start */
    if (!dataType) {
        throw new Error(`Cannot find DataType ${variableType.dataType.toString()}`);
    }
    /* c8 ignore stop */

    assert(dataType.isSubtypeOf(structure), "expecting a structure (= ExtensionObject) here ");

    assert(!uaArrayVariableNode.$$variableType, "uaArrayVariableNode has already been bound !");

    uaArrayVariableNode.$$variableType = variableType;

    // verify that an object with same doesn't already exist
    dataType = addressSpace.findDataType(variableType.dataType);
    /* c8 ignore start */
    if (!dataType) {
        throw new Error(`Cannot find DataType ${variableType.dataType.toString()}`);
    }
    /* c8 ignore stop */
    assert(dataType.isSubtypeOf(structure), "expecting a structure (= ExtensionObject) here ");
    assert(!uaArrayVariableNode.$$extensionObjectArray, "UAVariable ExtensionObject array already bounded");
    uaArrayVariableNode.$$dataType = dataType;
    uaArrayVariableNode.$$extensionObjectArray = [];
    uaArrayVariableNode.$$indexPropertyName = indexPropertyName;
    // _getElementBrowseName actually returns a plain string (used opaquely via .toString() by every
    // caller), while the base interface declares QualifiedName — cast to preserve exact prior runtime behavior.
    uaArrayVariableNode.$$getElementBrowseName = _getElementBrowseName as unknown as (obj: T, index: number) => QualifiedName;
    uaArrayVariableNode.$dataValue.value.value = uaArrayVariableNode.$$extensionObjectArray;
    uaArrayVariableNode.$dataValue.value.arrayType = VariantArrayType.Array;

    const bindOptions: BindVariableOptionsVariation1 = {
        // getExtObjArrayNodeValue is generic over `this: UADynamicVariableArray<T>`, narrower than GetFunc's `this: UAVariable`
        get: getExtObjArrayNodeValue as unknown as BindVariableOptionsVariation1["get"],
        set: undefined // readonly
    };
    // bind the readonly
    uaArrayVariableNode.bindVariable(bindOptions, true);
    return uaArrayVariableNode;
}

/**

 * add a new element in a ExtensionObject Array variable
 * @param options {Object}   data used to construct the underlying ExtensionObject
 * @param uaArrayVariableNode {UAVariable}
 * @return {UAVariable}
 *
 */
/**
 * Takes the published UAVariable rather than UAVariableImpl.
 *
 * This function is exported from the package entry while UAVariableImpl is not, so naming the
 * implementation class here made the first overload uncallable from outside - and from the
 * package's own tests, which hold public types. The `instanceof UAVariableImpl` below still
 * narrows it at run time; that check is what decides the branch, not the declared type.
 */
export function addElement<T extends ExtensionObject>(
    options: UAVariable | ExtensionObject | Record<string, unknown>,
    uaArrayVariableNode: UADynamicVariableArray<T>,
    /** where the element's Variable is created when one is made for it; the address space's own namespace by default */
    namespace?: INamespace
): UAVariable {
    assert(uaArrayVariableNode, " must provide an UAVariable containing the array");
    // verify that arr has been created correctly
    assert(
        !!uaArrayVariableNode.$$variableType && !!uaArrayVariableNode.$$dataType,
        "did you create the array Node with createExtObjArrayNode ?"
    );
    assert(uaArrayVariableNode.$$dataType.nodeClass === NodeClass.DataType);

    const addressSpace = uaArrayVariableNode.addressSpace;
    const Constructor = addressSpace.getExtensionObjectConstructor(uaArrayVariableNode.$$dataType);
    assert(Constructor instanceof Function);

    let extensionObject: T;
    let elVar = null;
    let browseName: QualifiedName;

    if (options instanceof UAVariableImpl) {
        elVar = options;
        extensionObject = elVar.$extensionObject; // get shared extension object

        assert(
            extensionObject instanceof Constructor,
            "the provided variable must expose a Extension Object of the expected type "
        );
        // add a reference
        uaArrayVariableNode.addReference({
            isForward: true,
            nodeId: elVar.nodeId,
            referenceType: "HasComponent"
        });
        // xx elVar.bindExtensionObject();
    } else {
        if (options instanceof ExtensionObject) {
            // extension object has already been created
            extensionObject = options as T;
        } else {
            // `instanceof UAVariableImpl` above narrows the class out of the union but not the
            // UAVariable interface, since a UAVariable need not be that class. Whatever is left
            // here is the plain options record that constructExtensionObject takes.
            const optionsRecord = options as Record<string, unknown>;
            extensionObject = addressSpace.constructExtensionObject(uaArrayVariableNode.$$dataType, optionsRecord) as T;
        }
        const index = uaArrayVariableNode.$$extensionObjectArray?.length || 0;
        browseName = uaArrayVariableNode.$$getElementBrowseName(extensionObject, index);
        elVar = uaArrayVariableNode.$$variableType.instantiate({
            browseName,
            componentOf: uaArrayVariableNode.nodeId,
            value: { dataType: DataType.ExtensionObject, value: extensionObject },
            ...(namespace ? { namespace } : {})
        }) as UAVariableImpl;
        elVar.bindExtensionObject(extensionObject, { force: true });
    }

    if (uaArrayVariableNode.$$extensionObjectArray !== uaArrayVariableNode.$dataValue.value.value) {
        //    throw new Error("internal error");
    }
    // also add the value inside
    uaArrayVariableNode.$$extensionObjectArray.push(elVar.$extensionObject);
    uaArrayVariableNode.touchValue();

    return elVar;
}

/**
 *
 */
export function removeElement<T extends ExtensionObject>(
    uaArrayVariableNode: UADynamicVariableArray<T>,
    element: number | UAVariable | ((a: T) => boolean)
): void {
    assert(element, "removeElement: element must exist");
    const _array = uaArrayVariableNode.$$extensionObjectArray;

    /* c8 ignore start */
    if (_array.length === 0) {
        throw new Error(" cannot remove an element from an empty array ");
    }
    /* c8 ignore stop */
    let elementIndex = -1;
    if (typeof element === "number") {
        // find element by index
        elementIndex = element;
        assert(elementIndex >= 0 && elementIndex < _array.length);
    } else if (typeof element === "function") {
        // find element by functor
        elementIndex = _array.findIndex(element);
    } else if (element?.nodeClass) {
        // find element by name
        const browseNameToFind = element.browseName.name?.toString();
        elementIndex = _array.findIndex((obj: T, _i: number) => {
            const browseName = uaArrayVariableNode.$$getElementBrowseName(obj, elementIndex).toString();
            return browseName === browseNameToFind;
        });
    } else {
        throw new Error("Unsupported anymore!!! please use a functor instead");
    }

    /* c8 ignore start */
    if (elementIndex < 0) {
        throw new Error(`removeElement: cannot find element matching ${element.toString()}`);
    }
    /* c8 ignore stop */
    removeElementByIndex(uaArrayVariableNode, elementIndex);
}

import type {
    BaseNode,
    ModellingRuleType,
    UADataType,
    UAMethod,
    UAObject,
    UAObjectType,
    UAReference,
    UAReferenceType,
    UAVariable,
    UAVariableType
} from "node-opcua-address-space";
import { NodeClass } from "node-opcua-data-model";
import { make_warningLog } from "node-opcua-debug";
import { makeBrowsePath } from "node-opcua-service-translate-browse-path";

import { displayNodeElement } from "./displayNodeElement.js";

const warningLog = make_warningLog("promoteToMandatory");

type UAType = UAObjectType | UAVariableType | UAReferenceType | UADataType;

export type UAConcrete = UAVariable | UAObject | UAMethod;

// find the reference that links node1 to node2
function findReferenceToNode(node1: BaseNode, node2: BaseNode): UAReference {
    const references = node1.allReferences();
    const r = references.filter((reference: UAReference) => {
        return reference.nodeId.toString() === node2.nodeId.toString();
    });
    const ref = r ? r[0] : null;
    /* c8 ignore start */
    if (!ref) {
        // may be from subtype
        if (
            node1.nodeClass === NodeClass.ObjectType ||
            node1.nodeClass === NodeClass.ReferenceType ||
            node1.nodeClass === NodeClass.VariableType
        ) {
            const uaType = node1 as UAType;
            if (uaType.subtypeOfObj) {
                return findReferenceToNode(uaType.subtypeOfObj, node2);
            }
        }

        throw new Error(`Internal Error cannot find ref from node ${node1.nodeId.toString()} ${node2.nodeId.toString()}`);
    }
    /* c8 ignore stop */
    return ref;
}

export function getChildInTypeOrBaseType(
    node: UAObjectType | UAVariableType,
    propertyName: string,
    namespaceIndex: number
): { propInSuperType: UAConcrete; reference: UAReference } {
    const addressSpace = node.addressSpace;

    const subtypeOf = node.subtypeOfObj;
    /* c8 ignore start */
    if (!subtypeOf) {
        throw new Error("Expecting a super type");
    }
    /* c8 ignore stop */

    const browseResult = addressSpace.browsePath(makeBrowsePath(subtypeOf.nodeId, `.${namespaceIndex}:${propertyName}`));
    const propNodeId = !browseResult.targets?.[0] ? null : browseResult.targets[0].targetId;

    /* c8 ignore start */
    if (!propNodeId) {
        displayNodeElement(subtypeOf);
        throw new Error(`property ${propertyName} do not exists on ${subtypeOf.browseName.toString()} or any superType`);
    }
    /* c8 ignore stop */

    const propInSuperType = addressSpace.findNode(propNodeId) as UAVariable | UAMethod | UAObject;

    /* c8 ignore start */
    if (!propInSuperType) {
        throw new Error(`cannot find ${propNodeId.toString()}`);
    }
    /* c8 ignore stop */
    // replicate property
    const reference = findReferenceToNode(subtypeOf, propInSuperType);

    /* c8 ignore start */
    if (!reference) {
        throw new Error("cannot find reference");
    }
    /* c8 ignore stop */
    return { propInSuperType, reference };
}

export function promoteToMandatory(node: UAObjectType | UAVariableType, propertyName: string, namespaceIndex: number): UAConcrete {
    // get base node

    const { propInSuperType } = getChildInTypeOrBaseType(node, propertyName, namespaceIndex);

    // check mandatory
    /* c8 ignore start */
    if (propInSuperType.modellingRule === "Mandatory") {
        warningLog(`property ${propertyName} is already Mandatory in super type`);
    }
    /* c8 ignore stop */

    return promoteChild(node, propertyName, namespaceIndex, "Mandatory");
}

export function promoteChild(
    node: UAObjectType | UAVariableType,
    propertyName: string,
    namespaceIndex: number,
    modellingRule?: ModellingRuleType
): UAConcrete {
    const { propInSuperType, reference } = getChildInTypeOrBaseType(node, propertyName, namespaceIndex);

    if (!modellingRule) {
        modellingRule = propInSuperType.modellingRule || null;
    }

    const newRef: UAReference = {
        isForward: false,
        nodeId: node.nodeId,
        referenceType: reference.referenceType
    };

    const newProp = (propInSuperType as UAConcrete).clone({
        namespace: node.namespace,
        modellingRule,
        references: [{ ...newRef }],
        copyAlsoModellingRules: true,
        ignoreChildren: false
    });
    return newProp;
}

import type { IAddressSpace, UADataType } from "node-opcua-address-space-base";
import { checkDebugFlag, make_debugLog, make_errorLog } from "node-opcua-debug";
import type { ExtensionObject } from "node-opcua-extension-object";
import type { NodeId } from "node-opcua-nodeid";
import { NodeClass } from "node-opcua-types";
import { Xml2Json } from "node-opcua-xml2json";

import { MAX_NESTED_VALUES } from "./held_values.js";
import { type DefinitionMap2, makeXmlExtensionObjectReader, type TypeInfo } from "./make_xml_extension_object_parser.js";

const doDebug = checkDebugFlag("decode_xml_extension_object");
const debugLog = make_debugLog("decode_xml_extension_object");
const _errorLog = make_errorLog("decode_xml_extension_object");

function encodingNodeIdToDataTypeNode(addressSpace: IAddressSpace, encodingNodeId: NodeId): UADataType {
    const encodingNode = addressSpace.findNode(encodingNodeId);

    /* c8 ignore start */
    if (!encodingNode) {
        throw new Error(`findDataTypeNode:  Cannot find encoding NodeId${encodingNodeId.toString()}`);
    }
    /* c8 ignore stop */
    const refs = encodingNode.findReferences("HasEncoding", false);
    const dataTypes = refs.map((ref) => addressSpace.findNode(ref.nodeId)).filter((obj) => obj !== null);
    /* c8 ignore start */
    if (dataTypes.length !== 1) {
        throw new Error("Internal Error");
    }
    /* c8 ignore stop */
    const dataTypeNode = dataTypes[0] as UADataType;
    return dataTypeNode;
}

/** `depth` counts the levels around the structure this map decodes: structures, Variants and DataValues */
export function makeDefinitionMap(addressSpace: IAddressSpace, depth = 0): DefinitionMap2 {
    return {
        depth,
        decodeExtensionObject(encodingNodeId, bodyXML, translateNodeId, heldDepth) {
            return decodeXmlExtensionObject(addressSpace, encodingNodeId, bodyXML, translateNodeId, heldDepth);
        },
        findDefinition(dataTypeNodeId: NodeId): TypeInfo {
            const dataTypeNode = addressSpace.findDataType(dataTypeNodeId);
            if (!dataTypeNode) {
                throw new Error(`findDefinition: cannot find dataType ${dataTypeNodeId.toString()}`);
            }
            if (dataTypeNode.nodeClass !== NodeClass.DataType) {
                throw new Error("Expecting a DataType node here");
            }
            const name = dataTypeNode.browseName.name || "";
            if (dataTypeNode.isStructure()) {
                const definition = dataTypeNode.getStructureDefinition();
                return { name, definition };
            } else if (dataTypeNode.isEnumeration()) {
                const definition = dataTypeNode.getEnumDefinition();
                return { name, definition };
            } else {
                const dataType = dataTypeNode.getBasicDataType();
                return { name, definition: { dataType } };
            }
        }
    };
}
export function decodeXmlExtensionObject(
    addressSpace: IAddressSpace,
    encodingNodeId: NodeId,
    xmlBody: string,
    translateNodeId: (nodeId: string) => NodeId,
    depth = 0
): ExtensionObject | null {
    if (depth >= MAX_NESTED_VALUES) {
        throw new Error(`a structure nested more than ${MAX_NESTED_VALUES} levels deep is ignored`);
    }
    const definitionMap = makeDefinitionMap(addressSpace, depth);

    const dataType = encodingNodeIdToDataTypeNode(addressSpace, encodingNodeId);

    //  const { name, definition } = definitionMap.findDefinition(dataType.nodeId);
    // const hasOptionalFields = definition.fields!.some((field) => field.isOptional);

    const reader = makeXmlExtensionObjectReader(dataType.nodeId, definitionMap, new Map(), translateNodeId);
    const parser2 = new Xml2Json(reader);
    const pojo = parser2.parseString(xmlBody);

    const userDefinedExtensionObject = addressSpace.constructExtensionObject(dataType, pojo);

    /* c8 ignore start */
    if (doDebug) {
        debugLog("userDefinedExtensionObject", userDefinedExtensionObject.toString());
    }
    /* c8 ignore stop */
    //
    return userDefinedExtensionObject;
}

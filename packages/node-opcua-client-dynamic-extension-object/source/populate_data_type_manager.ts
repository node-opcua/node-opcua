import { DataTypeIds, ObjectIds, VariableIds, VariableTypeIds } from "node-opcua-constants";
import { AttributeIds, BrowseDirection, NodeClassMask, ResultMask } from "node-opcua-data-model";
import { checkDebugFlag, make_debugLog } from "node-opcua-debug";
import { DataTypeFactory } from "node-opcua-factory";
import { type NodeId, resolveNodeId } from "node-opcua-nodeid";
import { type IBasicSessionAsync2, readNamespaceArray } from "node-opcua-pseudo-session";
import { makeBrowsePath } from "node-opcua-service-translate-browse-path";
//
import type { ExtraDataTypeManager } from "./extra_data_type_manager.js";
import { browseOne } from "./private/browse_helpers.js";
import { dictionaryTypesHaveDataTypeDefinition } from "./private/dictionary_types_have_data_type_definition.js";
import { populateDataTypeManager103 } from "./private/populate_data_type_manager_103.js";
import { populateDataTypeManager104 } from "./private/populate_data_type_manager_104.js";

const doDebug = checkDebugFlag("populateDataTypeManager");
const debugLog = make_debugLog("populateDataTypeManager");

const ComplexTypes2017 = "http://opcfoundation.org/UA-Profile/Server/ComplexTypes2017";

async function isDeprecated(session: IBasicSessionAsync2, dictionary: NodeId): Promise<boolean> {
    const p = await session.translateBrowsePath(makeBrowsePath(dictionary, "/Deprecated"));
    if (!p.statusCode.isGood() || !p.targets || p.targets.length === 0) {
        return false;
    }
    const dataValue = await session.read({ nodeId: p.targets[0].targetId, attributeId: AttributeIds.Value });
    return dataValue.statusCode.isGood() && dataValue.value.value === true;
}

/**
 * Tells whether the DataTypeDefinition attributes (OPC UA 1.04) are enough to decode the
 * structures of this server, or whether the 1.03 dictionaries must be read too.
 *
 * The decision is made per dictionary, from what the server really exposes, and the strategy
 * then applies to the whole server. A single server can mix the four cases below, as CODESYS does:
 *   A. 1.03 dictionary and DataTypeDefinition       -> 1.04 is enough
 *   B. non-deprecated 1.03 dictionary only           -> 1.03 needed
 *   C. DataTypeDefinition only                       -> 1.04 is enough
 *   D. dictionary marked Deprecated, yet no DataTypeDefinition -> 1.03 needed
 * A dictionary whose types cannot be followed to a concrete DataType says nothing about
 * DataTypeDefinition: it counts only when it is marked Deprecated.
 * Neither the ComplexTypes2017 profile nor the Deprecated flag of a dictionary can be trusted
 * for this: CODESYS and ABB AC500 advertise the profile in case B, and CODESYS marks its DI
 * dictionary as deprecated in case D.
 */
export async function serverImplementsDataTypeDefinition(session: IBasicSessionAsync2): Promise<boolean> {
    const dataValueServerCapabilities = await session.read({
        nodeId: resolveNodeId(VariableIds.Server_ServerCapabilities_ServerProfileArray),
        attributeId: AttributeIds.Value
    });
    const serverCapabilities = (dataValueServerCapabilities.value?.value as string[]) ?? [];

    const browseResult1 = await browseOne(session, {
        browseDirection: BrowseDirection.Forward,
        includeSubtypes: true,
        nodeClassMask: NodeClassMask.Variable,
        nodeId: resolveNodeId(ObjectIds.OPCBinarySchema_TypeSystem),
        resultMask: ResultMask.TypeDefinition
    });
    const dictionaries = (browseResult1.references || []).filter((ref) => {
        const td = ref.typeDefinition;
        // the namespace 0 dictionary describes standard types that the client already knows
        return ref.nodeId.namespace !== 0 && td && td.namespace === 0 && td.value === VariableTypeIds.DataTypeDictionaryType;
    });

    if (dictionaries.length > 0) {
        for (const dictionary of dictionaries) {
            const hasDataTypeDefinition = await dictionaryTypesHaveDataTypeDefinition(session, dictionary.nodeId);
            if (hasDataTypeDefinition === undefined && !(await isDeprecated(session, dictionary.nodeId))) {
                // nothing tells that the types of this dictionary have a DataTypeDefinition
                doDebug &&
                    debugLog("dictionary", dictionary.nodeId.toString(), "is not deprecated: the 1.03 dictionaries are needed");
                return false;
            }
            if (hasDataTypeDefinition === false) {
                doDebug &&
                    debugLog(
                        "the DataTypes of dictionary",
                        dictionary.nodeId.toString(),
                        "have no DataTypeDefinition: the 1.03 dictionaries are needed"
                    );
                return false;
            }
        }
        doDebug && debugLog("the DataTypes described by 1.03 dictionaries also expose a DataTypeDefinition");
        return true;
    }

    if (serverCapabilities.indexOf(ComplexTypes2017) >= 0) {
        doDebug && debugLog("server implements ComplexTypes2017");
        return true;
    }

    // Try to find AT LEAST ONE custom DataType and check its DataTypeDefinition
    // We browse the Structure type (22) without recursion first
    const browseResult2 = await session.browse({
        browseDirection: BrowseDirection.Forward,
        includeSubtypes: true,
        nodeClassMask: NodeClassMask.DataType,
        nodeId: resolveNodeId(DataTypeIds.Structure),
        referenceTypeId: resolveNodeId("HasSubtype"),
        resultMask: 63
    });

    const references = browseResult2.references || [];
    const customDataType = references.find((r) => r.nodeId.namespace !== 0);
    if (customDataType) {
        const dv = await session.read({ nodeId: customDataType.nodeId, attributeId: AttributeIds.DataTypeDefinition });
        if (dv.statusCode.isGood()) {
            doDebug && debugLog("server implements 1.04 dictionary with custom DataType");
            return true;
        }
    } else {
        const standardDataType = references.find((r) => r.nodeId.namespace === 0);
        if (standardDataType) {
            const dv = await session.read({ nodeId: standardDataType.nodeId, attributeId: AttributeIds.DataTypeDefinition });
            if (dv.statusCode.isGood()) {
                doDebug && debugLog("server implements 1.04 dictionary with standard DataType");
                return true;
            }
        }
    }

    // If no custom type at first level, check Union too
    const browseResult3 = await session.browse({
        browseDirection: BrowseDirection.Forward,
        includeSubtypes: true,
        nodeClassMask: NodeClassMask.DataType,
        nodeId: resolveNodeId(DataTypeIds.Union),
        referenceTypeId: resolveNodeId("HasSubtype"),
        resultMask: 63
    });
    const customDataType2 = (browseResult3.references || []).find((r) => r.nodeId.namespace !== 0);
    if (customDataType2) {
        const dv = await session.read({ nodeId: customDataType2.nodeId, attributeId: AttributeIds.DataTypeDefinition });
        if (dv.statusCode.isGood()) {
            doDebug && debugLog("server implements 1.04 dictionary with custom Union");
            return true;
        }
    }

    doDebug && debugLog("server does not implement 1.04 dictionary or we cannot find any evidence of it");
    return false;
}

export enum DataTypeExtractStrategy {
    Auto = 0,
    Force103 = 1,
    Force104 = 2,
    Both = 3,
    Lazy = 4
}

export async function populateDataTypeManager(
    session: IBasicSessionAsync2,
    dataTypeManager: ExtraDataTypeManager,
    strategy: DataTypeExtractStrategy
): Promise<void> {
    dataTypeManager.setSession(session);

    if (strategy === DataTypeExtractStrategy.Lazy) {
        doDebug && debugLog("populateDataTypeManager: Lazy mode");
        const force104 = await serverImplementsDataTypeDefinition(session);
        if (force104) {
            doDebug && debugLog("populateDataTypeManager: Lazy mode - server implements 1.04 dictionary - we will be lazy");
            // we are in lazy mode for 1.0.5+
            // create teh dataTypeFactory for namespace 1
            const namespace = await readNamespaceArray(session);
            for (let i = 1; i < namespace.length; i++) {
                let dataTypeFactory = dataTypeManager.getDataTypeFactory(i);
                if (!dataTypeFactory) {
                    dataTypeFactory = new DataTypeFactory([]);
                    dataTypeManager.registerDataTypeFactory(i, dataTypeFactory);
                    //   throw new Error("cannot find dataType Manager for namespace of " + dataTypeNodeId.toString());
                }
            }
            return;
        }
        doDebug && debugLog("populateDataTypeManager: Lazy mode - server does not implement 1.04 dictionary - we will be eager");
        // for old 1.03 servers we must be eager as we don't have a way to lazy load 1.03 dictionaries yet
        await populateDataTypeManager103(session, dataTypeManager);
        await populateDataTypeManager104(session, dataTypeManager);
        return;
    }
    if (strategy === DataTypeExtractStrategy.Auto) {
        doDebug && debugLog("populateDataTypeManager: Auto mode");
        const force104 = await serverImplementsDataTypeDefinition(session);

        if (force104) {
            doDebug && debugLog("populateDataTypeManager: Auto mode - server implements 1.04 dictionary - we will be 104 eager");
            await populateDataTypeManager104(session, dataTypeManager);
            return;
        }
        doDebug &&
            debugLog(
                "populateDataTypeManager: Auto mode - server does not implement 1.04 dictionary - we will be 103 eager and 104 eager"
            );
        // old way for 1.03 and early 1.04 prototype
        await populateDataTypeManager103(session, dataTypeManager);
        await populateDataTypeManager104(session, dataTypeManager);
        return;
    }
    if (strategy === DataTypeExtractStrategy.Force103 || strategy === DataTypeExtractStrategy.Both) {
        doDebug && debugLog("populateDataTypeManager: Force103 mode - we will be 103 eager");
        await populateDataTypeManager103(session, dataTypeManager);
    }
    if (strategy === DataTypeExtractStrategy.Force104 || strategy === DataTypeExtractStrategy.Both) {
        doDebug && debugLog("populateDataTypeManager: Force104 mode - we will be 104 eager");
        await populateDataTypeManager104(session, dataTypeManager);
    }
}

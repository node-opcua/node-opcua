/**
 * @module node-opcua-client-dynamic-extension-object
 */
import chalk from "chalk";

import { assert } from "node-opcua-assert";
import { AttributeIds, makeNodeClassMask, makeResultMask, NodeClassMask, type QualifiedName } from "node-opcua-data-model";
import type { DataValue } from "node-opcua-data-value";
import { checkDebugFlag, make_debugLog, make_errorLog, make_warningLog } from "node-opcua-debug";
import { type ConstructorFuncWithSchema, DataTypeFactory, getStandardDataTypeFactory } from "node-opcua-factory";
import { ExpandedNodeId, NodeId, resolveNodeId, sameNodeId } from "node-opcua-nodeid";
import type { BrowseDescriptionLike, IBasicSessionAsync, IBasicSessionAsync2 } from "node-opcua-pseudo-session";
import {
    createDynamicObjectConstructor,
    type DataTypeAndEncodingId,
    type MapDataTypeAndEncodingIdProvider,
    parseBinaryXSD
} from "node-opcua-schemas";
import {
    type BrowseDescriptionOptions,
    BrowseDirection,
    type BrowseResult,
    type ReferenceDescription
} from "node-opcua-service-browse";
import { makeBrowsePath } from "node-opcua-service-translate-browse-path";
import { type ReadValueIdOptions, StructureDefinition } from "node-opcua-types";
import { setOwnProperty } from "node-opcua-utils";
import {
    type CacheForFieldResolution,
    convertDataTypeDefinitionToStructureTypeSchema
} from "../convert_data_type_definition_to_structuretype_schema.js";
import type { ExtraDataTypeManager } from "../extra_data_type_manager.js";
import { browseMany, browseOne } from "./browse_helpers.js";
import { dictionaryTypesHaveDataTypeDefinition } from "./dictionary_types_have_data_type_definition.js";

const doDebug = checkDebugFlag("populate_data_type_manager_103");
const debugLog = make_debugLog("populate_data_type_manager_103");
const errorLog = make_errorLog("populate_data_type_manager_103");
const warningLog = make_warningLog("populate_data_type_manager_103");

// DataType
//    | 1
//    | n
//    +- HasEncoding-> "Default Binary" (O)[DataTypeEncodingType]
//                           |
//                           +-- HasDescription -> "MyItemType" (V)[DataTypeDescriptionType]
//                                                    |
//                                                    +- ComponentOf -> Schema(V) []
//                                                                         |
//                                                                         +- ComponentOf -> OPC Binary(V)[DataTypeSystemType]
//
// Note that in 1.04 compliant server, DataType definition might be available
//           in a DataTypeDefinition attributes of the DataType object
//           However this is a brand new aspect of the specification and is not widely implemented
//           it is also optional
//           It will takes time for old opcua server to be refurbished and we may have to
//           keep the current method to access type definition from embedded xsd.
//

async function _readDeprecatedFlag(session: IBasicSessionAsync, dataTypeDictionary: NodeId): Promise<boolean> {
    const browsePath = makeBrowsePath(dataTypeDictionary, ".Deprecated");
    const a = await session.translateBrowsePath(browsePath);
    /* c8 ignore start */
    if (!a.targets || a.targets.length === 0) {
        // the server is probably version < 1.04.
        /* c8 ignore next */
        doDebug && debugLog(`Cannot find Deprecated property for dataTypeDictionary ${dataTypeDictionary.toString()}`);
        return false;
    }
    /* c8 ignore stop */
    const deprecatedFlagNodeId = a.targets[0].targetId;
    const dataValue = await session.read({ nodeId: deprecatedFlagNodeId, attributeId: AttributeIds.Value });
    return dataValue.value.value;
}

async function _readNamespaceUriProperty(session: IBasicSessionAsync, dataTypeDictionary: NodeId): Promise<string> {
    const a = await session.translateBrowsePath(makeBrowsePath(dataTypeDictionary, ".NamespaceUri"));
    /* c8 ignore start */
    if (!a.targets || a.targets.length === 0) {
        return "??dataTypeDictionary doesn't expose NamespaceUri property??";
    }
    /* c8 ignore stop */
    const namespaceUriProp = a.targets[0].targetId;
    const dataValue = await session.read({ nodeId: namespaceUriProp, attributeId: AttributeIds.Value });
    return dataValue.value.value || "<not set>";
}

export interface IDataTypeDescription {
    browseName: QualifiedName;
    nodeId: NodeId;
    encodings?: DataTypeAndEncodingId;
    symbolicName?: string;
    isAbstract?: boolean;
}

async function _getDataTypeDescriptions(
    session: IBasicSessionAsync2,
    dataTypeDictionaryNodeId: NodeId
): Promise<IDataTypeDescription[]> {
    const nodeToBrowse2: BrowseDescriptionLike = {
        browseDirection: BrowseDirection.Forward,
        includeSubtypes: false,
        nodeClassMask: makeNodeClassMask("Variable"),
        nodeId: dataTypeDictionaryNodeId,
        referenceTypeId: resolveNodeId("HasComponent"),
        // resultMask: makeResultMask("NodeId | ReferenceType | BrowseName | NodeClass | TypeDefinition")
        resultMask: makeResultMask("NodeId | BrowseName")
    };
    const result2 = await browseOne(session, nodeToBrowse2);
    result2.references = result2.references || [];
    return result2.references.map((r) => ({ nodeId: r.nodeId, browseName: r.browseName }));
}

/**
 * A DataType together with the DataTypeDescription it was reached through.
 *
 * These used to be two arrays paired by index, which only holds while nothing is
 * skipped - and descriptions are skipped, since an abstract type has no DescriptionOf
 * reference. After the first skip every index named a different type in each array, so
 * encodings were written onto the wrong description and the caller's lookup missed. That
 * surfaced as "cannot find dataTypeDescription for ns=..;i=..", caught and logged, with
 * the class silently left unregistered. Keeping the two together makes it unrepresentable.
 */
interface IDataTypeAndDescription {
    dataTypeNodeId: NodeId;
    dataTypeDescription: IDataTypeDescription;
}

async function _enrichWithDescriptionOf(
    session: IBasicSessionAsync2,
    dataTypeDescriptions: IDataTypeDescription[]
): Promise<IDataTypeAndDescription[]> {
    const nodesToBrowse3: BrowseDescriptionOptions[] = dataTypeDescriptions.map((dataTypeDescription) => ({
        browseDirection: BrowseDirection.Inverse,
        includeSubtypes: false,
        nodeClassMask: makeNodeClassMask("Object"),
        nodeId: dataTypeDescription.nodeId.toString(),
        referenceTypeId: resolveNodeId("HasDescription"),
        //            resultMask: makeResultMask("NodeId | ReferenceType | BrowseName | NodeClass | TypeDefinition")
        resultMask: makeResultMask("NodeId")
    }));

    /* c8 ignore start */
    if (nodesToBrowse3.length === 0) {
        return [];
    }
    /* c8 ignore stop */
    const results3 = await browseMany(session, nodesToBrowse3);

    const binaryEncodings = [];
    const nodesToBrowseDataType: BrowseDescriptionOptions[] = [];
    // parallel to nodesToBrowseDataType, so the pairing survives the skips below
    const browsedDescriptions: IDataTypeDescription[] = [];

    for (let i = 0; i < results3.length; i++) {
        const result3 = results3[i];
        const dataTypeDescription = dataTypeDescriptions[i];

        result3.references = result3.references || [];

        if (result3.references.length === 0) {
            // may be the dataType is abstract and as no need for DescriptionOF
            continue;
        }
        if (result3.references.length !== 1) {
            warningLog("_enrichWithDescriptionOf : expecting 1 reference for ", dataTypeDescription.browseName.toString());
            warningLog(result3.toString());
            continue;
        }
        for (const ref of result3.references) {
            const binaryEncodingNodeId = ref.nodeId;
            dataTypeDescription.encodings = dataTypeDescription.encodings || {
                binaryEncodingNodeId: NodeId.nullNodeId,
                dataTypeNodeId: NodeId.nullNodeId,
                jsonEncodingNodeId: NodeId.nullNodeId,
                xmlEncodingNodeId: NodeId.nullNodeId
            };
            dataTypeDescription.encodings.binaryEncodingNodeId = binaryEncodingNodeId;
            binaryEncodings.push(binaryEncodingNodeId);
            browsedDescriptions.push(dataTypeDescription);
            nodesToBrowseDataType.push({
                browseDirection: BrowseDirection.Inverse,
                includeSubtypes: false,
                nodeClassMask: NodeClassMask.DataType,
                nodeId: ref.nodeId,
                referenceTypeId: resolveNodeId("HasEncoding"),
                //            resultMask: makeResultMask("NodeId | ReferenceType | BrowseName | NodeClass | TypeDefinition")
                resultMask: makeResultMask("NodeId | BrowseName")
            });
        }
    }

    const pairs: IDataTypeAndDescription[] = [];

    if (nodesToBrowseDataType.length > 0) {
        const results4 = await browseMany(session, nodesToBrowseDataType);
        for (let i = 0; i < results4.length; i++) {
            const result4 = results4[i];
            result4.references = result4.references || [];

            /* c8 ignore start */
            if (result4.references.length !== 1) {
                errorLog("What's going on ?", result4.toString(), "result4.references.length = ", result4.references.length);
            }
            /* c8 ignore stop */
            // Nothing to pair with, and reading references[0] would throw.
            if (result4.references.length === 0) {
                continue;
            }

            const ref = result4.references[0];
            const dataTypeNodeId = ref.nodeId;
            const dataTypeDescription = browsedDescriptions[i];
            // biome-ignore lint/style/noNonNullAssertion: encodings is always populated for entries that reached nodesToBrowseDataType (see loop above)
            dataTypeDescription.encodings!.dataTypeNodeId = dataTypeNodeId;
            pairs.push({ dataTypeNodeId, dataTypeDescription });
        }
    }

    const otherEncodingBrowse = pairs.map(({ dataTypeNodeId }) => ({
        browseDirection: BrowseDirection.Forward,
        includeSubtypes: false,
        nodeClassMask: NodeClassMask.Object,
        nodeId: dataTypeNodeId,
        referenceTypeId: resolveNodeId("HasEncoding"),
        //            resultMask: makeResultMask("NodeId | ReferenceType | BrowseName | NodeClass | TypeDefinition")
        resultMask: makeResultMask("NodeId | BrowseName")
    }));

    const results5 = await browseMany(session, otherEncodingBrowse);
    for (let i = 0; i < results5.length; i++) {
        const result5 = results5[i];
        const { dataTypeDescription } = pairs[i];
        let encodingCounter = 0;
        // biome-ignore lint/style/noNonNullAssertion: encodings is always populated by the earlier enrichment pass for these dataTypeDescriptions
        const encodings = dataTypeDescription.encodings!;
        for (const ref of result5.references || []) {
            switch (ref.browseName.name) {
                case "Default XML":
                    encodings.xmlEncodingNodeId = ref.nodeId;
                    encodingCounter++;
                    break;
                case "Default Binary":
                    encodings.binaryEncodingNodeId = ref.nodeId;
                    encodingCounter++;
                    break;
                case "Default JSON":
                    encodings.jsonEncodingNodeId = ref.nodeId;
                    encodingCounter++;
                    break;
                default:
                    errorLog("Cannot handle unknown encoding", ref.browseName.name);
            }
        }
        if (encodingCounter === 0) {
            dataTypeDescription.isAbstract = true;
        }
    }
    return pairs;
}

interface IDataTypeDefInfo {
    className: string;
    dataTypeNodeId: NodeId;
    dataTypeDefinition: StructureDefinition;
    isAbstract: boolean;
    /** the description this type was reached through; carried so nothing has to find it again */
    dataTypeDescription: IDataTypeDescription;
}
type DataTypeDefinitions = IDataTypeDefInfo[];

function sortStructure(dataTypeDefinitions: DataTypeDefinitions) {
    const dataTypeDefinitionsSorted: IDataTypeDefInfo[] = [];
    const _visited: { [key: string]: IDataTypeDefInfo } = {};
    const _map: { [key: string]: IDataTypeDefInfo } = {};

    for (const d of dataTypeDefinitions) {
        _map[d.dataTypeNodeId.toString()] = d;
    }

    function _visit(d: IDataTypeDefInfo) {
        const hash = d.dataTypeNodeId.toString();
        if (_visited[hash]) {
            return;
        }
        _visited[hash] = d;
        const bbb = _map[d.dataTypeDefinition.baseDataType.toString()];
        if (bbb) {
            _visit(bbb);
        }

        for (const f of d.dataTypeDefinition.fields || []) {
            const ddd = _map[f.dataType.toString()];
            if (!ddd) {
                continue;
            }
            _visit(ddd);
        }

        dataTypeDefinitionsSorted.push(d);
    }
    for (const d of dataTypeDefinitions) {
        _visit(d);
    }
    return dataTypeDefinitionsSorted;
}

const readIsAbstract = async (session: IBasicSessionAsync, nodeId: NodeId): Promise<boolean> => {
    const dataValue = await session.read({ nodeId, attributeId: AttributeIds.IsAbstract });
    return dataValue.value.value;
};

async function _extractDataTypeDictionaryFromDefinition(
    session: IBasicSessionAsync2,
    dataTypeDictionaryNodeId: NodeId,
    dataTypeManager: ExtraDataTypeManager
) {
    assert(dataTypeManager, "expecting a dataTypeManager");

    const dataTypeDescriptions = await _getDataTypeDescriptions(session, dataTypeDictionaryNodeId);
    const dataTypeAndDescriptions = await _enrichWithDescriptionOf(session, dataTypeDescriptions);

    // now read DataTypeDefinition attributes of all the dataTypes, this will only contains concrete structure
    const nodesToRead: ReadValueIdOptions[] = dataTypeAndDescriptions.map(({ dataTypeNodeId }) => ({
        attributeId: AttributeIds.DataTypeDefinition,
        nodeId: dataTypeNodeId
    }));

    const cache: { [key: string]: CacheForFieldResolution } = {};
    const dataValuesWithDataTypeDefinition = nodesToRead.length > 0 ? await session.read(nodesToRead) : [];

    // The commented-out assert here compared against dataTypeDescriptions.length and
    // was reported to fail on nodesets such as Euromap. It was right to fail: the two
    // lists are not the same length, because abstract types are skipped. The read is
    // driven by dataTypeAndDescriptions, so this is the invariant that does hold.
    assert(dataValuesWithDataTypeDefinition.length === dataTypeAndDescriptions.length);

    const dataTypeDefinitions: DataTypeDefinitions = [];

    let index = 0;

    const promise: Promise<void>[] = [];
    for (const dataValue of dataValuesWithDataTypeDefinition) {
        const { dataTypeNodeId, dataTypeDescription } = dataTypeAndDescriptions[index];

        if (dataValue.statusCode.isGood()) {
            const dataTypeDefinition = dataValue.value.value;

            if (dataTypeDefinition && dataTypeDefinition instanceof StructureDefinition) {
                if (!dataTypeDescription.browseName.name) {
                    throw new Error(`Unexpected: BrowseName has no name for nodeId ${dataTypeNodeId.toString()}`);
                }
                const className = dataTypeDescription.browseName.name;
                promise.push(
                    (async () => {
                        const isAbstract = await readIsAbstract(session, dataTypeNodeId);
                        dataTypeDefinitions.push({
                            className,
                            dataTypeNodeId,
                            dataTypeDefinition,
                            isAbstract,
                            dataTypeDescription
                        });
                    })()
                );
            }
        } else {
            /* c8 ignore start */
            doDebug &&
                debugLog(
                    "dataTypeNodeId ",
                    dataTypeNodeId.toString(),
                    " has no DataTypeDescription attribute",
                    dataValue.statusCode.toString()
                );
            /* c8 ignore stop */
        }
        index++;
    }
    await Promise.all(promise);

    // to do put in logical order
    const dataTypeDefinitionsSorted = sortStructure(dataTypeDefinitions);
    /* c8 ignore start */
    if (doDebug) {
        debugLog("order ", dataTypeDefinitionsSorted.map((a) => `${a.className} ${a.dataTypeNodeId}`).join(" ->  "));
    }
    /* c8 ignore stop */

    const promises2: Promise<void>[] = [];

    for (const { className, dataTypeNodeId, dataTypeDefinition, isAbstract, dataTypeDescription } of dataTypeDefinitionsSorted) {
        promises2.push(
            (async () => {
                const dataTypeFactory = dataTypeManager.getDataTypeFactoryForNamespace(dataTypeNodeId.namespace);
                /* c8 ignore start */
                if (doDebug) {
                    debugLog(chalk.yellow("--------------------------------------- "), className, dataTypeNodeId.toString());
                }
                /* c8 ignore stop */
                if (dataTypeFactory.hasStructureByTypeName(className)) {
                    return; // this structure has already been seen
                }
                // now fill typeDictionary
                try {
                    // Previously this searched dataTypeDescriptions for one whose nodeId
                    // equalled dataTypeNodeId - comparing a description node against a
                    // DataType node, which only ever matched by accident. The description
                    // now travels with the type it belongs to.
                    if (!dataTypeDefinition) {
                        throw new Error(`cannot find dataTypeDefinition for ${dataTypeNodeId.toString()}`);
                    }
                    if (!dataTypeDescription) {
                        throw new Error(`cannot find dataTypeDescription for ${dataTypeNodeId.toString()}`);
                    }
                    const schema = await convertDataTypeDefinitionToStructureTypeSchema(
                        session,
                        dataTypeNodeId,
                        className,
                        dataTypeDefinition,
                        dataTypeDescription, // for encodings
                        dataTypeManager,
                        isAbstract,
                        cache
                    );

                    /* c8 ignore start */
                    if (doDebug) {
                        debugLog(
                            chalk.red("Registering "),
                            chalk.cyan(className.padEnd(30, " ")),
                            schema.dataTypeNodeId.toString()
                        );
                    }
                    /* c8 ignore stop */
                    if (!isAbstract) {
                        const Constructor = createDynamicObjectConstructor(
                            schema,
                            dataTypeFactory
                        ) as unknown as ConstructorFuncWithSchema;
                        assert(Constructor.schema === schema);
                    } else {
                        /* c8 ignore start */
                        if (doDebug) {
                            debugLog("Ignoring Abstract ", className);
                        }
                        /* c8 ignore stop */
                    }
                } catch (err) {
                    errorLog("Constructor verification err: ", (<Error>err).message);
                    errorLog(`For this reason class ${className} has not been registered`);
                    errorLog(err);
                }
            })()
        );
    }
    await Promise.all(promises2);
}

async function _extractNodeIds(
    session: IBasicSessionAsync2,
    dataTypeDictionaryNodeId: NodeId
): Promise<MapDataTypeAndEncodingIdProvider> {
    // no prototype: these maps are read with names the server chose
    const map: { [key: string]: DataTypeAndEncodingId } = Object.create(null);

    const dataTypeDescriptions = await _getDataTypeDescriptions(session, dataTypeDictionaryNodeId);

    /* const dataTypeNodeIds =  */
    await _enrichWithDescriptionOf(session, dataTypeDescriptions);

    for (const dataTypeDescription of dataTypeDescriptions) {
        if (!dataTypeDescription.browseName.name || !dataTypeDescription.encodings) {
            continue;
        }
        setOwnProperty(map, dataTypeDescription.browseName.name.toString(), dataTypeDescription.encodings);
    }

    return {
        getDataTypeAndEncodingId(key: string): DataTypeAndEncodingId | null {
            return map[key] || null;
        }
    };
}

interface TypeDictionaryInfo {
    reference: ReferenceDescription;
    dataTypeDictionaryNodeId: NodeId;
    isDictionaryDeprecated: boolean;
    rawSchema: string;

    // key is xmlShortName, value is namespaceUri  ;
    dependencies: { [key: string]: string };
    targetNamespace: string;
}

function _isOldDataTypeDictionary(d: TypeDictionaryInfo) {
    const isDictionaryDeprecated = d.isDictionaryDeprecated; // await _readDeprecatedFlag(session, dataTypeDictionaryNodeId);
    const rawSchema = d.rawSchema; // DataValue = await session.read({ nodeId: dataTypeDictionaryNodeId, attributeId: AttributeIds.Value });
    return !isDictionaryDeprecated && rawSchema.length >= 0;
}
async function _extractDataTypeDictionary(
    session: IBasicSessionAsync2,
    d: TypeDictionaryInfo,
    dataTypeManager: ExtraDataTypeManager
): Promise<void> {
    const dataTypeDictionaryNodeId = d.reference.nodeId;

    // A dictionary marked Deprecated is normally backed by DataTypeDefinition attributes, but
    // not always: CODESYS marks its DI dictionary as deprecated and serves no DataTypeDefinition.
    // In that case the BSD is the only description of these types.
    const useSchema =
        _isOldDataTypeDictionary(d) ||
        (d.rawSchema.length > 0 && (await dictionaryTypesHaveDataTypeDefinition(session, dataTypeDictionaryNodeId)) === false);

    if (!useSchema) {
        if (doDebug) {
            const [name, namespace] = await Promise.all([
                session.read({ nodeId: dataTypeDictionaryNodeId, attributeId: AttributeIds.BrowseName }),
                _readNamespaceUriProperty(session, dataTypeDictionaryNodeId)
            ]);
            doDebug &&
                debugLog(
                    "DataTypeDictionary is deprecated or BSD schema stored in dataValue is null !",
                    chalk.cyan(name.value.value.toString()),
                    "namespace =",
                    namespace
                );
            debugLog("let's use the new way (1.04) and let's explore all dataTypes exposed by this name space");
        }
        // dataType definition in store directly in UADataType under the definition attribute
        const dataTypeFactory2 = dataTypeManager.getDataTypeFactory(dataTypeDictionaryNodeId.namespace);
        if (!dataTypeFactory2) {
            throw new Error(`cannot find dataTypeFactory for namespace ${dataTypeDictionaryNodeId.namespace}`);
        }
        await _extractDataTypeDictionaryFromDefinition(session, dataTypeDictionaryNodeId, dataTypeManager);
    } else {
        const rawSchema = d.rawSchema; // DataValue = await session.read({ nodeId: dataTypeDictionaryNodeId, attributeId: AttributeIds.Value });
        doDebug &&
            debugLog(
                " ----- Using old method for extracting schema => with BSD files -----",
                dataTypeDictionaryNodeId.namespaceUri
            );
        // old method ( until 1.03 )
        // one need to read the schema file store in the dataTypeDictionary node and parse it !
        /* c8 ignore start */
        if (doDebug) {
            debugLog("---------------------------------------------");
            debugLog(rawSchema.toString());
            debugLog("---------------------------------------------");
        }
        /* c8 ignore stop */
        const idProvider = await _extractNodeIds(session, dataTypeDictionaryNodeId);
        const dataTypeFactory1 = dataTypeManager.getDataTypeFactory(dataTypeDictionaryNodeId.namespace);
        await parseBinaryXSD(rawSchema, idProvider, dataTypeFactory1);
    }
}

async function _exploreDataTypeDefinition(
    session: IBasicSessionAsync2,
    dataTypeDictionaryTypeNode: NodeId,
    dataTypeFactory: DataTypeFactory,
    namespaces: string[]
) {
    const nodeToBrowse: BrowseDescriptionLike = {
        browseDirection: BrowseDirection.Forward,
        includeSubtypes: false,
        nodeClassMask: makeNodeClassMask("Variable"),
        nodeId: dataTypeDictionaryTypeNode,
        referenceTypeId: resolveNodeId("HasComponent"),
        resultMask: makeResultMask("ReferenceType | IsForward | BrowseName | NodeClass | TypeDefinition")
    };
    const result = await browseOne(session, nodeToBrowse);
    const references = result.references || [];

    /* c8 ignore start */
    if (references.length === 0) {
        return;
    }
    /* c8 ignore stop */

    // request the Definition of each nodes
    const nodesToBrowse2 = references.map((ref: ReferenceDescription) => {
        return {
            browseDirection: BrowseDirection.Inverse,
            includeSubtypes: false,
            nodeClassMask: makeNodeClassMask("Object | Variable"),
            nodeId: ref.nodeId,
            referenceTypeId: resolveNodeId("HasDescription"),
            resultMask: makeResultMask("NodeId | ReferenceType | BrowseName | NodeClass | TypeDefinition")
        };
    });
    const results2 = await browseMany(session, nodesToBrowse2);

    const binaryEncodingNodeIds = results2.map((br: BrowseResult) => {
        const defaultBin = (br.references || []).filter((r: ReferenceDescription) => r.browseName.toString() === "Default Binary");

        /* c8 ignore start */
        if (defaultBin.length < 1) {
            return ExpandedNodeId;
        }
        /* c8 ignore stop */
        return ExpandedNodeId.fromNodeId(defaultBin[0].nodeId, namespaces[defaultBin[0].nodeId.namespace]);
    });

    // follow now Default Binary <= [Has Encoding] = [DataType]

    /* c8 ignore start */
    if (doDebug) {
        debugLog(chalk.bgWhite.red("testing new constructors"));
        for (let i = 0; i < references.length; i++) {
            const ref = references[i];
            const binaryEncoding = binaryEncodingNodeIds[i];
            const name = ref.browseName?.name?.toString();
            if (!name) {
                continue;
            }
            debugLog("      type ", name.padEnd(30, " "), binaryEncoding.toString());
            // let's verify that constructor is operational
            try {
                const structureInfo = dataTypeFactory.getStructureInfoByTypeName(name);
                if (structureInfo.schema.isAbstract) {
                    continue;
                }
                const Constructor = structureInfo.constructor;
                if (!Constructor) {
                    throw new Error(`Cannot instantiate abstract DataType(name=${name})`);
                }
                // xx const constructor = getOrCreateConstructor(name, dataTypeFactory, defaultBinary);
                const testObject = new Constructor();
                debugLog(testObject.toString());
            } catch (err) {
                debugLog(`         Error cannot construct Extension Object ${name}`);
                debugLog(`         ${(<Error>err).message}`);
            }
        }
    }
    /* c8 ignore stop */
}

const regexTargetNamespaceAttribute = /TargetNamespace="([^"]+)"|TargetNamespace='([^']+)'/;
function extractTargetNamespaceAttribute(xmlElement: string): string {
    // warning TargetNamespace could have ' or " , Wago PLC for instance uses simple quotes
    const c2 = xmlElement.match(regexTargetNamespaceAttribute);
    if (c2) {
        return c2[1] || c2[2];
    }
    return "";
}
const regexNamespaceRef = /xmlns:(.*)=(("([^"]+)")|('([^']+)'))/;
function extraNamespaceRef(attribute: string): { xmlns: string; namespace: string } | null {
    const c = attribute.match(regexNamespaceRef);
    if (c) {
        const xmlns = c[1] as string;
        const namespace: string = c[4] || c[5];
        return { xmlns, namespace };
    }
    return null;
}

/**
 * Extract all custom dataType
 * @param session
 * @param dataTypeManager
 */
export async function populateDataTypeManager103(
    session: IBasicSessionAsync2,
    dataTypeManager: ExtraDataTypeManager
): Promise<void> {
    /* c8 ignore next */
    doDebug && debugLog("in ... populateDataTypeManager");

    // read namespace array
    const dataValueNamespaceArray = await session.read({
        attributeId: AttributeIds.Value,
        nodeId: resolveNodeId("Server_NamespaceArray")
    });

    let namespaceArray: string[] = dataValueNamespaceArray.value.value;

    /* c8 ignore start */
    if (!namespaceArray) {
        /* c8 ignore next */
        doDebug && debugLog("session: cannot read Server_NamespaceArray");
        // throw new Error("Cannot get Server_NamespaceArray as a array of string");
        return;
    }
    /* c8 ignore stop */

    /* c8 ignore start */
    if (doDebug) {
        debugLog("namespaceArray ", namespaceArray.map((a, index) => ` ${index.toString().padEnd(3)}:${a}`).join(" "));
    }
    /* c8 ignore stop */

    if (dataValueNamespaceArray.statusCode.isGood() && namespaceArray && namespaceArray.length > 0) {
        dataTypeManager.setNamespaceArray(namespaceArray);

        for (let namespaceIndex = 1; namespaceIndex < namespaceArray.length; namespaceIndex++) {
            if (!dataTypeManager.hasDataTypeFactory(namespaceIndex)) {
                const dataTypeFactory1 = new DataTypeFactory([getStandardDataTypeFactory()]);
                dataTypeManager.registerDataTypeFactory(namespaceIndex, dataTypeFactory1);
            }
        }
    }

    /// to do :: may be not useful
    if (!dataValueNamespaceArray.value.value && dataTypeManager.namespaceArray.length === 0) {
        dataTypeManager.setNamespaceArray([]);
    }

    const dataTypeDictionaryType = resolveNodeId("DataTypeDictionaryType");
    // DataType/OPCBinary => i=93 [OPCBinarySchema_TypeSystem]

    // "OPC Binary"[DataSystemType]
    const opcBinaryNodeId = resolveNodeId("OPCBinarySchema_TypeSystem");

    // let find all DataType dictionary node corresponding to a given namespace
    // (have DataTypeDictionaryType)
    const nodeToBrowse: BrowseDescriptionLike = {
        browseDirection: BrowseDirection.Forward,
        includeSubtypes: false,
        nodeClassMask: makeNodeClassMask("Variable"),
        nodeId: opcBinaryNodeId,
        referenceTypeId: resolveNodeId("HasComponent"),
        resultMask: makeResultMask("ReferenceType | IsForward | BrowseName | NodeClass | TypeDefinition")
    };
    const result = await browseOne(session, nodeToBrowse);

    /* c8 ignore start */
    if (doDebug) {
        debugLog(result.statusCode.toString());
        debugLog(result.references?.map((r) => r.browseName?.toString()).join(" "));
    }
    /* c8 ignore stop */

    // filter nodes that have the expected namespace Index
    // ( more specifically we want to filter out DataStructure from namespace 0)
    // we also want to keep only object of type DataTypeDictionaryType
    const references = (result.references || []).filter(
        (e: ReferenceDescription) => e.nodeId.namespace !== 0 && sameNodeId(e.typeDefinition, dataTypeDictionaryType)
    );

    /* c8 ignore next */
    doDebug && debugLog(`found ${references.length} dictionaries`);

    async function putInCorrectOrder(): Promise<TypeDictionaryInfo[]> {
        const infos: TypeDictionaryInfo[] = [];
        const innerMap: { [key: string]: TypeDictionaryInfo } = Object.create(null);

        const innerF = async (reference: ReferenceDescription) => {
            const dataTypeDictionaryNodeId = reference.nodeId;

            const promises: [Promise<boolean>, Promise<DataValue>] = [
                /* isDictionaryDeprecated: bool = await */ _readDeprecatedFlag(session, dataTypeDictionaryNodeId),
                /* rawSchemaDataValue!: DataValue = await */ session.read({
                    attributeId: AttributeIds.Value,
                    nodeId: dataTypeDictionaryNodeId
                })
            ];

            const [isDictionaryDeprecated, rawSchemaDataValue] = await Promise.all(promises);

            const rawSchema = rawSchemaDataValue.value.value ? rawSchemaDataValue.value.value.toString() : "";

            const info: TypeDictionaryInfo = {
                dataTypeDictionaryNodeId,
                dependencies: {},
                isDictionaryDeprecated,
                rawSchema,
                reference,
                targetNamespace: ""
            };

            infos.push(info);

            if (!isDictionaryDeprecated || rawSchema.length > 0) {
                /* c8 ignore start */
                if (doDebug) {
                    debugLog("schema", rawSchema);
                }
                /* c8 ignore stop */
                const matches = rawSchema.match(/<opc:TypeDictionary([^>]+)>/);
                if (matches) {
                    // extract xml:NS="namespace" from attribute list
                    // for instance:
                    //      <opc:TypeDictionary
                    //                xmlns:opc="http://opcfoundation.org/BinarySchema/"
                    //                xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"
                    //                xmlns:ua="http://opcfoundation.org/UA/"
                    //                xmlns:tns="urn:SomeName:Ua:Types:GlobalTypes"
                    //                DefaultByteOrder="LittleEndian"
                    //                TargetNamespace="urn:SomeName:Ua:Types:GlobalTypes">
                    const typeDictionaryElementAttributes = matches[1];

                    info.targetNamespace = extractTargetNamespaceAttribute(typeDictionaryElementAttributes);

                    const nsKeyNamespace: { [key: string]: string } = Object.create(null);
                    for (const attribute of typeDictionaryElementAttributes.split(" ")) {
                        const r = extraNamespaceRef(attribute);
                        if (r) {
                            const { xmlns, namespace } = r;
                            setOwnProperty(nsKeyNamespace, xmlns, namespace);
                            /* c8 ignore next */
                            doDebug && debugLog("xxxx ns= ", xmlns, "=>", namespace);
                        }
                    }
                    info.dependencies = nsKeyNamespace;
                    /* c8 ignore next */
                    doDebug && debugLog("xxx targetNamespace = ", info.targetNamespace);
                    setOwnProperty(innerMap, info.targetNamespace, info);
                }
            } else {
                // may be 1.04 => the rawSchema is no more needed in new version
                info.targetNamespace = namespaceArray[dataTypeDictionaryNodeId.namespace];
                /* c8 ignore next */
                doDebug && debugLog("xxx targetNamespace = ", info.targetNamespace);
                setOwnProperty(innerMap, info.targetNamespace, info);
            }
            // assert(info.targetNamespace.length !== 0);
        };
        const promises: Promise<void>[] = references.map(innerF);
        await Promise.all(promises);

        // ----------------------------------
        const orderedList: TypeDictionaryInfo[] = [];
        const visited: Record<string, number> = Object.create(null);
        function explore(d: TypeDictionaryInfo): void {
            if (visited[d.targetNamespace]) {
                return;
            }
            setOwnProperty(visited, d.targetNamespace, 1);
            for (const [_xmlns, namespace] of Object.entries(d.dependencies)) {
                if (!innerMap[namespace] || namespace === d.targetNamespace) {
                    continue;
                }
                explore(innerMap[namespace]);
            }
            orderedList.push(d);
        }
        for (const d of infos) {
            explore(d);
        }

        /* c8 ignore next */
        doDebug && debugLog(" Ordered List = ", orderedList.map((a) => a.targetNamespace).join("  "));

        return orderedList;
    }
    const dataTypeDictionaryInfo = await putInCorrectOrder();

    // setup dependencies
    const map: { [key: string]: TypeDictionaryInfo } = Object.create(null);
    const map2: { [key: string]: DataTypeFactory[] } = Object.create(null);
    for (const d of dataTypeDictionaryInfo) {
        setOwnProperty(map, d.targetNamespace, d);

        doDebug &&
            debugLog(
                " fixing based dataTypeFactory dependencies for  ",
                d.targetNamespace,
                "index = ",
                d.dataTypeDictionaryNodeId.namespace
            );

        const baseDataFactories: DataTypeFactory[] = [getStandardDataTypeFactory()];
        for (const namespace of Object.values(d.dependencies)) {
            if (namespace === d.targetNamespace) {
                continue;
            }
            const baseDataFactory = map[namespace];
            if (!baseDataFactory) {
                continue;
            }
            const namespaceIndex = baseDataFactory.dataTypeDictionaryNodeId.namespace;
            if (dataTypeManager.hasDataTypeFactory(namespaceIndex)) {
                const dep = dataTypeManager.getDataTypeFactory(namespaceIndex);
                baseDataFactories.push(dep);
                doDebug &&
                    debugLog(
                        "   considering , ",
                        baseDataFactory.targetNamespace,
                        "index = ",
                        baseDataFactory.dataTypeDictionaryNodeId.namespace
                    );
            }
        }
        doDebug && debugLog("    baseDataFactories = ", baseDataFactories.map((f) => f.targetNamespace).join(" "));
        setOwnProperty(map2, d.targetNamespace, baseDataFactories);
    }

    namespaceArray = dataTypeManager.namespaceArray;

    for (const d of dataTypeDictionaryInfo) {
        const set = new Set<DataTypeFactory>();
        set.add(getStandardDataTypeFactory());

        const visited: Set<string> = new Set();
        const explore = (d: TypeDictionaryInfo): void => {
            if (visited.has(d.targetNamespace)) {
                return;
            }
            visited.add(d.targetNamespace);

            for (const namespaceUri of Object.values(d.dependencies)) {
                if (visited.has(namespaceUri)) {
                    continue;
                }
                if (namespaceUri === d.targetNamespace) {
                    continue;
                }
                const index = namespaceArray.indexOf(namespaceUri);
                if (index === -1) continue;

                const dd = dataTypeManager.getDataTypeFactory(index);
                set.add(dd);

                const base = map[namespaceUri];
                if (base) {
                    explore(base);
                }
            }
        };
        explore(d);
        const baseDataFactories = Array.from(set);
        const dataTypeFactory = dataTypeManager.getDataTypeFactory(d.dataTypeDictionaryNodeId.namespace);
        if (dataTypeFactory) {
            dataTypeFactory.repairBaseDataFactories(baseDataFactories);
        }
    }
    // --------------------

    // now investigate DataTypeDescriptionType
    async function processReferenceOnDataTypeDictionaryType(d: TypeDictionaryInfo): Promise<void> {
        /* c8 ignore next */
        doDebug && debugLog(chalk.cyan("processReferenceOnDataTypeDictionaryType on  "), d.targetNamespace);
        const ref = d.reference;
        const dataTypeDictionaryNodeId = d.reference.nodeId;

        await _extractDataTypeDictionary(session, d, dataTypeManager);
        /* c8 ignore start */
        if (doDebug) {
            debugLog(
                chalk.bgWhite("                                         => "),
                ref.browseName.toString(),
                ref.nodeId.toString()
            );
        }
        /* c8 ignore stop */
        const dataTypeFactory = dataTypeManager.getDataTypeFactoryForNamespace(dataTypeDictionaryNodeId.namespace);
        await _exploreDataTypeDefinition(session, dataTypeDictionaryNodeId, dataTypeFactory, dataTypeManager.namespaceArray);
    }

    /* c8 ignore start */
    if (doDebug) {
        for (const d of dataTypeDictionaryInfo) {
            debugLog(d);
        }
    }
    /* c8 ignore stop */

    // https://medium.com/swlh/dealing-with-multiple-promises-in-javascript-41d6c21f20ff
    // biome-ignore lint/correctness/noConstantCondition: deliberate debug on/off toggle, not dead code
    if (false) {
        // we need to read sequentially the dataTypeDictionaryInfo
        // to esnsure that dependencies are resolved in the correct order
        for (const d of dataTypeDictionaryInfo) {
            await processReferenceOnDataTypeDictionaryType(d);
        }
    } else {
        // attempt to load all dataTypeDictionary in parallel as much as possible
        // by ensuring parallel operation happens only when dependencies are resolved
        const alreadyProcessed = new Set<string>();
        alreadyProcessed.add("http://opcfoundation.org/UA/");
        alreadyProcessed.add("http://www.w3.org/2001/XMLSchema-instance");
        alreadyProcessed.add("http://opcfoundation.org/BinarySchema/");

        const unquote = (s: string) => {
            // remove starting and ending ' or " if any ...
            if (s.startsWith("'") || s.startsWith('"')) {
                s = s.substring(1);
            }
            if (s.endsWith("'") || s.endsWith('"')) {
                s = s.substring(0, s.length - 1);
            }
            return s;
        };
        // check if all dependencies have been processed for this dataTypeDictionary
        const allDependenciesAlreadyProcessed = (typeDictionaryInfo: TypeDictionaryInfo) => {
            for (const [_key, namespace1] of Object.entries(typeDictionaryInfo.dependencies)) {
                // codesys may add quotes around the namespace
                const namespace = unquote(namespace1);
                if (typeDictionaryInfo.targetNamespace === namespace) {
                    continue;
                }
                if (!alreadyProcessed.has(namespace)) {
                    doDebug && debugLog(alreadyProcessed.values(), "vs", namespace);
                    return false;
                }
            }
            return true;
        };

        const queue: TypeDictionaryInfo[] = [...dataTypeDictionaryInfo];

        // we load typeDictionary in parallel by processing all
        // typeDictionary that have all their dependencies resolved
        const extractIndependantTypeInfo = (queue: TypeDictionaryInfo[]): TypeDictionaryInfo[] => {
            const toProcess = queue.splice(0);
            const result: TypeDictionaryInfo[] = [];
            for (const typeDictionaryInfo of toProcess) {
                if (allDependenciesAlreadyProcessed(typeDictionaryInfo)) {
                    // extract this typeDictionaryInfo
                    result.push(typeDictionaryInfo);
                } else {
                    // keep it for later
                    queue.push(typeDictionaryInfo);
                }
            }
            return result;
        };
        const processFunc = async (typeDictionaryInfo: TypeDictionaryInfo) => {
            try {
                doDebug && debugLog("processing ", typeDictionaryInfo.targetNamespace);
                await processReferenceOnDataTypeDictionaryType(typeDictionaryInfo);
            } catch (err) {
                errorLog("Error in processReferenceOnDataTypeDictionaryType", err);
            }
            alreadyProcessed.add(unquote(typeDictionaryInfo.targetNamespace));
        };
        while (queue.length > 0) {
            /* c8 ignore start */
            if (doDebug) {
                for (const d of queue) {
                    debugLog({ t: d.targetNamespace, d: d.dependencies });
                }
            }
            /* c8 ignore stop */

            doDebug && debugLog("queue length = ", queue.length);

            const readyToProcess = extractIndependantTypeInfo(queue);
            if (readyToProcess.length === 0) {
                // we are stuck
                errorLog("Cannot process any more dataTypeDictionary");
                break;
            }
            const promises: Promise<void>[] = readyToProcess.map((typeDictionaryInfo) => processFunc(typeDictionaryInfo));
            await Promise.all(promises);
        }
    }
    /* c8 ignore next */
    doDebug && debugLog("out ... populateDataTypeManager103");
}

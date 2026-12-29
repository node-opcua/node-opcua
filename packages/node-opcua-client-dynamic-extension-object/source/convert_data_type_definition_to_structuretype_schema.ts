import { DataTypeIds } from "node-opcua-constants";
import { AttributeIds, BrowseDirection, makeResultMask, NodeClassMask } from "node-opcua-data-model";
import type { DataValue } from "node-opcua-data-value";
import { checkDebugFlag, make_debugLog, make_errorLog } from "node-opcua-debug";
import { ExtensionObject } from "node-opcua-extension-object";
import {
    type BitField,
    EnumerationDefinitionSchema,
    extractAllPossibleFields,
    FieldCategory,
    type FieldInterfaceOptions,
    getBuiltInType,
    type IStructuredTypeSchema,
    StructuredTypeSchema,
    type TypeDefinition
} from "node-opcua-factory";
import {
    coerceNodeId,
    type INodeId,
    makeExpandedNodeId,
    type NodeId,
    NodeIdType,
    resolveNodeId,
    sameNodeId
} from "node-opcua-nodeid";
import {
    type BrowseDescriptionLike,
    findBasicDataType,
    type IBasicSessionAsync,
    type IBasicSessionAsync2,
    type IBasicSessionBrowseAsyncSimple,
    type IBasicSessionBrowseNextAsync
} from "node-opcua-pseudo-session";
import { createDynamicObjectConstructor, type DataTypeAndEncodingId } from "node-opcua-schemas";
import {
    type DataTypeDefinition,
    EnumDefinition,
    type EnumField,
    StructureDefinition,
    type StructureField,
    StructureType
} from "node-opcua-types";
//
import { setOwnProperty } from "node-opcua-utils";
import { DataType } from "node-opcua-variant";
import type { ExtraDataTypeManager } from "./extra_data_type_manager.js";
import { browseOne } from "./private/browse_helpers.js";
import { _findEncodings } from "./private/find_encodings.js";
import { verifyDataTypeDefinition } from "./private/missing_data_type_definition.js";

const debugLog = make_debugLog("convert_data_type_definition_to_structuretype_schema");
const doDebug = checkDebugFlag("convert_data_type_definition_to_structuretype_schema");
const errorLog = make_errorLog("convert_data_type_definition_to_structuretype_schema");

// Property names that carry special semantics on a JavaScript object and must not
// be used as data-field names on a decoded structure instance.
const RESERVED_FIELD_NAMES = new Set(["__proto__", "constructor", "prototype"]);

export interface CacheForFieldResolution {
    fieldTypeName: string;
    schema: TypeDefinition;
    category: FieldCategory;
    allowSubTypes?: boolean;
    dataType?: NodeId;
    // only the internal placeholder of a DataType cycle is deferred (see DeferredFieldResolution)
    deferred?: false;
}
export type ResolveReject<T> = [resolve: (value: T) => void, reject: (err: Error) => void];

export interface ICache {
    superType?: Map<string, NodeId>;
    fieldResolution?: Map<string, CacheForFieldResolution>;
    dataTypes?: Map<string, DataType>;
    browseNameCache?: Map<string, string>;
    hitCount?: number;

    $$resolveStuff?: Map<string, ResolveReject<unknown>[]>;

    // wait-for graph between in-flight conversions: owner key -> (target key -> number of pending waits)
    $$waitFor?: Map<string, Map<string, number>>;
    // callbacks to fire (with the schema) when the conversion of a given key succeeds
    $$onConverted?: Map<string, ((schema: IStructuredTypeSchema) => void)[]>;

    /**
     * true when a single structure is extracted, and not all the structures of the server: the structures it
     * depends on (its base, the abstract types of its fields) are then registered with it, because nothing
     * else will do it.
     */
    registerDependencies?: boolean;
    /**
     * true when the caller can turn to the 1.03 dictionaries: a DataType whose DataTypeDefinition is missing
     * stops the extraction with a MissingDataTypeDefinitionError.
     */
    requireDataTypeDefinition?: boolean;
}

type ICacheMapName = keyof Omit<ICache, "hitCount" | "registerDependencies" | "requireDataTypeDefinition">;

// A DataType that is part of a cycle of in-flight conversions cannot be resolved yet: its field gets a
// placeholder whose schema is filled in later, when the conversion of the target has finished.
interface DeferredFieldResolution {
    fieldTypeName: string;
    schema: undefined;
    category: FieldCategory;
    dataType: NodeId;
    deferred: true;
}

// Thrown (internally) instead of waiting for an in-flight conversion that is itself waiting for us:
// such a wait would never end.
class DataTypeCycleError extends Error {
    constructor(public readonly targetKey: string) {
        super(`DataType cycle detected while waiting for ${targetKey}`);
    }
}

async function memoize<T>(cache: ICache, cacheName: ICacheMapName, nodeId: NodeId, func: () => Promise<T>): Promise<T> {
    const key = nodeId.toString();
    const m = cache[cacheName];
    if (m?.has(key)) {
        cache.hitCount = cache.hitCount === undefined ? 0 : cache.hitCount + 1;
        return m.get(key) as T;
    }
    const value = await func();
    if (!cache[cacheName]) {
        cache[cacheName] = new Map();
    }
    (cache[cacheName] as Map<string, T>).set(key, value);
    return value as T;
}
function fromCache<T>(cache: ICache, cacheName: ICacheMapName, nodeId: NodeId): T | null {
    const key = nodeId.toString();
    const m = cache[cacheName];
    if (m?.has(key)) {
        cache.hitCount = cache.hitCount === undefined ? 0 : cache.hitCount + 1;
        return m.get(key) as T;
    }
    return null;
}

async function findSuperType(session: IBasicSessionAsync2, dataTypeNodeId: NodeId, cache: ICache): Promise<NodeId> {
    if (dataTypeNodeId.namespace === 0 && dataTypeNodeId.value === DataTypeIds.BaseDataType) {
        // BaseDataType !
        return coerceNodeId(0);
    }
    return await memoize(cache, "superType", dataTypeNodeId, async () => {
        const nodeToBrowse3: BrowseDescriptionLike = {
            browseDirection: BrowseDirection.Inverse,
            includeSubtypes: false,
            nodeClassMask: NodeClassMask.DataType,
            nodeId: dataTypeNodeId,
            referenceTypeId: resolveNodeId("HasSubtype"),
            resultMask: makeResultMask("NodeId | ReferenceType | BrowseName | NodeClass")
        };
        const result3 = await browseOne(session, nodeToBrowse3);

        /* c8 ignore start */
        if (result3.statusCode.isNotGood()) {
            throw new Error(`Cannot find superType for ${dataTypeNodeId.toString()}`);
        }
        /* c8 ignore stop */
        result3.references = result3.references || [];

        /* c8 ignore start */
        if (result3.references.length !== 1) {
            errorLog("Invalid dataType with more than one (or 0) superType", result3.toString());
            throw new Error(
                `Invalid dataType with more than one (or 0) superType ${dataTypeNodeId.toString()} l=${result3.references.length}`
            );
        }
        /* c8 ignore stop */
        return result3.references[0].nodeId;
    });
}
async function findDataTypeCategory(session: IBasicSessionAsync2, cache: ICache, dataTypeNodeId: NodeId): Promise<FieldCategory> {
    const subTypeNodeId = await findSuperType(session, dataTypeNodeId, cache);
    doDebug && debugLog("subTypeNodeId  of ", dataTypeNodeId.toString(), " is ", subTypeNodeId.toString());

    const fieldResolution = fromCache<CacheForFieldResolution>(cache, "fieldResolution", subTypeNodeId);
    if (fieldResolution) {
        return fieldResolution.category;
    }

    let category: FieldCategory;
    const n = subTypeNodeId as INodeId;
    if (n.identifierType === NodeIdType.NUMERIC && n.namespace === 0 && n.value <= 29) {
        // well known node ID !
        switch (n.value) {
            case DataTypeIds.Structure:
                category = FieldCategory.complex;
                break;
            case DataTypeIds.Enumeration:
                category = FieldCategory.enumeration;
                break;
            default:
                category = FieldCategory.basic;
                break;
        }
        return category;
    }
    // must drill down ...
    return await findDataTypeCategory(session, cache, subTypeNodeId);
}

async function findDataTypeBasicType(session: IBasicSessionAsync2, cache: ICache, dataTypeNodeId: NodeId): Promise<TypeDefinition> {
    const subTypeNodeId = await findSuperType(session, dataTypeNodeId, cache);

    doDebug && debugLog("subTypeNodeId  of ", dataTypeNodeId.toString(), " is ", subTypeNodeId.toString());

    const fieldResolution = fromCache<CacheForFieldResolution>(cache, "fieldResolution", subTypeNodeId);
    if (fieldResolution) {
        return fieldResolution.schema;
    }

    const n = subTypeNodeId as INodeId;
    if (n.identifierType === NodeIdType.NUMERIC && n.namespace === 0 && n.value < 29) {
        switch (n.value) {
            case DataTypeIds.Structure:
            case DataTypeIds.Enumeration:
                throw new Error("Not expecting Structure or Enumeration");
            default:
                break;
        }
        const nameDataValue: DataValue = await session.read({
            attributeId: AttributeIds.BrowseName,
            nodeId: subTypeNodeId
        });
        const name = nameDataValue.value.value.name;
        if (!name) {
            throw new Error(`Unexpected: BrowseName has no name for nodeId ${subTypeNodeId.toString()}`);
        }
        return getBuiltInType(name);
    }
    // must drill down ...
    const td = await findDataTypeBasicType(session, cache, subTypeNodeId);
    return td;
}

async function readBrowseNameWithCache(session: IBasicSessionAsync, nodeId: NodeId, cache: ICache): Promise<string> {
    return await memoize(cache, "browseNameCache", nodeId, async () => {
        const dataValue = await session.read({ nodeId, attributeId: AttributeIds.BrowseName });
        if (dataValue.statusCode.isNotGood()) {
            const message = `cannot extract BrowseName of nodeId = ${nodeId.toString()} statusCode = ${dataValue.statusCode.toString()}`;
            /* c8 ignore next */
            doDebug && debugLog(message);
            throw new Error(message);
        }
        return dataValue.value.value.name;
    });
}

async function resolve2(
    session: IBasicSessionAsync2,
    dataTypeNodeId: NodeId,
    dataTypeManager: ExtraDataTypeManager,
    fieldTypeName: string,
    cache: ICache,
    owner: string | undefined
): Promise<{ schema: TypeDefinition | undefined; category: FieldCategory }> {
    const dataTypeFactory = dataTypeManager.getDataTypeFactoryForNamespace(dataTypeNodeId.namespace);
    const category = await findDataTypeCategory(session, cache, dataTypeNodeId);
    doDebug && debugLog(` type ${fieldTypeName} has not been seen yet, let resolve it => (category = `, category, " )");

    let schema: TypeDefinition | undefined;
    switch (category) {
        case FieldCategory.basic:
            schema = await findDataTypeBasicType(session, cache, dataTypeNodeId);
            /* c8 ignore start */
            if (!schema) {
                errorLog(`Cannot find basic type ${fieldTypeName}`);
            }
            /* c8 ignore stop */
            break;
        default:
            {
                const dataTypeDefinitionDataValue = await session.read({
                    attributeId: AttributeIds.DataTypeDefinition,
                    nodeId: dataTypeNodeId
                });
                if (cache.requireDataTypeDefinition) {
                    await verifyDataTypeDefinition(session, dataTypeNodeId, dataTypeDefinitionDataValue);
                }

                /* c8 ignore start */
                if (dataTypeDefinitionDataValue.statusCode.isNotGood()) {
                    throw new Error(` Cannot find dataType Definition ! with nodeId =${dataTypeNodeId.toString()}`);
                }
                /* c8 ignore stop */
                const definition = dataTypeDefinitionDataValue.value.value;

                // OPC UA Spec 1.04 part 6 - 5.2.2.16
                // Enumeration values are represented as a Int32 in the EnumValueType structure.
                // but on 64 bit platform this value could be returned as a [ high, low] tuple.
                // note that this is not correct as per the spec.
                const convertIn64ToInteger = (a: number[] | number) => (Array.isArray(a) ? a[1] : a);

                const convert = (fields: EnumField[] | null) => {
                    const retVal: Record<string, number> = {};
                    fields?.forEach((field: EnumField) => {
                        setOwnProperty(retVal, field.name || "", convertIn64ToInteger(field.value as number[]));
                    });
                    return retVal;
                };
                if (category === FieldCategory.enumeration) {
                    if (dataTypeFactory.hasEnumeration(fieldTypeName)) {
                        // skipping already known enumeration
                        const existingEnumeration = dataTypeFactory.getEnumeration(fieldTypeName);
                        if (!existingEnumeration) {
                            throw new Error(`Internal error: expecting enumeration ${fieldTypeName} to be registered`);
                        }
                        schema = existingEnumeration;
                    } else {
                        if (definition instanceof EnumDefinition) {
                            const e = new EnumerationDefinitionSchema(dataTypeNodeId, {
                                enumValues: convert(definition.fields),
                                name: fieldTypeName
                            });
                            dataTypeFactory.registerEnumeration(e);
                            schema = e;
                        }
                    }
                } else {
                    const isAbstract = false;
                    schema = await convertImpl(
                        session,
                        dataTypeNodeId,
                        fieldTypeName,
                        definition,
                        null,
                        dataTypeManager,
                        isAbstract,
                        cache,
                        owner
                    );
                    const structuredTypeSchema = schema as IStructuredTypeSchema;
                    if (
                        structuredTypeSchema.encodingDefaultBinary &&
                        !dataTypeFactory.hasConstructor(structuredTypeSchema.encodingDefaultBinary)
                    ) {
                        createDynamicObjectConstructor(structuredTypeSchema, dataTypeFactory);
                    }
                }
            }
            break;
    }
    return { schema, category };
}

async function countFieldsOfDefinition(session: IBasicSessionAsync2, dataTypeNodeId: NodeId): Promise<number> {
    const dataValue = await session.read({ attributeId: AttributeIds.DataTypeDefinition, nodeId: dataTypeNodeId });
    const definition = dataValue.statusCode.isGood() ? dataValue.value.value : null;
    return definition instanceof StructureDefinition ? definition.fields?.length || 0 : 0;
}

/**
 * makes the types of a namespace visible from the DataTypeFactory of another one, whose structures use them.
 */
function linkDataTypeFactories(dataTypeManager: ExtraDataTypeManager, namespaceIndex: number, dependency: number): void {
    if (dependency === 0 || dependency === namespaceIndex) {
        return;
    }
    const dataTypeFactory = dataTypeManager.getDataTypeFactoryForNamespace(namespaceIndex);
    const baseDataFactory = dataTypeManager.getDataTypeFactoryForNamespace(dependency);
    const baseDataFactories = dataTypeFactory.getBaseDataFactories();
    if (baseDataFactory && !baseDataFactories.includes(baseDataFactory)) {
        dataTypeFactory.repairBaseDataFactories([...baseDataFactories, baseDataFactory]);
    }
}

/**
 * registers a structure, abstract or not, that the conversion `owner` depends on, unless it is known already.
 */
async function registerStructure(
    session: IBasicSessionAsync2,
    dataTypeNodeId: NodeId,
    dataTypeManager: ExtraDataTypeManager,
    cache: ICache,
    owner: string | undefined
): Promise<void> {
    const isKnown = () => !!dataTypeManager.getStructureInfoForDataType(dataTypeNodeId);
    if (dataTypeNodeId.namespace === 0 || isKnown()) {
        return;
    }
    const [isAbstractDataValue, definitionDataValue] = await session.read([
        { nodeId: dataTypeNodeId, attributeId: AttributeIds.IsAbstract },
        { nodeId: dataTypeNodeId, attributeId: AttributeIds.DataTypeDefinition }
    ]);
    const isAbstract = isAbstractDataValue.statusCode.isGood() && !!isAbstractDataValue.value.value;
    if (cache.requireDataTypeDefinition && !isAbstract) {
        await verifyDataTypeDefinition(session, dataTypeNodeId, definitionDataValue);
    }
    let definition = definitionDataValue.statusCode.isGood() ? definitionDataValue.value.value : null;
    if (!(definition instanceof StructureDefinition)) {
        if (!isAbstract) {
            return;
        }
        // an abstract DataType may have no DataTypeDefinition
        definition = new StructureDefinition({ baseDataType: await findSuperType(session, dataTypeNodeId, cache) });
    }
    const name = await readBrowseNameWithCache(session, dataTypeNodeId, cache);
    let schema: IStructuredTypeSchema;
    try {
        schema = await convertImpl(session, dataTypeNodeId, name, definition, null, dataTypeManager, isAbstract, cache, owner);
    } catch (err) {
        if (err instanceof DataTypeCycleError) {
            // its conversion is in progress and waits for us: it will be registered when it ends
            return;
        }
        throw err;
    }
    // several conversions may have waited for this one
    if (isKnown()) {
        return;
    }
    const dataTypeFactory = dataTypeManager.getDataTypeFactoryForNamespace(dataTypeNodeId.namespace);
    if (isAbstract) {
        dataTypeFactory.registerAbstractStructure(dataTypeNodeId, name, schema);
    } else {
        createDynamicObjectConstructor(schema, dataTypeFactory);
    }
}

const isExtensionObject = async (session: IBasicSessionAsync2, dataTypeNodeId: NodeId, cache: ICache): Promise<boolean> => {
    if (dataTypeNodeId.namespace === 0 && dataTypeNodeId.value === DataType.ExtensionObject) {
        return true;
    }
    const baseDataType = await findSuperType(session, dataTypeNodeId, cache);

    const bn = baseDataType as INodeId;
    if (bn.identifierType === NodeIdType.NUMERIC) {
        if (bn.namespace === 0 && bn.value === DataType.ExtensionObject) {
            return true;
        }
        if (bn.namespace === 0 && bn.value < DataType.ExtensionObject) {
            return false;
        }
    }
    return await isExtensionObject(session, baseDataType, cache);
};

async function resolveFieldType(
    session: IBasicSessionAsync2,
    dataTypeNodeId: NodeId,
    dataTypeManager: ExtraDataTypeManager,
    cache: ICache,
    owner: string | undefined
): Promise<CacheForFieldResolution | DeferredFieldResolution | null> {
    try {
        return await resolveFieldTypeMemoized(session, dataTypeNodeId, dataTypeManager, cache, owner);
    } catch (err) {
        if (!(err instanceof DataTypeCycleError)) {
            throw err;
        }
        // DataTypes may legitimately depend on each other in a cycle: do not wait for the conversion
        // in progress (it waits for us), return a placeholder instead. It is caught here, outside
        // memoize, so that it is never stored in the fieldResolution cache.
        const fieldTypeName = await readBrowseNameWithCache(session, dataTypeNodeId, cache);
        return { category: FieldCategory.complex, fieldTypeName, schema: undefined, dataType: dataTypeNodeId, deferred: true };
    }
}

async function resolveFieldTypeMemoized(
    session: IBasicSessionAsync2,
    dataTypeNodeId: NodeId,
    dataTypeManager: ExtraDataTypeManager,
    cache: ICache,
    owner: string | undefined
): Promise<CacheForFieldResolution | null> {
    return await memoize(cache, "fieldResolution", dataTypeNodeId, async () => {
        const dataTypeFactory = dataTypeManager.getDataTypeFactoryForNamespace(dataTypeNodeId.namespace);

        if (dataTypeNodeId.namespace === 0 && dataTypeNodeId.value === DataTypeIds.Structure) {
            const category: FieldCategory = FieldCategory.complex;
            const fieldTypeName = "Structure";
            const schema = ExtensionObject.schema;
            return {
                category,
                fieldTypeName,
                schema,
                allowSubTypes: true,
                dataType: coerceNodeId(DataType.ExtensionObject)
            };
        }

        if (dataTypeNodeId.value === 0) {
            const v3: CacheForFieldResolution = {
                category: FieldCategory.basic,
                fieldTypeName: "Variant",
                schema: dataTypeManager.getBuiltInType("Variant")
            };
            return v3;
        }

        const readIsAbstract = async (dataTypeNodeId: NodeId): Promise<boolean> => {
            return (await session.read({ nodeId: dataTypeNodeId, attributeId: AttributeIds.IsAbstract })).value.value;
        };

        const [isAbstract, fieldTypeName, _unusedSuperType] = await Promise.all([
            readIsAbstract(dataTypeNodeId),
            readBrowseNameWithCache(session, dataTypeNodeId, cache),
            findSuperType(session, dataTypeNodeId, cache)
        ]);

        if (isAbstract) {
            const _isExtensionObject = await isExtensionObject(session, dataTypeNodeId, cache);
            doDebug &&
                debugLog(` dataType ${dataTypeNodeId.toString()} ${fieldTypeName} is abstract => extObj ?= ${_isExtensionObject}`);
            if (_isExtensionObject) {
                // we could have complex => Structure
                const v3: CacheForFieldResolution = {
                    category: FieldCategory.complex,
                    fieldTypeName: fieldTypeName,
                    schema: ExtensionObject.schema,
                    allowSubTypes: true,
                    dataType: dataTypeNodeId
                };
                return v3;
            } else {
                // we could have basic => Variant
                // Note: Only BaseDataType (i=24) should be normalized to "Variant"
                // Other abstract basic types (e.g. Number, Integer) must keep their name
                // for proper subtype validation
                const isBaseDataType = dataTypeNodeId.namespace === 0 && dataTypeNodeId.value === DataTypeIds.BaseDataType;
                const v3: CacheForFieldResolution = {
                    category: FieldCategory.basic,
                    fieldTypeName: isBaseDataType ? "Variant" : fieldTypeName,
                    schema: dataTypeManager.getBuiltInType("Variant"),
                    allowSubTypes: true,
                    dataType: dataTypeNodeId
                };
                return v3;
            }
        }

        let schema: TypeDefinition | undefined;
        let category: FieldCategory = FieldCategory.enumeration;

        if (dataTypeFactory.hasStructureByTypeName(fieldTypeName)) {
            schema = dataTypeFactory.getStructuredTypeSchema(fieldTypeName);
            category = FieldCategory.complex;
        } else if (dataTypeFactory.hasBuiltInType(fieldTypeName)) {
            category = FieldCategory.basic;
            schema = dataTypeFactory.getBuiltInType(fieldTypeName);
        } else if (dataTypeFactory.hasEnumeration(fieldTypeName)) {
            category = FieldCategory.enumeration;
            schema = dataTypeFactory.getEnumeration(fieldTypeName) || undefined;
        } else {
            doDebug && debugLog(` type ${fieldTypeName} has not been seen yet, let resolve it`);
            const res = await resolve2(session, dataTypeNodeId, dataTypeManager, fieldTypeName, cache, owner);
            schema = res.schema;
            category = res.category;
        }

        /* c8 ignore start */
        if (!schema) {
            throw new Error(
                `expecting a schema here fieldTypeName=${fieldTypeName} ${dataTypeNodeId.toString()} category = ${category}`
            );
        }
        /* c8 ignore stop */

        const v2: CacheForFieldResolution = {
            category,
            fieldTypeName,
            schema
        };
        return v2;
    });
}

async function _setupEncodings(
    session: IBasicSessionAsync & IBasicSessionBrowseNextAsync,
    dataTypeNodeId: NodeId,
    dataTypeDescription: IDataTypeDescriptionMini | null,
    schema: IStructuredTypeSchema,
    isAbstract: boolean
): Promise<IStructuredTypeSchema> {
    schema.dataTypeNodeId = dataTypeNodeId;

    if (!isAbstract) {
        const encodings = dataTypeDescription?.encodings || (await _findEncodings(session, dataTypeNodeId));
        schema.encodingDefaultBinary = makeExpandedNodeId(encodings.binaryEncodingNodeId);
        schema.encodingDefaultXml = makeExpandedNodeId(encodings.xmlEncodingNodeId);
        schema.encodingDefaultJson = makeExpandedNodeId(encodings.jsonEncodingNodeId);
    } else {
        schema.isAbstract = true;
    }
    return schema;
}

export interface IDataTypeDescriptionMini {
    encodings?: DataTypeAndEncodingId;
    isAbstract?: boolean;
}

interface SessionWithCache {
    _$$cache2?: Map<string, DataType>;
    _$$cacheHits?: number;
}
async function findBasicDataTypeEx(
    session: IBasicSessionBrowseAsyncSimple,
    dataTypeNodeId: NodeId,
    cache: ICache
): Promise<DataType> {
    return await memoize(cache, "dataTypes", dataTypeNodeId, async () => {
        const sessionEx = session as SessionWithCache;
        if (!sessionEx._$$cache2) {
            sessionEx._$$cache2 = new Map();
        }
        const cache2 = sessionEx._$$cache2;
        const key = dataTypeNodeId.toString();
        const cached = cache2.get(key);
        if (cached !== undefined) {
            sessionEx._$$cacheHits = sessionEx._$$cacheHits === undefined ? 0 : sessionEx._$$cacheHits + 1;
            // debugLog("cache hit 2", key);
            return cached;
        }
        const d = await findBasicDataType(session, dataTypeNodeId);
        cache2.set(key, d);
        return d;
    });
}

const CONVERT_PREFIX = "convertDataTypeDefinitionToStructureTypeSchema";

function addWait(cache: ICache, owner: string, target: string): void {
    cache.$$waitFor = cache.$$waitFor || new Map();
    let targets = cache.$$waitFor.get(owner);
    if (!targets) {
        targets = new Map();
        cache.$$waitFor.set(owner, targets);
    }
    targets.set(target, (targets.get(target) || 0) + 1);
}

function removeWait(cache: ICache, owner: string, target: string): void {
    const targets = cache.$$waitFor?.get(owner);
    if (!targets) return;
    const n = (targets.get(target) || 0) - 1;
    if (n > 0) {
        targets.set(target, n);
        return;
    }
    targets.delete(target);
    if (targets.size === 0) {
        cache.$$waitFor?.delete(owner);
    }
}

// true if `from` is `to`, or waits (directly or not) for `to`
function waitsFor(cache: ICache, from: string, to: string): boolean {
    const visited = new Set<string>();
    const stack = [from];
    while (stack.length) {
        const k = stack.pop() as string;
        if (k === to) return true;
        if (visited.has(k)) continue;
        visited.add(k);
        for (const next of cache.$$waitFor?.get(k)?.keys() || []) {
            stack.push(next);
        }
    }
    return false;
}

async function nonReentrant(
    cache: ICache,
    prefix: string,
    dataTypeNodeId: NodeId,
    owner: string | undefined,
    func: (key: string) => Promise<IStructuredTypeSchema>
): Promise<IStructuredTypeSchema> {
    const key = prefix + dataTypeNodeId.toString();

    const existingArr = cache.$$resolveStuff?.get(key);
    if (existingArr) {
        // waiting for a conversion that (indirectly) waits for us would never end
        if (owner !== undefined && waitsFor(cache, key, owner)) {
            throw new DataTypeCycleError(key);
        }
        doDebug && debugLog(` re-entering !${key}`);
        if (owner !== undefined) addWait(cache, owner, key);
        try {
            return await new Promise<IStructuredTypeSchema>((resolve, reject) => {
                existingArr.push([resolve, reject] as ResolveReject<unknown>);
            });
        } finally {
            if (owner !== undefined) removeWait(cache, owner, key);
        }
    }
    const arr: ResolveReject<unknown>[] = [];
    cache.$$resolveStuff = cache.$$resolveStuff || new Map();
    cache.$$resolveStuff.set(key, arr);
    if (owner !== undefined) addWait(cache, owner, key);

    try {
        return await new Promise<IStructuredTypeSchema>((_resolve, _reject) => {
            arr.push([_resolve, _reject] as ResolveReject<unknown>);

            (async () => {
                try {
                    const result = await func(key);

                    cache.$$resolveStuff?.delete(key);
                    for (const [resolve] of arr) {
                        resolve(result);
                    }
                    const callbacks = cache.$$onConverted?.get(key);
                    cache.$$onConverted?.delete(key);
                    for (const callback of callbacks || []) {
                        callback(result);
                    }
                } catch (err) {
                    cache.$$resolveStuff?.delete(key);
                    cache.$$onConverted?.delete(key);
                    for (const [_resolve, reject] of arr) {
                        reject(err as Error);
                    }
                }
            })();
        });
    } finally {
        if (owner !== undefined) removeWait(cache, owner, key);
    }
}

export async function convertDataTypeDefinitionToStructureTypeSchema(
    session: IBasicSessionAsync2,
    dataTypeNodeId: NodeId,
    name: string,
    definition: DataTypeDefinition,
    dataTypeDescription: IDataTypeDescriptionMini | null,
    dataTypeManager: ExtraDataTypeManager,
    isAbstract: boolean,
    cache: ICache
): Promise<IStructuredTypeSchema> {
    return await convertImpl(
        session,
        dataTypeNodeId,
        name,
        definition,
        dataTypeDescription,
        dataTypeManager,
        isAbstract,
        cache,
        undefined
    );
}

// `owner` is the key of the conversion that asks for this one (undefined at top level)
async function convertImpl(
    session: IBasicSessionAsync2,
    dataTypeNodeId: NodeId,
    name: string,
    definition: DataTypeDefinition,
    dataTypeDescription: IDataTypeDescriptionMini | null,
    dataTypeManager: ExtraDataTypeManager,
    isAbstract: boolean,
    cache: ICache,
    owner: string | undefined
): Promise<IStructuredTypeSchema> {
    return await nonReentrant(cache, CONVERT_PREFIX, dataTypeNodeId, owner, async (selfKey) => {
        if (definition instanceof StructureDefinition) {
            const dataTypeFactory = dataTypeManager.getDataTypeFactoryForNamespace(dataTypeNodeId.namespace);

            let fieldCountToIgnore = 0;

            if (cache.registerDependencies && !sameNodeId(definition.baseDataType, dataTypeNodeId)) {
                // the constructor of a structure is built on the one of its base
                await registerStructure(session, definition.baseDataType, dataTypeManager, cache, selfKey);
                linkDataTypeFactories(dataTypeManager, dataTypeNodeId.namespace, definition.baseDataType.namespace);
            }

            const structureInfo = dataTypeManager.getStructureInfoForDataType(definition.baseDataType);
            const baseSchema: IStructuredTypeSchema | undefined | null = structureInfo?.schema;

            if (baseSchema) {
                const possibleFields = extractAllPossibleFields(baseSchema);
                fieldCountToIgnore += possibleFields.length;
            } else if (!sameNodeId(definition.baseDataType, dataTypeNodeId)) {
                // the base type may be unknown yet because it is part of a cycle and still being converted:
                // its definition lists the inherited fields that must not be repeated
                fieldCountToIgnore += await countFieldsOfDefinition(session, definition.baseDataType);
            }

            const fields: FieldInterfaceOptions[] = [];

            const isUnion = definition.structureType === StructureType.Union;

            switch (definition.structureType) {
                case StructureType.Union:
                    fields.push({
                        fieldType: "UInt32",
                        name: "SwitchField"
                    });
                    break;
                case StructureType.Structure:
                case StructureType.StructureWithOptionalFields:
                // new in 1.05
                case StructureType.StructureWithSubtypedValues:
                case StructureType.UnionWithSubtypedValues:
                    break;
            }

            let switchValue = 1;

            // let's start at fieldCountToIgnore bits
            let switchBit = fieldCountToIgnore;

            const bitFields: BitField[] | undefined = isUnion ? undefined : [];

            const postActions: ((schema: IStructuredTypeSchema) => void)[] = [];
            const deferredFields: { fieldName: string; targetKey: string }[] = [];

            if (definition.fields) {
                // pre-fetch all dataTypes in parallel
                const dataTypesToResolve: NodeId[] = [];
                const seen = new Set<string>();
                if (!sameNodeId(definition.baseDataType, dataTypeNodeId)) {
                    dataTypesToResolve.push(definition.baseDataType);
                    seen.add(definition.baseDataType.toString());
                }
                for (let i = fieldCountToIgnore; i < definition.fields.length; i++) {
                    const fieldD = definition.fields[i];
                    const key = fieldD.dataType.toString();
                    if (seen.has(key)) continue;
                    seen.add(key);
                    if (sameNodeId(fieldD.dataType, dataTypeNodeId)) continue;
                    dataTypesToResolve.push(fieldD.dataType);
                }
                await Promise.all([
                    ...dataTypesToResolve.map((dataType) => resolveFieldType(session, dataType, dataTypeManager, cache, selfKey)),
                    ...dataTypesToResolve.map((dataType) => findBasicDataTypeEx(session, dataType, cache)),
                    !isAbstract ? _findEncodings(session, dataTypeNodeId) : Promise.resolve(null)
                ]);

                const results = await Promise.all(
                    definition.fields.slice(fieldCountToIgnore).map(async (fieldD) => {
                        const isSelf = sameNodeId(fieldD.dataType, dataTypeNodeId);
                        // Pre-fetch async data for each field in parallel
                        const rt = isSelf
                            ? null
                            : await resolveFieldType(session, fieldD.dataType, dataTypeManager, cache, selfKey);
                        const basicDataType = rt
                            ? await findBasicDataTypeEx(session, rt.dataType || fieldD.dataType, cache)
                            : isSelf
                              ? DataType.ExtensionObject
                              : undefined;
                        const fieldTypeNameForSelfRef = isSelf
                            ? await readBrowseNameWithCache(session, dataTypeNodeId, cache)
                            : undefined;
                        return { fieldD, rt, basicDataType, fieldTypeNameForSelfRef };
                    })
                );

                if (cache.registerDependencies) {
                    for (const { fieldD, rt } of results) {
                        linkDataTypeFactories(dataTypeManager, dataTypeNodeId.namespace, fieldD.dataType.namespace);
                        if (rt?.category === FieldCategory.complex) {
                            await registerStructure(session, fieldD.dataType, dataTypeManager, cache, selfKey);
                        }
                    }
                }

                for (const { fieldD, rt, basicDataType, fieldTypeNameForSelfRef } of results) {
                    let field: FieldInterfaceOptions | undefined;
                    let currentAllowSubTypes: boolean | undefined;

                    ({
                        field,
                        switchBit,
                        switchValue,
                        allowSubTypes: currentAllowSubTypes
                    } = createField(definition, fieldD, switchBit, bitFields, isUnion, switchValue));

                    if (fieldD.dataType.value === dataTypeNodeId.value && fieldD.dataType.namespace === dataTypeNodeId.namespace) {
                        // this is a structure with a field of the same type
                        // push an empty placeholder that we will fill later
                        if (!fieldTypeNameForSelfRef) {
                            throw new Error(
                                `Internal error: expecting fieldTypeNameForSelfRef to be defined for self-referencing field ${fieldD.name}`
                            );
                        }
                        field.fieldType = fieldTypeNameForSelfRef;
                        field.category = FieldCategory.complex;
                        fields.push(field);
                        const capturedField = field;
                        postActions.push((schema: IStructuredTypeSchema) => {
                            capturedField.schema = schema;
                        });
                        continue;
                    }
                    if (!rt) {
                        throw new Error(`Internal error: expecting resolved field type for field ${fieldD.name}`);
                    }
                    const resolvedField = rt;

                    if (resolvedField.deferred) {
                        // cycle between DataTypes: the schema is known when the target conversion ends
                        field.fieldType = resolvedField.fieldTypeName;
                        field.category = resolvedField.category;
                        field.dataType = resolvedField.dataType;
                        field.allowSubTypes = currentAllowSubTypes;
                        field.basicDataType = basicDataType;
                        fields.push(field);
                        // stand-in until the real schema is known (the schema constructor needs one)
                        field.schema = ExtensionObject.schema;
                        deferredFields.push({
                            fieldName: fieldD.name || "",
                            targetKey: CONVERT_PREFIX + resolvedField.dataType.toString()
                        });
                        continue;
                    }
                    const { schema, category, fieldTypeName, dataType } = resolvedField;

                    field.fieldType = fieldTypeName;
                    field.category = category;
                    field.schema = schema;
                    field.dataType = dataType || fieldD.dataType;
                    field.allowSubTypes = currentAllowSubTypes;
                    field.basicDataType = basicDataType;
                    fields.push(field);
                }
            }
            /// some server may provide definition.baseDataType to be i=22 (ExtensionObject)
            /// instead of 12756 Union;
            if (isUnion && sameNodeId(definition.baseDataType, coerceNodeId(DataTypeIds.Structure))) {
                definition.baseDataType = resolveNodeId(DataTypeIds.Union); // aka DataTypeIds.Union
            }

            const a = await resolveFieldType(session, definition.baseDataType, dataTypeManager, cache, selfKey);

            const baseType = a ? a.fieldTypeName : isUnion ? "Union" : "ExtensionObject";

            const os = new StructuredTypeSchema({
                baseType,
                bitFields,
                fields,
                name,
                dataTypeFactory
            });
            const structuredTypeSchema = await _setupEncodings(session, dataTypeNodeId, dataTypeDescription, os, isAbstract);

            postActions.forEach((action) => {
                action(structuredTypeSchema);
            });

            // fields that refer to a DataType of a cycle get their schema when its conversion ends;
            // the target is waiting for us, so it cannot end before the callbacks are registered
            for (const { fieldName, targetKey } of deferredFields) {
                cache.$$onConverted = cache.$$onConverted || new Map();
                const callbacks = cache.$$onConverted.get(targetKey) || [];
                callbacks.push((targetSchema) => {
                    const builtField = structuredTypeSchema.fields.find((f) => f.originalName === fieldName);
                    if (builtField) {
                        builtField.schema = targetSchema;
                    }
                });
                cache.$$onConverted.set(targetKey, callbacks);
            }

            doDebug && debugLog("DONE ! convertDataTypeDefinitionToStructureTypeSchema = ", dataTypeNodeId.toString());
            return structuredTypeSchema;
        }
        throw new Error("Not Implemented");
    });

    function createField(
        definition: StructureDefinition,
        fieldD: StructureField,

        switchBit: number,
        bitFields: BitField[] | undefined,
        isUnion: boolean,
        switchValue: number
    ): { field: FieldInterfaceOptions; switchBit: number; switchValue: number; allowSubTypes?: boolean } {
        if (!fieldD.name) {
            throw new Error("Internal error: expecting field name to be defined");
        }
        // "__proto__", "constructor" and "prototype" have special meaning when used
        // as a bracket-assignment key on a JS object, so a StructureField carrying
        // one of these names is rejected rather than mapped onto the decoded instance.
        if (RESERVED_FIELD_NAMES.has(fieldD.name)) {
            throw new Error(`Unsupported structure field name: ${fieldD.name}`);
        }
        const field: FieldInterfaceOptions = {
            fieldType: "",
            name: fieldD.name,
            schema: undefined
        };

        const definitionAllowSubTypes =
            definition.structureType === StructureType.StructureWithSubtypedValues ||
            definition.structureType === StructureType.UnionWithSubtypedValues;

        if (fieldD.isOptional) {
            // Optional has a special handling
            if (!definitionAllowSubTypes) {
                // we are in a true optional field structure
                field.switchBit = switchBit++;
                bitFields?.push({ name: `${fieldD.name}Specified`, length: 1 });
            }
        }
        if (isUnion) {
            field.switchValue = switchValue;
            switchValue += 1;
        }

        const allowSubTypes = definitionAllowSubTypes && fieldD.isOptional;

        // (fieldD.valueRank === -1 || fieldD.valueRank === 1 || fieldD.valueRank === 0);

        if (fieldD.valueRank >= 1) {
            field.valueRank = fieldD.valueRank;
            field.isArray = true;
        } else {
            field.isArray = false;
        }
        return { field, switchBit, switchValue, allowSubTypes };
    }
}

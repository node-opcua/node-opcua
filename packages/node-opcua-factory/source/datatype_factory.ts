/**
 * @module node-opcua-factory
 */

import util from "node:util";
import chalk from "chalk";
import { DataTypeIds } from "node-opcua-constants";
import { checkDebugFlag, make_debugLog, make_warningLog } from "node-opcua-debug";
import type { ExpandedNodeId, NodeId } from "node-opcua-nodeid";

import { getBuiltInType, hasBuiltInType } from "./builtin_types.js";
import { type EnumerationDefinitionSchema, getBuiltInEnumeration, hasBuiltInEnumeration } from "./enumerations.js";
import type { CommonInterface, ConstructorFunc, ConstructorFuncWithSchema, IBaseUAObject, IStructuredTypeSchema } from "./types.js";

const debugLog = make_debugLog("datatype_factory");
const doDebug = checkDebugFlag("datatype_factory");
const warningLog = make_warningLog("datatype_factory");

export interface StructureInfo {
    constructor: ConstructorFuncWithSchema | null; // null if abstract
    schema: IStructuredTypeSchema;
}
export class DataTypeFactory {
    public defaultByteOrder: string;
    public targetNamespace: string;
    public imports: string[] = [];

    private _structureInfoByName: Map<string, StructureInfo> = new Map();
    private _structureInfoByDataTypeMap: Map<string, StructureInfo> = new Map();

    private _structureInfoByEncodingMap: Map<string, StructureInfo> = new Map();
    private _enumerations: Map<string, EnumerationDefinitionSchema> = new Map();

    private baseDataFactories: DataTypeFactory[];

    public constructor(baseDataFactories: DataTypeFactory[]) {
        this.defaultByteOrder = "LittleEndian";
        this.targetNamespace = "";
        this.baseDataFactories = baseDataFactories;
    }

    public getStructureIterator(): IterableIterator<StructureInfo> {
        return this._structureInfoByDataTypeMap.values();
    }
    public getEnumIterator(): IterableIterator<EnumerationDefinitionSchema> {
        return this._enumerations.values();
    }

    public repairBaseDataFactories(baseDataFactories: DataTypeFactory[]): void {
        this.baseDataFactories = baseDataFactories;
    }

    /**
     * the factories this one falls back to for the types it does not define itself.
     *
     * Exposed so that a caller about to discard a factory can tell whether another one still
     * depends on it - see `ExtraDataTypeManager.unregisterDataTypeFactory`.
     */
    public getBaseDataFactories(): readonly DataTypeFactory[] {
        return this.baseDataFactories;
    }

    /**
     * Returns the first value `pick` finds in this factory or, depth first and in order, in the
     * factories it falls back to. Each factory is visited once: the fallbacks of the factories of a
     * server form a graph in which every factory can be reached through many paths (each one may
     * fall back to all the factories built before it), and following every path made a lookup that
     * finds nothing take exponential time.
     */
    private _findInChain<T>(pick: (factory: DataTypeFactory) => T | undefined): T | undefined {
        const visited = new Set<DataTypeFactory>();
        const visit = (factory: DataTypeFactory): T | undefined => {
            if (visited.has(factory)) {
                return undefined;
            }
            visited.add(factory);
            const found = pick(factory);
            if (found !== undefined) {
                return found;
            }
            for (const base of factory.baseDataFactories) {
                const foundInBase = visit(base);
                if (foundInBase !== undefined) {
                    return foundInBase;
                }
            }
            return undefined;
        };
        return visit(this);
    }

    public hasBuiltInType(name: string): boolean {
        return hasBuiltInType(name);
    }

    public getBuiltInType(name: string): CommonInterface {
        return getBuiltInType(name);
    }

    public getBuiltInTypeByDataType(nodeId: NodeId): CommonInterface {
        return getBuiltInType(DataTypeIds[nodeId.value as number]);
    }

    // -----------------------------
    // EnumerationDefinitionSchema
    public registerEnumeration(enumeration: EnumerationDefinitionSchema): void {
        if (this._enumerations.has(enumeration.name)) {
            throw new Error(`enumeration ${enumeration.name}  has already been registered`);
        }
        this._enumerations.set(enumeration.name, enumeration);
    }

    public hasEnumeration(enumName: string): boolean {
        if (this._findInChain((factory) => factory._enumerations.get(enumName))) {
            return true;
        }
        return hasBuiltInEnumeration(enumName);
    }

    public getEnumeration(enumName: string): EnumerationDefinitionSchema | null {
        return this._findInChain((factory) => factory._enumerations.get(enumName)) || getBuiltInEnumeration(enumName);
    }
    //  ----------------------------

    public findStructureInfoForDataType(dataTypeNodeId: NodeId): StructureInfo {
        const structureInfo = this.getStructureInfoForDataType(dataTypeNodeId);
        if (structureInfo) {
            return structureInfo;
        }
        this.getStructureInfoForDataType(dataTypeNodeId);
        throw new Error(`Cannot find StructureType constructor for dataType ${dataTypeNodeId.toString()}`);
    }
    public getStructureInfoForDataType(dataTypeNodeId: NodeId): StructureInfo | null {
        const key = dataTypeNodeId.toString();
        return this._findInChain((factory) => factory._structureInfoByDataTypeMap.get(key)) || null;
    }
    // ----------------------------------------------------------------------------------------------------
    // Access by typeName
    // ----------------------------------------------------------------------------------------------------
    public structuredTypesNames(): IterableIterator<string> {
        return this._structureInfoByName.keys();
    }
    public enumerations(): IterableIterator<string> {
        return this._enumerations.keys();
    }

    public getStructureInfoByTypeName(typeName: string): StructureInfo {
        const structureInfo = this._findInChain((factory) => factory._structureInfoByName.get(typeName));
        if (structureInfo) {
            return structureInfo;
        }
        /* c8 ignore start */
        if (doDebug) {
            debugLog([...this.structuredTypesNames()].join(" "));
        }
        /* c8 ignore stop */
        /* c8 ignore next */
        throw new Error(`Cannot find StructureType constructor for ${typeName} - it may be abstract, or it could be a basic type`);
    }

    public hasStructureByTypeName(typeName: string): boolean {
        return this._findInChain((factory) => factory._structureInfoByName.get(typeName)) !== undefined;
    }

    public getStructuredTypeSchema(typeName: string): IStructuredTypeSchema {
        const structureInfo = this.getStructureInfoByTypeName(typeName);
        return structureInfo.schema;
    }

    /* c8 ignore start */
    public dump(): void {
        warningLog(" dumping registered factories");
        warningLog(" Factory ", [...this.structuredTypesNames()].sort().join(", "));
        warningLog(" done");
    }
    /* c8 ignore stop */

    public registerAbstractStructure(dataTypeNodeId: NodeId, className: string, schema: IStructuredTypeSchema) {
        schema.isAbstract = true;
        this._registerFactory(dataTypeNodeId, className, null, schema);
    }

    public registerClassDefinition(dataTypeNodeId: NodeId, className: string, classConstructor: ConstructorFuncWithSchema): void {
        this._registerFactory(dataTypeNodeId, className, classConstructor, classConstructor.schema);

        if (classConstructor.schema.isAbstract) {
            return;
        }

        if (classConstructor.encodingDefaultBinary && classConstructor.encodingDefaultBinary.value !== 0) {
            this.associateWithBinaryEncoding(className, classConstructor.encodingDefaultBinary);
        } else {
            // for instance in DI FetchResultDataType should be abstract but is not
            // this is valid as long as the class is not instantiated directly but only
            // used inside another class.
            // xx warningLog("warning ", dataTypeNodeId.toString(), "name=", className, " does not have binary encoding");
        }
    }

    // ----------------------------------------------------------------------------------------------------
    // Access by binaryEncodingNodeId
    // ----------------------------------------------------------------------------------------------------
    public getConstructor(binaryEncodingNodeId: NodeId): ConstructorFunc | null {
        const expandedNodeIdKey = makeExpandedNodeIdKey(binaryEncodingNodeId);
        const structureInfo = this._structureInfoByEncodingMap.get(expandedNodeIdKey);
        if (!structureInfo) return null;
        const Constructor = structureInfo.constructor;
        if (Constructor) {
            return Constructor;
        }
        for (const factory of this.baseDataFactories) {
            const Constructor2 = factory.getConstructor(binaryEncodingNodeId);
            if (Constructor2) {
                return Constructor2;
            }
        }
        /* c8 ignore start */
        doDebug &&
            debugLog(chalk.red("#getConstructor : cannot find constructor for expandedId "), binaryEncodingNodeId.toString());
        /* c8 ignore stop */
        return null;
    }

    public hasConstructor(binaryEncodingNodeId: NodeId): boolean {
        if (!binaryEncodingNodeId) {
            return false;
        }
        verifyExpandedNodeId(binaryEncodingNodeId);

        const expandedNodeIdKey = makeExpandedNodeIdKey(binaryEncodingNodeId);
        // biome-ignore lint/suspicious/noShadowRestrictedNames: local var/param genuinely holds a constructor function
        const constructor = this._structureInfoByEncodingMap.get(expandedNodeIdKey);
        if (constructor) {
            return true;
        }
        for (const factory of this.baseDataFactories) {
            const constructor2 = factory.getConstructor(binaryEncodingNodeId);
            if (constructor2) {
                return true;
            }
        }
        return false;
    }

    public constructObject(binaryEncodingNodeId: NodeId): IBaseUAObject {
        verifyExpandedNodeId(binaryEncodingNodeId);

        const Constructor = this.getConstructor(binaryEncodingNodeId);

        if (!Constructor) {
            /* c8 ignore next */
            doDebug && debugLog(`Cannot find constructor for ${binaryEncodingNodeId.toString()}`);
            throw new Error(`Cannot find constructor for ${binaryEncodingNodeId.toString()}`);
        }
        return new Constructor();
    }

    public associateWithBinaryEncoding(className: string, expandedNodeId: ExpandedNodeId): void {
        const structureInfo = this.getStructureInfoByTypeName(className);
        // if (doDebug) {
        //     debugLog(" associateWithBinaryEncoding ", className, expandedNodeId.toString());
        // }

        verifyExpandedNodeId(expandedNodeId);

        const expandedNodeIdKey = makeExpandedNodeIdKey(expandedNodeId);

        /* c8 ignore start */
        if (this._structureInfoByEncodingMap.has(expandedNodeIdKey)) {
            throw new Error(
                " Class " +
                    className +
                    " with ID " +
                    expandedNodeId +
                    "  already in constructorMap for  " +
                    this._structureInfoByEncodingMap.get(expandedNodeIdKey)?.schema.name
            );
        }
        /* c8 ignore stop */

        this._structureInfoByEncodingMap.set(expandedNodeIdKey, structureInfo);
    }

    public toString(): string {
        const l: string[] = [];
        function write(...args: unknown[]) {
            l.push(util.format.apply(util.format, args));
        }
        dumpDataFactory(this, write);
        return l.join("\n");
    }

    private _registerFactory(
        dataTypeNodeId: NodeId,
        typeName: string,
        // biome-ignore lint/suspicious/noShadowRestrictedNames: local var/param genuinely holds a constructor function
        constructor: ConstructorFuncWithSchema | null,
        schema: IStructuredTypeSchema
    ): void {
        /* c8 ignore start */
        if (this._structureInfoByName.has(typeName)) {
            warningLog(`target namespace = \`${this.targetNamespace}\``);
            warningLog(`registerFactory  : ${typeName} already registered. dataTypeNodeId=`, dataTypeNodeId.toString());
            return;
        }
        /* c8 ignore stop */
        /* c8 ignore next */
        doDebug && debugLog("registering typeName ", typeName, dataTypeNodeId.toString(), "isAbstract ", schema.isAbstract);
        const structureInfo = { constructor, schema };
        this._structureInfoByName.set(typeName, structureInfo);
        if (dataTypeNodeId.value !== 0) {
            this._structureInfoByDataTypeMap.set(dataTypeNodeId.toString(), structureInfo);
        }
    }
}

function dumpSchema(schema: IStructuredTypeSchema, write: (...args: unknown[]) => void) {
    write("name           ", schema.name);
    write("dataType       ", schema.dataTypeNodeId.toString());
    write("binaryEncoding ", schema.encodingDefaultBinary?.toString());
    for (const f of schema.fields) {
        write("          ", f.name.padEnd(30, " "), !!f.isArray, f.fieldType);
    }
}
function dumpDataFactory(dataFactory: DataTypeFactory, write: (...args: unknown[]) => void) {
    for (const structureTypeName of dataFactory.structuredTypesNames()) {
        const schema = dataFactory.getStructuredTypeSchema(structureTypeName);

        write("structureTypeName =", structureTypeName);

        if (!dataFactory.getStructureInfoForDataType(schema.dataTypeNodeId)) {
            write(`  ( No constructor for ${schema.name}  ${schema.dataTypeNodeId.toString()}`);
        }
        if (!schema.encodingDefaultBinary) {
            write(" (Schema has no encoding defaultBinary )");
        } else {
            if (dataFactory.hasConstructor(schema.encodingDefaultBinary)) {
                write("ERROR: cannot find constructor for encodingDefaultBinary");
                write("schema             name:", schema.name, "(abstract=", schema.isAbstract, ")");
                write("        dataType NodeId:", schema.dataTypeNodeId.toString());
                write("encoding Default Binary:", schema.encodingDefaultBinary ? schema.encodingDefaultBinary.toString() : " ");
                write("encoding Default Xml   :", schema.encodingDefaultXml ? schema.encodingDefaultXml.toString() : " ");
                // return;
                // throw new Error("Not  in Binary Encoding Map!!!!!  " + schema.encodingDefaultBinary);
            }
        }
        dumpSchema(schema, write);
    }
}

function verifyExpandedNodeId(expandedNodeId: NodeId): boolean {
    /* c8 ignore start */
    if (expandedNodeId.value instanceof Buffer) {
        throw new Error("getConstructor not implemented for opaque nodeid");
    }
    /* c8 ignore stop */
    return true;
}

function makeExpandedNodeIdKey(expandedNodeId: NodeId): string {
    return expandedNodeId.toString();
}

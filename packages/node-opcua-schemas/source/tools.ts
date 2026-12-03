import { make_errorLog } from "node-opcua-debug";
import {
    type ConstructorFuncWithSchema,
    type DataTypeFactory,
    FieldCategory,
    getBuiltInType,
    hasBuiltInType,
    type IStructuredTypeSchema,
    StructuredTypeSchema
} from "node-opcua-factory";
import { ExpandedNodeId } from "node-opcua-nodeid";

import { createDynamicObjectConstructor } from "./dynamic_extension_object.js";
import type { InternalTypeDictionary, MapDataTypeAndEncodingIdProvider, StructureTypeRaw } from "./parse_binary_xsd.js";

const errorLog = make_errorLog("tools");
const _doDebug = false; // process.env.DEBUG && process.env.DEBUG.includes("node-opcua-schemas");

function _removeNamespacePart(str?: string): string {
    if (!str) {
        return str || "";
    }
    const data = str.split(":");
    return data.length > 1 ? data[1] : str;
}

function _getNamespacePart(str: string): string {
    return str.split(":")[0];
}

function _adjustFieldTypeName(fieldTypeName: string): string {
    // special cases
    if (fieldTypeName === "UAString" || fieldTypeName === "CharArray") {
        fieldTypeName = "String";
    }
    if (fieldTypeName === "UABoolean") {
        fieldTypeName = "Boolean";
    }

    return fieldTypeName;
}

export function getOrCreateStructuredTypeSchema(
    name: string,
    typeDictionary: InternalTypeDictionary,
    dataTypeFactory: DataTypeFactory,
    idProvider: MapDataTypeAndEncodingIdProvider
): IStructuredTypeSchema {
    function _getOrCreateStructuredTypeSchema(_name: string): IStructuredTypeSchema {
        if (dataTypeFactory.hasStructureByTypeName(_name)) {
            return dataTypeFactory.getStructuredTypeSchema(_name);
        }
        if (dataTypeFactory.hasEnumeration(_name)) {
            return dataTypeFactory.getEnumeration(_name) as unknown as IStructuredTypeSchema;
        }
        if (dataTypeFactory.hasBuiltInType(_name)) {
            return dataTypeFactory.getBuiltInType(_name) as unknown as IStructuredTypeSchema;
        }
        // construct it !
        const structuredType = typeDictionary.getStructuredTypesRawByName(_name);
        if (!structuredType) {
            throw new Error(`Cannot find structuredType ${_name}`);
        }

        structuredType.baseType = _removeNamespacePart(structuredType.baseType);
        structuredType.baseType = structuredType.baseType ? structuredType.baseType : "ExtensionObject";

        const baseSchema = typeDictionary.getStructuredTypesRawByName(structuredType.baseType);

        // remove redundant fields
        // Note: Some files do not have SourceType property and may be replicated here,
        //       but they belong to the base class and shall be removed.
        //       For instance, DataTypeSchemaHeader => UABinaryFileDataType
        if (baseSchema?.fields && baseSchema.name !== "ExtensionObject") {
            structuredType.fields = structuredType.fields.filter((field) => {
                const name = field.name;
                const index = baseSchema.fields.findIndex((f) => f.name === name);

                /* c8 ignore start */
                if (index >= 0) {
                    errorLog(
                        "Warning : find duplicated field from base structure : field name ",
                        name,
                        "baseSchema = ",
                        baseSchema.name,
                        "schema =",
                        structuredType.name
                    );
                }
                /* c8 ignore stop */
                return index < 0;
            });
        }
        // an own "constructor" data property would shadow the class on every instance, and
        // clone() and the sub-type checks reach the class through it
        if (structuredType.fields.some((field) => field.name === "constructor")) {
            throw new Error(`Unsupported structure field name: constructor (in ${structuredType.name})`);
        }
        applyOnFields(structuredType);
        const schema = new StructuredTypeSchema({
            ...structuredType,
            dataTypeFactory
        });
        const ids = idProvider.getDataTypeAndEncodingId(schema.name);
        if (!ids) {
            // This may happen if the type is abstract or if the type refers to an internal ExtensionObject
            // that can only exist inside another extension object. This Type of extension object cannot
            // be instantiated as a standalone object and does not have encoding nodeIds...
            // the constructor is created for its side effect of registering the dynamic class
            createDynamicObjectConstructor(schema, dataTypeFactory);
            return schema;
        }
        schema.dataTypeNodeId = ids.dataTypeNodeId;
        if (schema.dataTypeNodeId.namespace === 0 && schema.dataTypeNodeId.value === 0) {
            // this extension object is from namespace 0  may exist already in the dataTypeFactory
            const existing = dataTypeFactory.hasStructureByTypeName(schema.name);
            if (existing) {
                return schema;
            }
        }
        schema.encodingDefaultXml = ExpandedNodeId.fromNodeId(ids.xmlEncodingNodeId);
        schema.encodingDefaultJson = ExpandedNodeId.fromNodeId(ids.jsonEncodingNodeId);
        schema.encodingDefaultBinary = ExpandedNodeId.fromNodeId(ids.binaryEncodingNodeId);

        // note: it is valid to have consructed element that have no encoding
        //       when those elements are abstract or only used internaly
        const Constructor = createDynamicObjectConstructor(schema, dataTypeFactory) as unknown as ConstructorFuncWithSchema;
        Constructor.encodingDefaultBinary = schema.encodingDefaultBinary;
        Constructor.encodingDefaultXml = schema.encodingDefaultXml;
        Constructor.encodingDefaultJson = schema.encodingDefaultJson;
        return schema;

        function applyOnFields(structuredType: StructureTypeRaw) {
            for (const field of structuredType.fields) {
                const fieldType = field.fieldType;
                if (!field.schema) {
                    const prefix = _getNamespacePart(fieldType);
                    const fieldTypeName = _adjustFieldTypeName(_removeNamespacePart(fieldType));

                    switch (prefix) {
                        case "ua":
                            field.fieldType = fieldTypeName;
                            if (hasBuiltInType(fieldTypeName)) {
                                field.category = FieldCategory.basic;
                                field.schema = getBuiltInType(fieldTypeName);
                            } else if (dataTypeFactory.hasStructureByTypeName(fieldTypeName)) {
                                field.category = FieldCategory.complex;
                                field.schema = dataTypeFactory.getStructuredTypeSchema(fieldTypeName);
                            } else {
                                field.category = FieldCategory.basic;
                                // try in this
                                field.schema = _getOrCreateStructuredTypeSchema(fieldTypeName);
                                /* c8 ignore start */
                                if (!field.schema) {
                                    errorLog(
                                        "What should I do ??",
                                        fieldTypeName,
                                        " ",
                                        dataTypeFactory.hasStructureByTypeName(fieldTypeName)
                                    );
                                    /* c8 ignore stop */
                                } else {
                                    if (hasBuiltInType(fieldTypeName)) {
                                        field.category = FieldCategory.basic;
                                    } else {
                                        field.category = FieldCategory.complex;
                                    }
                                }
                            }
                            break;
                        case "opc":
                            if ((fieldTypeName === "UAString" || fieldTypeName === "String") && field.name === "IndexRange") {
                                field.fieldType = "NumericRange";
                            } else {
                                field.fieldType = fieldTypeName;
                            }
                            if (!hasBuiltInType(fieldTypeName)) {
                                throw new Error(`Unknown basic type ${fieldTypeName}`);
                            }
                            field.category = FieldCategory.basic;
                            break;
                        default:
                            field.fieldType = fieldTypeName;
                            if (dataTypeFactory.hasEnumeration(fieldTypeName)) {
                                field.category = FieldCategory.enumeration;
                                const enumeratedType = dataTypeFactory.getEnumeration(fieldTypeName);
                                field.schema = enumeratedType || undefined;
                            } else if (dataTypeFactory.hasStructureByTypeName(fieldTypeName)) {
                                field.category = FieldCategory.complex;
                                const schema1 = dataTypeFactory.getStructuredTypeSchema(fieldTypeName);
                                field.schema = schema1;
                            }
                            break;
                    }
                }
            }
        }
    }
    return _getOrCreateStructuredTypeSchema(name);
}

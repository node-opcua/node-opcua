import { make_warningLog } from "node-opcua-debug";
import type { ExtensionObject } from "node-opcua-extension-object";
import { type INodeId, NodeId, NodeIdType } from "node-opcua-nodeid";
import { EnumDefinition, StructureDefinition, type StructureField } from "node-opcua-types";
import { lowerFirstLetter, setOwnProperty } from "node-opcua-utils";
import { DataType, VariantArrayType, type VariantOptions } from "node-opcua-variant";
import {
    type IReaderState,
    ReaderState,
    type ReaderStateParser,
    type ReaderStateParserLike,
    type Xml2Json,
    type XmlAttributes
} from "node-opcua-xml2json";
import { decodeHeldStructures } from "./held_values.js";
import { makeBuiltInTypeReader, textReader } from "./parsers/built_in_type_parsers.js";
import { makeDimensionsReader, makeVariantElementReader, matchesDimensions } from "./parsers/variant_parser.js";

const warningLog = make_warningLog("make_xml_extension_object_parser");

function clamp(value: number, minValue: number, maxValue: number) {
    if (value < minValue) {
        warningLog(`invalid value range : ${value} < ${minValue} but should be [${minValue} , ${maxValue}]`);
        return minValue;
    }
    if (value > maxValue) {
        warningLog(`invalid value range : ${value} > ${maxValue} but should be [${minValue} , ${maxValue}]`);
        return maxValue;
    }
    return value;
}

// generic loose parser-state shape used by the Xml2Json engine: `this` here is a
// dynamically-populated reader state whose fields (value/parent/text/...) vary by parser,
// see the `this: any` justification in ReaderStateParserLike itself (node-opcua-xml2json).
interface AnyParserState extends ReaderStateParserLike {
    value: unknown;
    parent: AnyParserState;
    text: string;
    name?: string;
    parser: Record<string, AnyParserState>;
}

/** the integers whose field is forced into the range of its type */
const integerRanges: Partial<Record<DataType, [number, number]>> = {
    [DataType.SByte]: [-128, 127],
    [DataType.Byte]: [0, 255],
    [DataType.Int16]: [-32768, 32767],
    [DataType.UInt16]: [0, 65535],
    [DataType.Int32]: [-2147483648, 2147483647],
    [DataType.UInt32]: [0, 4294967295]
};

export interface TypeInfo1 {
    name: string;
    definition: StructureDefinition;
}
export interface TypeInfo2 {
    name: string;
    definition: EnumDefinition;
}
export interface TypeInfo3 {
    name: string;
    definition: { dataType: DataType };
}
export type TypeInfo = TypeInfo1 | TypeInfo2 | TypeInfo3;

export interface DefinitionMap2 {
    findDefinition(dataTypeNodeId: NodeId): TypeInfo;
    /** the levels around the structure being decoded, 0 when not given */
    depth?: number;
    /** decodes the XML body of an extension object met inside a value, when the map can */
    decodeExtensionObject?(
        encodingNodeId: NodeId,
        bodyXML: string,
        translateNodeId: (nodeId: string) => NodeId,
        depth: number
    ): ExtensionObject | null;
}

/** the reader of a field that holds a Variant or a DataValue, with the structures held in turn decoded */
function makeHoldingFieldReader(
    dataType: DataType.Variant | DataType.DataValue,
    definitionMap: DefinitionMap2,
    translateNodeId: (nodeId: string) => NodeId
): ReaderStateParserLike {
    const depth = definitionMap.depth ?? 0;
    const reader =
        dataType === DataType.Variant
            ? makeVariantElementReader(translateNodeId, depth + 1)
            : makeBuiltInTypeReader("DataValue", translateNodeId, depth);
    return {
        ...reader,
        finish(this: AnyParserState) {
            reader?.finish?.call(this);
            const held: VariantOptions = { dataType, arrayType: VariantArrayType.Scalar, value: this.value };
            this.value = decodeHeldStructures(
                held,
                ({ typeId, bodyXML }, heldDepth) =>
                    definitionMap.decodeExtensionObject?.(typeId, bodyXML, translateNodeId, heldDepth) ?? null,
                depth
            ).value;
        }
    };
}

/**
 * a structure is copied, for its reader serves every element of its type, and an id is given as the
 * plain object it has always been here; any other instance is new for each element, and kept
 */
function _clone(a: unknown): unknown {
    const isPojo = !!a && typeof a === "object" && (Object.getPrototypeOf(a) ?? Object.prototype) === Object.prototype;
    return isPojo || a instanceof NodeId ? { ...a } : a;
}

/** the reader of a built-in type */
function basicTypeReader(
    dataType: DataType,
    definitionMap: DefinitionMap2,
    translateNodeId: (nodeId: string) => NodeId
): ReaderStateParserLike | undefined {
    const range = integerRanges[dataType];
    if (range) {
        return textReader((text) => clamp(parseInt(text, 10), ...range));
    }
    if (dataType === DataType.Variant || dataType === DataType.DataValue) {
        return makeHoldingFieldReader(dataType, definitionMap, translateNodeId);
    }
    return makeBuiltInTypeReader(DataType[dataType], translateNodeId, definitionMap.depth ?? 0);
}

interface TypeReader {
    /** the name of the data type, which names the elements of an array */
    name: string;
    reader: ReaderStateParserLike | undefined;
    /** the built-in type that a simple data type derives from: Types.xsd names the elements after it */
    builtInName?: string;
}

/**
 * the reader of a field whose value is an array, or a matrix: the elements one after the other,
 * within <Elements> and after <Dimensions> when the document gives them. In memory both are one flat array.
 */
function makeArrayFieldReader(fieldName: string, { name, reader, builtInName }: TypeReader): ReaderStateParserLike {
    type State = AnyParserState & { dimensions?: number[] };
    const parser: Record<string, ReaderStateParserLike> = {};
    for (const elementName of ["Dimensions", builtInName, name]) {
        if (elementName) {
            const isDimensions = elementName === "Dimensions" && name !== elementName;
            setOwnProperty(parser, elementName, isDimensions ? makeDimensionsReader() : (reader as ReaderStateParserLike));
        }
    }
    return {
        init(this: State) {
            this.value = [];
            this.dimensions = undefined;
        },
        parser,
        endElement(this: State, element: string) {
            const value = this.parser[element]?.value;
            if (element === "Dimensions" && name !== element) {
                this.dimensions = value as number[];
            } else {
                (this.value as unknown[]).push(_clone(value));
            }
        },
        finish(this: State) {
            const elements = this.value as unknown[];
            this.value = undefined;
            this.parent.value = this.parent.value || Object.create(null);
            if (this.dimensions && !matchesDimensions(this.dimensions, elements.length)) {
                warningLog(
                    `ignoring the field ${fieldName}: ${elements.length} elements with the dimensions [${this.dimensions.join(",")}]`
                );
                return;
            }
            setOwnProperty(this.parent.value as Record<string, unknown>, lowerFirstLetter(fieldName), elements);
        }
    };
}

function makeFieldReader(field: StructureField, typeReader: TypeReader): ReaderStateParserLike {
    const fieldName = field.name || "";
    // any other rank is not one a field may have, and is a scalar in memory
    if (field.valueRank >= 1) {
        return makeArrayFieldReader(fieldName, typeReader);
    }
    const fieldParser = typeReader.reader;
    return {
        ...fieldParser,
        finish(this: AnyParserState) {
            fieldParser?.finish?.call(this);
            this.parent.value = this.parent.value || Object.create(null);
            setOwnProperty(this.parent.value as Record<string, unknown>, lowerFirstLetter(fieldName), _clone(this.value));
        }
    };
}

function _makeTypeReader(
    dataTypeNodeId1: NodeId,
    definitionMap: DefinitionMap2,
    readerMap: Map<string, ReaderStateParserLike>,
    translateNodeId: (nodeId: string) => NodeId
): TypeReader {
    const n = dataTypeNodeId1 as INodeId;

    if (n.namespace === 0 && n.identifierType === NodeIdType.NUMERIC && n.value < DataType.ExtensionObject) {
        const name = DataType[n.value as number] as string;
        return { name, reader: basicTypeReader(n.value as DataType, definitionMap, translateNodeId) };
    }

    const { name, definition } = definitionMap.findDefinition(n);

    const dataTypeName = name;

    let reader: ReaderStateParserLike | undefined = readerMap.get(dataTypeName);

    if (reader) {
        return { name, reader };
    }

    reader = {
        init(this: AnyParserState) {
            // the same reader instance is used for every element of that data type: the value must be
            // reset here, or the element being read would inherit the fields of the previously read one
            // ( or of the enclosing one, when the structure refers to itself ).
            this.value = undefined;
        },
        finish(this: AnyParserState) {
            // an element without any field is a structure all the same
            this.value = this.value ?? Object.create(null);
        },
        parser: {
            /** empty  */
        }
    };
    // `reader.parser` is guaranteed defined: it was just set as a literal above, and the
    // ReaderStateParserLike interface only declares it optional for other unrelated call sites.
    const readerParser = reader.parser;
    if (!readerParser) {
        throw new Error("internal error: reader.parser must be defined");
    }

    if (definition instanceof StructureDefinition) {
        // the reader must be registered *before* its fields are explored: a structure may refer to
        // itself, directly or through one of its fields, and the recursion below would never end.
        // `reader` and `reader.parser` keep their identity while being filled, so a nested reference
        // that picks the reader up from the map ends up pointing at the completed reader.
        readerMap.set(dataTypeName, reader);

        for (const field of definition.fields || []) {
            const typeReader = _makeTypeReader(field.dataType, definitionMap, readerMap, translateNodeId);
            if (!typeReader.reader) {
                // the other fields are read all the same
                warningLog(
                    `cannot read the field ${field.name} of ${name}: no reader for ${field.dataType.toString()} ${typeReader.name}`
                );
                continue;
            }
            setOwnProperty(readerParser, field.name || "", makeFieldReader(field, typeReader));
        }
        return { name, reader };
    } else if (definition instanceof EnumDefinition) {
        const turnToInt = (value: string) => {
            // Green_100
            return parseInt(value.split("_")[1], 10);
        };
        return {
            name,
            reader: {
                finish(this: AnyParserState) {
                    this.value = turnToInt(this.text);
                }
            }
        };
    } else {
        // basic datatype
        const { dataType } = definition;
        return { name, reader: basicTypeReader(dataType, definitionMap, translateNodeId), builtInName: DataType[dataType] };
    }
}

export function makeXmlExtensionObjectReader(
    dataTypeNodeId: NodeId,
    definitionMap: DefinitionMap2,
    readerMap: Map<string, ReaderStateParserLike>,
    translateNodeId: (nodeId: string) => NodeId
): ReaderState {
    const { name, definition } = definitionMap.findDefinition(dataTypeNodeId);

    /* c8 ignore start */
    if (!(definition instanceof StructureDefinition)) {
        throw new Error("Expecting StructureDefinition");
    }
    /* c8 ignore stop */
    //
    interface Reader1State extends IReaderState {
        _pojo?: unknown;
        parser: Record<string, AnyParserState>;
    }
    const reader1 = {
        parser: {} as Record<string, AnyParserState>,
        endElement(this: Reader1State) {
            this._pojo = this.parser[name].value;
        }
    };
    const { reader } = _makeTypeReader(dataTypeNodeId, definitionMap, readerMap, translateNodeId);
    const reader1Parser = reader1.parser;
    if (!reader1Parser) {
        throw new Error("internal error: reader1.parser must be defined");
    }
    setOwnProperty(reader1Parser, name, reader as unknown as AnyParserState);

    return new ReaderState(reader1 as unknown as ReaderStateParser);
}

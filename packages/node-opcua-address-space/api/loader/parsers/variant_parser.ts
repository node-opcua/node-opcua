import { DataType } from "node-opcua-basic-types";
import { make_warningLog } from "node-opcua-debug";
import type { NodeId } from "node-opcua-nodeid";
import { VariantArrayType, type VariantOptions } from "node-opcua-variant";
import type { ReaderStateParserLike } from "node-opcua-xml2json";
import { MAX_NESTED_VALUES } from "../held_values.js";
import { childOnDemand, makeBuiltInTypeReader, textReader, tooDeepReader, type ValueState } from "./built_in_type_parsers.js";

const warningLog = make_warningLog("variant_parser");

// names some documents use for two of the built-in types
const synonyms: Record<string, string> = { Int8: "SByte", UInt8: "Byte" };

type ElementReaderOf = (elementName: string) => ReaderStateParserLike | undefined;
type SetValue = (data: VariantOptions) => void;

const dataTypeOf = (elementName: string): DataType =>
    DataType[(synonyms[elementName] ?? elementName) as keyof typeof DataType] as DataType;

function makeScalarReader(elementName: string, element: ReaderStateParserLike, setValue: SetValue): ReaderStateParserLike {
    return {
        ...element,
        finish(this: ValueState) {
            element.finish?.call(this);
            if (this.value !== undefined) {
                setValue({ dataType: dataTypeOf(elementName), arrayType: VariantArrayType.Scalar, value: this.value });
            }
        }
    };
}

interface ListState extends ValueState {
    elements: unknown[];
    parser: Record<string, ValueState>;
}

function makeListReader(elementName: string, element: ReaderStateParserLike, setValue: SetValue): ReaderStateParserLike {
    const dataType = dataTypeOf(elementName);
    return {
        init(this: ListState) {
            this.elements = [];
        },
        parser: { [elementName]: element },
        endElement(this: ListState) {
            const value = this.parser[elementName].value;
            // a structure without a body is no element of the array
            if (value === undefined && dataType === DataType.ExtensionObject) return;
            this.elements.push(value ?? null);
        },
        finish(this: ListState) {
            setValue({ dataType, arrayType: VariantArrayType.Array, value: this.elements });
        }
    };
}

/** <Dimensions><Int32>2</Int32><Int32>3</Int32></Dimensions> */
export function makeDimensionsReader(): ReaderStateParserLike {
    const dimension = textReader((text) => parseInt(text, 10));
    return {
        init(this: ValueState) {
            this.value = [];
        },
        // Part 6 has Int32 here, some writers UInt32
        parser: { Int32: dimension, UInt32: dimension },
        endElement(this: ListState, elementName: string) {
            (this.value as unknown[]).push(this.parser[elementName].value);
        }
    };
}

/** whether an array of `length` elements fills a matrix of these dimensions, all greater than zero */
export function matchesDimensions(dimensions: number[], length: number): boolean {
    return dimensions.length > 0 && dimensions.every((d) => d > 0) && dimensions.reduce((n, d) => n * d, 1) === length;
}

/**
 * <Matrix><Dimensions>...</Dimensions><Elements><Int32>1</Int32>...</Elements></Matrix>, see OPC UA
 * part 6, 5.3.1.17. Types.xsd names the second element Value: any wrapper of the elements will do.
 */
function makeMatrixReader(readerOf: ElementReaderOf, setValue: SetValue): ReaderStateParserLike {
    type State = ListState & { dimensions: number[]; elementNames: Set<string> };
    return {
        init(this: State) {
            this.dimensions = [];
            this.elements = [];
            this.elementNames = new Set();
        },
        startElement: childOnDemand(readerOf),
        parser: { Dimensions: makeDimensionsReader() },
        endElement(this: State, elementName: string) {
            const value = this.parser[elementName].value;
            if (elementName === "Dimensions") {
                this.dimensions = value as number[];
                return;
            }
            this.elementNames.add(elementName);
            this.elements.push(value ?? null);
        },
        finish(this: State) {
            const { dimensions, elements, elementNames } = this;
            if (elementNames.size !== 1 || !matchesDimensions(dimensions, elements.length)) {
                warningLog(
                    `ignoring a Matrix of ${elements.length} elements (${[...elementNames].join(", ")}) with the dimensions [${dimensions.join(",")}]`
                );
                return;
            }
            const [elementName] = elementNames;
            setValue({ dataType: dataTypeOf(elementName), arrayType: VariantArrayType.Matrix, dimensions, value: elements });
        }
    };
}

/**
 * the reader of a `<Value>` element: `setValue` receives the value as `VariantOptions`, with the
 * ids it holds resolved through `translateNodeId`; an extension object the reader cannot decode
 * on the spot is left in the value as an XmlExtensionObjectFragment, for the consumer of the
 * record to decode once the data types are known. `depth` counts the levels around the value.
 */
export function makeVariantReader<T extends ReaderStateParserLike>(
    setValue: (self: T, data: VariantOptions) => void,
    translateNodeId: (nodeId: string) => NodeId,
    depth = 0
): ReaderStateParserLike {
    if (depth > MAX_NESTED_VALUES) {
        return tooDeepReader();
    }
    let self: T;
    const setValue2 = (data: VariantOptions) => setValue(self, data);
    const readerOf: ElementReaderOf = (elementName) =>
        makeBuiltInTypeReader(synonyms[elementName] ?? elementName, translateNodeId, depth);
    return {
        init(this: ReaderStateParserLike) {
            self = this as T;
        },
        startElement: childOnDemand((name) => {
            if (name === "Matrix") {
                return makeMatrixReader(readerOf, setValue2);
            }
            const isList = name.startsWith("ListOf");
            const elementName = isList ? name.slice("ListOf".length) : name;
            const element = readerOf(elementName);
            return element && (isList ? makeListReader : makeScalarReader)(elementName, element, setValue2);
        }),
        parser: {}
    };
}

/** the reader of a Variant that a value or a structure holds: its options end up in the state's `value` */
export function makeVariantElementReader(translateNodeId: (nodeId: string) => NodeId, depth: number): ReaderStateParserLike {
    const reader = makeVariantReader<ReaderStateParserLike & ValueState>(
        (self, data) => {
            self.value = data;
        },
        translateNodeId,
        depth
    );
    return {
        ...reader,
        init(this: ValueState, ...args) {
            reader.init?.call(this, ...args);
            this.value = { dataType: DataType.Null };
        }
    };
}

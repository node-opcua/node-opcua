import { coerceBoolean, coerceInt64, coerceUInt64, emptyGuid } from "node-opcua-basic-types";
import { DiagnosticInfo, type DiagnosticInfoOptions } from "node-opcua-data-model";
import { make_warningLog } from "node-opcua-debug";
import { ExpandedNodeId, NodeId, resolveNodeId } from "node-opcua-nodeid";
import { coerceStatusCode } from "node-opcua-status-code";
import { setOwnProperty } from "node-opcua-utils";
import {
    InternalFragmentClonerReaderState,
    ReaderState,
    type ReaderStateParserLike,
    type Xml2Json,
    type XmlAttributes
} from "node-opcua-xml2json";
import { MAX_NESTED_VALUES } from "../held_values.js";
import { makeDataValueParser } from "./data_value_parser.js";
import { parseExpandedNodeId } from "./expanded_node_id.js";
import { makeExtensionObjectReader } from "./extension_object_parser.js";
import { localizedText_parser } from "./localized_text_parser.js";
import { makeQualifiedNameParser } from "./qualified_name_parser.js";
import { makeVariantElementReader } from "./variant_parser.js";

const warningLog = make_warningLog("built_in_type_parsers");

export type TranslateNodeId = (nodeId: string) => NodeId;

/** what the reader of an element works on: `value` is what it leaves behind */
export interface ValueState {
    value: unknown;
    name: string;
    text: string;
    parent: ValueState;
}

/**
 * the reader of a value given as text, directly or in the one child element its type has
 * (`Identifier`, `String`, `Code`): an element without a reader of its own is read through.
 * Text that cannot be parsed is reported and leaves no value.
 */
export function textReader(parse: (text: string) => unknown): ReaderStateParserLike {
    return {
        init(this: ValueState) {
            this.value = undefined;
        },
        finish(this: ValueState) {
            try {
                this.value = parse(this.text);
            } catch (err) {
                warningLog(`cannot read the value of <${this.name}>: ${(err as Error).message}`);
            }
        }
    };
}

/**
 * a `startElement` that builds the reader of a child when a document first needs it: a value may
 * hold a value of its own type, so the readers cannot all be built ahead
 */
export function childOnDemand(readerOf: (elementName: string) => ReaderStateParserLike | undefined) {
    return function startElement(this: ReaderState, elementName: string): void {
        if (this.parser[elementName]) return;
        const reader = readerOf(elementName);
        if (reader) {
            setOwnProperty(this.parser, elementName, new ReaderState(reader));
        }
    };
}

/** the reader of what is nested too deep: it reports it and reads nothing */
export function tooDeepReader(): ReaderStateParserLike {
    return {
        init(this: ValueState) {
            this.value = undefined;
            warningLog(`a value nested more than ${MAX_NESTED_VALUES} levels deep is ignored`);
        }
    };
}

function parseInteger(text: string): number {
    const value = parseInt(text, 10);
    if (Number.isNaN(value)) throw new Error(`not an integer: "${text}"`);
    return value;
}

/** an invalid date is left as one rather than as null: the document said something, and said it badly */
const parseDateTime = (text: string) => (text ? new Date(text) : null);

const parseStatusCode = (text: string) => coerceStatusCode(text ? parseInteger(text) : 0);

// element name, field of DiagnosticInfo, reader of its content
const diagnosticInfoFields: [string, keyof DiagnosticInfoOptions, (text: string) => unknown][] = [
    ["SymbolicId", "symbolicId", parseInteger],
    ["NamespaceUri", "namespaceURI", parseInteger],
    ["Locale", "locale", parseInteger],
    ["LocalizedText", "localizedText", parseInteger],
    ["AdditionalInfo", "additionalInfo", (text) => text],
    ["InnerStatusCode", "innerStatusCode", parseStatusCode]
];

/** <DiagnosticInfo><SymbolicId>1</SymbolicId>...<InnerDiagnosticInfo>...</InnerDiagnosticInfo></DiagnosticInfo> */
function makeDiagnosticInfoReader(depth: number): ReaderStateParserLike {
    if (depth >= MAX_NESTED_VALUES) {
        return tooDeepReader();
    }
    type State = ValueState & { fields: DiagnosticInfoOptions };
    const field = (name: keyof DiagnosticInfoOptions, reader: ReaderStateParserLike): ReaderStateParserLike => ({
        ...reader,
        finish(this: ValueState) {
            reader.finish?.call(this);
            setOwnProperty((this.parent as State).fields as Record<string, unknown>, name, this.value);
        }
    });
    const parser: Record<string, ReaderStateParserLike> = {};
    for (const [elementName, name, parse] of diagnosticInfoFields) {
        setOwnProperty(parser, elementName, field(name, textReader(parse)));
    }
    return {
        init(this: State) {
            this.fields = {};
        },
        startElement: childOnDemand((elementName) =>
            elementName === "InnerDiagnosticInfo" ? field("innerDiagnosticInfo", makeDiagnosticInfoReader(depth + 1)) : undefined
        ),
        parser,
        finish(this: State) {
            this.value = new DiagnosticInfo(this.fields);
        }
    };
}

/** the text of an XmlElement, which is how it is written here, or the elements it contains, as Types.xsd has it */
function makeXmlElementReader(): ReaderStateParserLike {
    type State = ValueState & { engine: Xml2Json; children: InternalFragmentClonerReaderState[] };
    return {
        init(this: State) {
            this.children = [];
        },
        startElement(this: State, elementName: string, attrs: XmlAttributes, qualifiedName?: string) {
            const child = new InternalFragmentClonerReaderState();
            this.children.push(child);
            this.engine._promote(child, this.engine.currentLevel, qualifiedName ?? elementName, attrs);
        },
        finish(this: State) {
            this.value = this.children.length ? this.children.map((child) => child.value).join("") : this.text;
        }
    };
}

/**
 * the reader of an element named after a built-in type, undefined for any other name. It leaves in
 * its state's `value` the value as a record holds it: options for a Variant or a DataValue, the
 * XML of a structure that is not one of the four decoded on the spot. `depth` counts the levels
 * around the Variant, or the structure, that holds the element.
 */
export function makeBuiltInTypeReader(
    name: string,
    translateNodeId: TranslateNodeId,
    depth: number
): ReaderStateParserLike | undefined {
    switch (name) {
        case "Boolean":
            return textReader(coerceBoolean);
        case "SByte":
        case "Byte":
        case "Int16":
        case "UInt16":
        case "Int32":
        case "UInt32":
            return textReader(parseInteger);
        case "Int64":
            return textReader(coerceInt64);
        case "UInt64":
            return textReader(coerceUInt64);
        case "Float":
        case "Double":
            return textReader(parseFloat);
        case "String":
            return textReader((text) => text);
        case "DateTime":
            return textReader(parseDateTime);
        case "Guid":
            return textReader((text) => text || emptyGuid);
        case "ByteString":
            return textReader((text) => Buffer.from(text, "base64"));
        case "XmlElement":
            return makeXmlElementReader();
        case "NodeId":
            return textReader((text) => (text ? translateNodeId(resolveNodeId(text).toString()) : NodeId.nullNodeId));
        case "ExpandedNodeId":
            return textReader((text) => (text ? parseExpandedNodeId(text, translateNodeId) : ExpandedNodeId.nullExpandedNodeId));
        case "StatusCode":
            return textReader(parseStatusCode);
        case "QualifiedName":
            return makeQualifiedNameParser(translateNodeId).QualifiedName;
        case "LocalizedText":
            return localizedText_parser.LocalizedText;
        case "ExtensionObject":
            return makeExtensionObjectReader(translateNodeId);
        case "DataValue":
            return makeDataValueParser(translateNodeId, depth);
        case "Variant":
            return makeVariantElementReader(translateNodeId, depth + 1);
        case "DiagnosticInfo":
            return makeDiagnosticInfoReader(depth);
        default:
            return undefined;
    }
}

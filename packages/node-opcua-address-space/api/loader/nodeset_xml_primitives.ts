/**
 * @module node-opcua-address-space
 *
 * The parts of writing a NodeSet2 document that are about XML and nothing else: the namespace
 * prefix bookkeeping an `XmlWriter` carries around, the id and browse-name spellings, and the few
 * `uax:` elements a value is built from.
 *
 * They live here, below the address space, because there are two writers and neither should own
 * them: `impl/nodeset_tools/nodeset_to_xml.ts` writes a live namespace, and
 * `nodeset_records_to_xml.ts` writes a record stream with no address space anywhere in sight. A
 * helper that reached for a node would be usable by only one of them.
 */
import { assert } from "node-opcua-assert";
import { DataType, type Int64, isMinDate, type StatusCode, type UInt64 } from "node-opcua-basic-types";
import { type DiagnosticInfoOptions, type LocalizedText, QualifiedName } from "node-opcua-data-model";
import type { DataValueOptions } from "node-opcua-data-value";
import { make_warningLog } from "node-opcua-debug";
import { type ExpandedNodeId, NodeId } from "node-opcua-nodeid";
import { setOwnProperty } from "node-opcua-utils";
import { VariantArrayType, type VariantOptions } from "node-opcua-variant";
import type { XmlWriter } from "../xml_writer.js";

const warningLog = make_warningLog("nodeset_xml_primitives");

export type XmlNamespaceUri = string;
export type NamespaceUri = string;
export type XmlNs = string;

export const UAX_TYPES_XSD = "http://opcfoundation.org/UA/2008/02/Types.xsd";

/** the `<xmlns:nsN>` a namespace's own types are declared under, derived from its uri */
export function makeTypeXsd(namespaceUri: string): string {
    return `${namespaceUri.replace(/\/$/, "")}/Type.xsd`;
}

interface XmlWriterEx extends XmlWriter {
    map: Record<XmlNamespaceUri, XmlNs>;
    stackMap: Record<XmlNamespaceUri, XmlNs>[];
    namespaceArray: NamespaceUri[];
    /** the prefixes the root element declares */
    declared: Record<XmlNamespaceUri, XmlNs>;
}

export function initXmlWriterEx(xw: XmlWriter, map: Record<XmlNamespaceUri, XmlNs>, namespaceArray: NamespaceUri[]): void {
    const xwe = xw as XmlWriterEx;
    xwe.map = map;
    xwe.declared = { ...map };
    xwe.stackMap = [];
    xwe.namespaceArray = namespaceArray;
}

export function findXsdNamespaceUri(xw: XmlWriter, nodeId: NodeId): string {
    const xwe = xw as XmlWriterEx;
    if (!xwe.namespaceArray) {
        return "";
    }
    const namespace = xwe.namespaceArray[nodeId.namespace];
    if (namespace === "http://opcfoundation.org/UA/") {
        return UAX_TYPES_XSD;
    }
    /* c8 ignore start */
    if (!namespace) {
        return "";
    }
    /* c8 ignore stop */
    return `${namespace.replace(/\/$/, "")}/Types.xsd`;
}

export function getPrefix(xw: XmlWriter, namespace: XmlNamespaceUri): XmlNs {
    const xwe = xw as XmlWriterEx;
    if (!xwe.map) return "";
    const p = xwe.map[namespace] || "";
    return p ? `${p}:` : "";
}

export function restoreDefaultNamespace(xw: XmlWriter): void {
    const xwe = xw as XmlWriterEx;
    if (!xwe.map) return;
    const previousMap = xwe.stackMap.pop();
    if (previousMap) {
        xwe.map = previousMap;
    }
}

export function setDefaultNamespace(xw: XmlWriter, namespace: XmlNamespaceUri): void {
    const xwe = xw as XmlWriterEx;
    if (!xwe.map) return;
    if (xwe.map[namespace] !== "") {
        xw.writeAttribute("xmlns", namespace);
    }

    xwe.stackMap.push({
        ...xwe.map
    });
    // the namespace that was the default until now needs its prefix again
    for (const uri of Object.keys(xwe.map)) {
        if (xwe.map[uri] === "") {
            setOwnProperty(xwe.map, uri, xwe.declared[uri] ?? "");
        }
    }
    xwe.map[namespace] = "";
}

export function startElementEx(xw: XmlWriter, _ns: XmlNs, name: string, defaultNamespace: XmlNamespaceUri): void {
    xw.startElement(name);
    setDefaultNamespace(xw, defaultNamespace);
}

/** where the writer stands: how deep in elements, and how many default namespaces are stacked */
export interface XmlDepth {
    elements: number;
    namespaces: number;
}

/** the number of open elements is xml-writer's own `tags` counter, which its typings do not expose */
function openElements(xw: XmlWriter): number {
    return (xw as unknown as { tags: number }).tags;
}

export function markDepth(xw: XmlWriter): XmlDepth {
    return { elements: openElements(xw), namespaces: (xw as XmlWriterEx).stackMap?.length ?? 0 };
}

/** close whatever was opened after `mark`, after a failure left it open */
export function unwindToDepth(xw: XmlWriter, mark: XmlDepth): void {
    while (openElements(xw) > mark.elements) {
        xw.endElement();
    }
    while (((xw as XmlWriterEx).stackMap?.length ?? 0) > mark.namespaces) {
        restoreDefaultNamespace(xw);
    }
}

// #region ids and names
//
// every id written goes through the writer's translationTable, which maps the index a node carries
// to the index the document being written declares. A writer whose document keeps the indices it
// was given -- the record writer -- installs the identity and these are then spelling functions.

export function translateNodeId(xw: XmlWriter, nodeId: NodeId): NodeId {
    assert(nodeId instanceof NodeId);
    const nn = xw.translationTable.get(nodeId.namespace);
    return new NodeId(nodeId.identifierType, nodeId.value, nn);
}

/** an id as a document spells it: translated, and with the `ns=0;` that every document leaves out */
export function n(xw: XmlWriter, nodeId: NodeId): string {
    return translateNodeId(xw, nodeId).toString().replace("ns=0;", "");
}

export function translateBrowseName(xw: XmlWriter, browseName: QualifiedName): QualifiedName {
    assert(browseName instanceof QualifiedName);
    const nn = xw.translationTable.get(browseName.namespaceIndex);
    return new QualifiedName({ namespaceIndex: nn, name: browseName.name });
}

export function b(xw: XmlWriter, browseName: QualifiedName): string {
    return translateBrowseName(xw, browseName).toString().replace("ns=0;", "");
}

/** the identity table, for a writer that keeps the namespace indices its input already carries */
export function identityTranslationTable(size: number): Map<number, number> {
    const table = new Map<number, number>();
    for (let i = 0; i < size; i++) {
        table.set(i, i);
    }
    return table;
}

// #endregion

/**
 * an ExpandedNodeId as Part 6 spells it, `svr=<n>;nsu=<uri>;<nodeId>`, in an `Identifier`. Only a
 * namespace index that is one of this server's is translated: a uri replaces the index, and beside a
 * server index alone the index belongs to that server.
 */
export function _dumpExpandedNodeId(xw: XmlWriter, v: NodeId): void {
    const { namespaceUri, serverIndex } = v as ExpandedNodeId;
    const uax = getPrefix(xw, UAX_TYPES_XSD);
    const plain = new NodeId(v.identifierType, v.value, namespaceUri ? 0 : v.namespace);
    const id = namespaceUri || serverIndex ? plain.toString().replace("ns=0;", "") : n(xw, plain);
    const server = serverIndex ? `svr=${serverIndex};` : "";
    const uri = namespaceUri ? `nsu=${namespaceUri.replace(/%/g, "%25").replace(/;/g, "%3B")};` : "";
    xw.startElement(`${uax}Identifier`);
    xw.text(`${server}${uri}${id}`);
    xw.endElement();
}

const isPresent = (value: unknown): boolean => value !== null && value !== undefined;

/** `write` within an element of the Types.xsd namespace */
function uaxElement(xw: XmlWriter, name: string, write: () => void): void {
    xw.startElement(`${getPrefix(xw, UAX_TYPES_XSD)}${name}`);
    write();
    xw.endElement();
}

/** <uax:Code>2153644032</uax:Code>, the content of a StatusCode as Types.xsd defines it */
export function _dumpStatusCode(xw: XmlWriter, statusCode: StatusCode): void {
    uaxElement(xw, "Code", () => xw.text(statusCode.value.toString()));
}

/** the fields of a DiagnosticInfo, in the order Types.xsd gives them, each left out when it says nothing */
export function _dumpDiagnosticInfo(xw: XmlWriter, info: DiagnosticInfoOptions): void {
    // -1 is how a DiagnosticInfo says that it has no such field
    const field = (name: string, value: number | string | null | undefined) => {
        if (isPresent(value) && value !== -1) uaxElement(xw, name, () => xw.text(String(value)));
    };
    field("SymbolicId", info.symbolicId);
    field("NamespaceUri", info.namespaceURI);
    field("Locale", info.locale);
    field("LocalizedText", info.localizedText);
    field("AdditionalInfo", info.additionalInfo);
    const innerStatusCode = info.innerStatusCode as StatusCode | undefined;
    if (innerStatusCode?.value) {
        uaxElement(xw, "InnerStatusCode", () => _dumpStatusCode(xw, innerStatusCode));
    }
    const inner = info.innerDiagnosticInfo;
    if (inner) {
        uaxElement(xw, "InnerDiagnosticInfo", () => _dumpDiagnosticInfo(xw, inner));
    }
}

/** the content of a matrix, as Part 6, 5.3.1.17 has it: <Dimensions>, then the elements in one <Elements> */
export function _dumpMatrixContent(xw: XmlWriter, dimensions: number[], writeElements: () => void): void {
    uaxElement(xw, "Dimensions", () => {
        for (const dimension of dimensions) {
            uaxElement(xw, "Int32", () => xw.text(dimension.toString()));
        }
    });
    uaxElement(xw, "Elements", writeElements);
}

/**
 * the value of a Variant that is an array, in a `ListOf` element named after its built-in type, or a
 * matrix, in a `Matrix` element. A matrix without any element has no such form, and is an empty list.
 * A null element is an empty one, so that the others keep their place.
 */
export function _dumpArrayOrMatrix(xw: XmlWriter, variant: VariantOptions, writeElement: (element: unknown) => void): void {
    const builtInName = DataType[variant.dataType as DataType];
    const elements = variant.value as ArrayLike<unknown>;
    const dimensions = variant.arrayType === VariantArrayType.Matrix && elements.length > 0 ? variant.dimensions : null;
    const writeElements = () => {
        for (let i = 0; i < elements.length; i++) {
            if (isPresent(elements[i])) writeElement(elements[i]);
            else uaxElement(xw, builtInName, () => {});
        }
    };
    // no prefix: the element declares the namespace itself
    startElementEx(xw, "", dimensions ? "Matrix" : `ListOf${builtInName}`, UAX_TYPES_XSD);
    if (dimensions) {
        _dumpMatrixContent(xw, dimensions, writeElements);
    } else {
        writeElements();
    }
    restoreDefaultNamespace(xw);
    xw.endElement();
}

/**
 * the fields of a DataValue, in the order Types.xsd gives them, each left out when it says nothing;
 * `dumpVariant` writes the `<Value>` element a Variant is held in
 */
export function _dumpDataValue(xw: XmlWriter, dataValue: DataValueOptions, dumpVariant: (variant: VariantOptions) => void): void {
    const element = (name: string, write: () => void) => uaxElement(xw, name, write);
    const variant = dataValue.value as VariantOptions | undefined;
    if (variant && isPresent(variant.value) && variant.dataType !== DataType.Null) {
        element("Value", () => dumpVariant(variant));
    }
    const statusCode = dataValue.statusCode as StatusCode | undefined;
    if (statusCode?.value) {
        element("StatusCode", () => _dumpStatusCode(xw, statusCode));
    }
    const timestamp = (name: string, date: Date | null | undefined, picoseconds: number | null | undefined) => {
        if (date && !isMinDate(date)) {
            element(`${name}Timestamp`, () => xw.text(date.toISOString()));
        }
        if (picoseconds) {
            element(`${name}Picoseconds`, () => xw.text(picoseconds.toString()));
        }
    };
    timestamp("Source", dataValue.sourceTimestamp as Date | null, dataValue.sourcePicoseconds);
    timestamp("Server", dataValue.serverTimestamp as Date | null, dataValue.serverPicoseconds);
}

const TWO_64 = 1n << 64n;
const TWO_63 = 1n << 63n;

/**
 * a 64-bit integer as one decimal number, the only spelling that says what it means.
 *
 * In memory node-opcua holds one as `[high, low]` with unsigned halves, so Int64 -1 and UInt64
 * 18446744073709551615 are the very same pair and only `signed` tells them apart. Writing the low
 * half alone -- which both XML writers used to do -- silently truncates anything past 2^32 and
 * turns -1 into 4294967295.
 */
export function int64ToDecimalString(value: Int64 | UInt64 | number | string, signed: boolean): string {
    if (typeof value === "number" || typeof value === "string") {
        return value.toString();
    }
    const [high, low] = value as [number, number];
    const unsigned = (BigInt(high >>> 0) << 32n) | BigInt(low >>> 0);
    return (signed && unsigned >= TWO_63 ? unsigned - TWO_64 : unsigned).toString();
}

export function coerceInt64ToInt32(int64: Int64): number {
    if (typeof int64 === "number") {
        return int64;
    }
    if (int64[0] === 0xffffffff && int64[1] === 0xffffffff) {
        return 0xffffffff;
    }
    if (int64[0] !== 0) {
        warningLog("coerceInt64ToInt32 , loosing high word in conversion");
    }
    return int64[1];
}

// #region the `uax:` elements a value is built from

export function _dumpLocalizedText(xw: XmlWriter, v: LocalizedText): void {
    const uax = getPrefix(xw, UAX_TYPES_XSD);
    if (v.locale?.length) {
        xw.startElement(`${uax}Locale`);
        xw.text(v.locale);
        xw.endElement();
    }
    xw.startElement(`${uax}Text`);
    if (v.text) {
        xw.text(v.text);
    }
    xw.endElement();
}

export function _dumpQualifiedName(xw: XmlWriter, v: QualifiedName): void {
    const uax = getPrefix(xw, UAX_TYPES_XSD);
    const t = translateBrowseName(xw, v);

    // NamespaceIndex must be written before Name according to the OPC UA XML schema.
    if (t.namespaceIndex) {
        xw.startElement(`${uax}NamespaceIndex`);
        xw.text(t.namespaceIndex.toString());
        xw.endElement();
    }
    if (t.name) {
        xw.startElement(`${uax}Name`);
        xw.text(t.name);
        xw.endElement();
    }
}

/** as text: the content of an XmlElement is a string here, which nothing says is well formed */
export function _dumpXmlElement(xw: XmlWriter, v: string): void {
    xw.text(v);
}

export function _dumpNodeId(xw: XmlWriter, v: NodeId): void {
    const xmlns = getPrefix(xw, UAX_TYPES_XSD);
    xw.startElement(`${xmlns}Identifier`);
    xw.text(n(xw, v));
    xw.endElement();
}

// #endregion

/**
 * The operators of a where clause that work on the value of their operands: Like, Cast, BitwiseAnd and BitwiseOr
 * (OPC UA Part 4 - 7.7.3). Each function gives null for the NULL of Part 4.
 */
import { Int64ToBigInt, UInt64ToBigInt } from "node-opcua-basic-types";
import { LocalizedText, NodeClass, QualifiedName } from "node-opcua-data-model";
import { coerceNodeId, ExpandedNodeId, NodeId, NodeIdType } from "node-opcua-nodeid";
import { getStatusCodeFromCode, StatusCode } from "node-opcua-status-code";
import { DataType, Variant, VariantArrayType } from "node-opcua-variant";
//
import type { FilterContext } from "./filter_context.js";

// ---------------------------------------------------------------------------------------------- Like

type PatternItem = "%" | { negate: boolean; ranges: [number, number][] };

// the evaluation runs for each event: a pattern or a comparison above these sizes gives NULL
const maxPatternLength = 4096;
const maxLikeSteps = 1_000_000;

const anyCharacter: PatternItem = { negate: true, ranges: [] };

// the items of a pattern (Part 4 - Table 120); null when a list is not closed
function parsePattern(pattern: string): PatternItem[] | null {
    const chars = Array.from(pattern, (c) => c.codePointAt(0) as number);
    const code = (c: string) => c.charCodeAt(0);
    const items: PatternItem[] = [];
    let i = 0;
    // a character, or the character after the escape character
    const next = () => {
        if (chars[i] === code("\\") && i + 1 < chars.length) {
            i++;
        }
        return chars[i++];
    };
    while (i < chars.length) {
        if (chars[i] === code("%")) {
            i++;
            if (items[items.length - 1] !== "%") {
                items.push("%");
            }
        } else if (chars[i] === code("_")) {
            i++;
            items.push(anyCharacter);
        } else if (chars[i] === code("[")) {
            i++;
            const negate = chars[i] === code("^");
            if (negate) {
                i++;
            }
            const ranges: [number, number][] = [];
            while (i < chars.length && chars[i] !== code("]")) {
                const first = next();
                let last = first;
                if (chars[i] === code("-") && i + 1 < chars.length && chars[i + 1] !== code("]")) {
                    i++;
                    last = next();
                }
                ranges.push([first, last]);
            }
            if (i >= chars.length) {
                return null;
            }
            i++;
            items.push({ negate, ranges });
        } else {
            const c = next();
            items.push({ negate: false, ranges: [[c, c]] });
        }
    }
    return items;
}

/**
 * TRUE if the text matches the pattern; NULL for a pattern that is not valid.
 * It goes back to the last % only, so the cost is at most the length of the text by the length of the pattern.
 */
export function matchLike(text: string, pattern: string): boolean | null {
    const items = pattern.length <= maxPatternLength ? parsePattern(pattern) : null;
    if (!items) {
        return null;
    }
    const width = (index: number) => ((text.codePointAt(index) as number) > 0xffff ? 2 : 1);
    let steps = 0;
    let i = 0;
    let p = 0;
    let afterAny = -1; // the item after the last %
    let resumeAt = 0; // where the text that follows this % starts
    while (i < text.length) {
        const item = items[p];
        if (item === "%") {
            afterAny = ++p;
            resumeAt = i;
            if (p === items.length) {
                return true;
            }
            continue;
        }
        steps += 1 + (item?.ranges.length ?? 0);
        if (steps > maxLikeSteps) {
            return null;
        }
        const c = text.codePointAt(i) as number;
        if (item && item.ranges.some(([first, last]) => c >= first && c <= last) !== item.negate) {
            i += width(i);
            p++;
        } else if (afterAny >= 0) {
            resumeAt += width(resumeAt);
            i = resumeAt;
            p = afterAny;
        } else {
            return false;
        }
    }
    return p === items.length || (p === items.length - 1 && items[p] === "%");
}

// ---------------------------------------------------------------------------------------------- text

function nodeIdToText(nodeId: NodeId): string {
    // OPC UA Part 6 - 5.3.1.10: the namespace index 0 is not written
    const identifier = NodeId.prototype.toString.call(nodeId).replace(/^ns=\d+;/, "");
    const { namespaceUri, serverIndex } = nodeId as Partial<ExpandedNodeId>;
    const namespace = namespaceUri ? `nsu=${namespaceUri};` : nodeId.namespace ? `ns=${nodeId.namespace};` : "";
    return `${serverIndex ? `svr=${serverIndex};` : ""}${namespace}${identifier}`;
}

/** the String that a value converts to without a Cast (Part 4 - Table 121), or null */
export function toImplicitString({ dataType, value }: Variant): string | null {
    switch (dataType) {
        case DataType.String:
            return typeof value === "string" ? value : null;
        case DataType.LocalizedText:
            return Array.isArray(value) ? null : (value.text ?? "");
        case DataType.QualifiedName:
            return Array.isArray(value) ? null : (value.name ?? "");
        case DataType.NodeId:
        case DataType.ExpandedNodeId:
            return value instanceof NodeId ? nodeIdToText(value) : null;
        default:
            return null;
    }
}

// ---------------------------------------------------------------------------------------------- integers

interface IntegerType {
    bits: number;
    signed: boolean;
}
// in the order of precedence of Part 4 - Table 122
const integerTypes = new Map<DataType, IntegerType>([
    [DataType.Int64, { bits: 64, signed: true }],
    [DataType.UInt64, { bits: 64, signed: false }],
    [DataType.Int32, { bits: 32, signed: true }],
    [DataType.UInt32, { bits: 32, signed: false }],
    [DataType.Int16, { bits: 16, signed: true }],
    [DataType.UInt16, { bits: 16, signed: false }],
    [DataType.SByte, { bits: 8, signed: true }],
    [DataType.Byte, { bits: 8, signed: false }]
]);

function makeVariant(dataType: DataType, value: unknown): Variant {
    const variant = new Variant();
    variant.dataType = dataType;
    variant.value = value;
    return variant;
}

// ---------------------------------------------------------------------------------------------- arrays

/** true for an array of one or several dimensions */
export const isArray = ({ arrayType }: Variant): boolean => arrayType !== VariantArrayType.Scalar;

/** the element of an array, as a scalar */
export function elementOf({ dataType, value }: Variant, index: number): Variant {
    // an element of an array of Variants has its own data type
    return dataType === DataType.Variant && value[index] instanceof Variant ? value[index] : makeVariant(dataType, value[index]);
}

/** the value of a scalar integer, or null for any other value */
function toInteger({ dataType, value }: Variant): bigint | null {
    if (!integerTypes.has(dataType)) {
        return null;
    }
    if (typeof value === "number") {
        return Number.isInteger(value) ? BigInt(value) : null;
    }
    const is64Bits = dataType === DataType.Int64 || dataType === DataType.UInt64;
    if (!is64Bits || !Array.isArray(value) || value.length !== 2 || !value.every((v) => typeof v === "number")) {
        return null; // an array
    }
    const pair = value as [number, number];
    return dataType === DataType.Int64 ? Int64ToBigInt(pair) : UInt64ToBigInt(pair);
}

/** a Variant with this integer, or null when it is out of the range of the data type */
function fromInteger(dataType: DataType, value: bigint): Variant | null {
    const { bits, signed } = integerTypes.get(dataType) as IntegerType;
    if ((signed ? BigInt.asIntN(bits, value) : BigInt.asUintN(bits, value)) !== value) {
        return null;
    }
    if (bits < 64) {
        return makeVariant(dataType, Number(value));
    }
    const unsigned = BigInt.asUintN(64, value);
    return makeVariant(dataType, [Number(unsigned >> 32n), Number(unsigned & 0xffffffffn)]);
}

/** the result has the size of the largest operand; NULL if an operand is not an integer */
export function bitwise(a: Variant, b: Variant, operation: (a: bigint, b: bigint) => bigint): Variant | null {
    const valueA = toInteger(a);
    const valueB = toInteger(b);
    if (valueA === null || valueB === null) {
        return null;
    }
    const dataType = [...integerTypes.keys()].find((type) => type === a.dataType || type === b.dataType) as DataType;
    const { bits, signed } = integerTypes.get(dataType) as IntegerType;
    const result = operation(valueA, valueB);
    return fromInteger(dataType, signed ? BigInt.asIntN(bits, result) : BigInt.asUintN(bits, result));
}

/** true for a number that is not 0 */
export function isNotZero(variant: Variant): boolean {
    const integer = toInteger(variant);
    return integer !== null ? integer !== 0n : !!variant.value;
}

// ---------------------------------------------------------------------------------------------- Cast

const enumerationNodeId = coerceNodeId("ns=0;i=29");
const lastSimpleDataType = DataType.LocalizedText;

/** the built-in type of a DataType node, or null when there is none that a value can be converted to */
function builtInTypeOf(filterContext: FilterContext, dataTypeId: NodeId): DataType | null {
    const isSimple = (value: unknown) => typeof value === "number" && value >= 1 && value <= lastSimpleDataType;
    if (dataTypeId.namespace === 0 && dataTypeId.identifierType === NodeIdType.NUMERIC && isSimple(dataTypeId.value)) {
        return dataTypeId.value as DataType;
    }
    if (filterContext.getNodeClass(dataTypeId) !== NodeClass.DataType) {
        return null;
    }
    if (filterContext.isSubtypeOf(dataTypeId, enumerationNodeId)) {
        return DataType.Int32;
    }
    for (let type = DataType.Boolean; type <= lastSimpleDataType; type++) {
        if (filterContext.isSubtypeOf(dataTypeId, coerceNodeId(`ns=0;i=${type}`))) {
            return type;
        }
    }
    return null;
}

const decimal = /^[+-]?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?$/i;
const isoDate = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})?)?$/;
const guidText = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const nodeIdText = /^(ns=\d+;)?[isgb]=/;

// the first three groups of a Guid are little endian in its 16 bytes (OPC UA Part 6 - 5.2.2.6)
function swapGuidBytes(bytes: Buffer): Buffer {
    return Buffer.concat([
        Buffer.from(bytes.subarray(0, 4)).reverse(),
        Buffer.from(bytes.subarray(4, 6)).reverse(),
        Buffer.from(bytes.subarray(6, 8)).reverse(),
        bytes.subarray(8)
    ]);
}
function bytesToGuid(bytes: Buffer): string {
    const hex = swapGuidBytes(bytes).toString("hex").toUpperCase();
    return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join("-");
}

function castToInteger(source: Variant, target: DataType): Variant | null {
    const { dataType, value } = source;
    if (value instanceof StatusCode) {
        // the bits of the StatusCode; its top 16 bits for a UInt16
        switch (target) {
            case DataType.UInt16:
                return makeVariant(target, value.value >>> 16);
            case DataType.Int32:
                return makeVariant(target, value.value | 0);
            case DataType.UInt32:
            case DataType.Int64:
            case DataType.UInt64:
                return fromInteger(target, BigInt(value.value >>> 0));
            default:
                return null;
        }
    }
    const integer = toInteger(source);
    if (integer !== null) {
        return fromInteger(target, integer);
    }
    if (dataType === DataType.Boolean && typeof value === "boolean") {
        return fromInteger(target, value ? 1n : 0n);
    }
    if ((dataType === DataType.Float || dataType === DataType.Double) && Number.isFinite(value)) {
        return fromInteger(target, BigInt(Math.round(value)));
    }
    if (dataType === DataType.String && typeof value === "string" && /^\s*[+-]?\d{1,40}\s*$/.test(value)) {
        return fromInteger(target, BigInt(value.trim().replace(/^\+/, "")));
    }
    return null;
}

function castToFloatingPoint(source: Variant, target: DataType): Variant | null {
    const { dataType, value } = source;
    const integer = toInteger(source);
    let result: number;
    if (integer !== null) {
        result = Number(integer);
    } else if (dataType === DataType.Float || dataType === DataType.Double) {
        if (typeof value !== "number" || (!Number.isFinite(value) && target === DataType.Double)) {
            return typeof value === "number" ? makeVariant(target, value) : null;
        }
        result = value;
    } else if (dataType === DataType.Boolean && typeof value === "boolean") {
        result = Number(value);
    } else if (dataType === DataType.String && typeof value === "string" && value.length <= 400 && decimal.test(value.trim())) {
        result = Number(value);
    } else {
        return null;
    }
    const rounded = target === DataType.Float ? Math.fround(result) : result;
    return Number.isFinite(rounded) || !Number.isFinite(result) ? makeVariant(target, rounded) : null;
}

function castToBoolean(source: Variant): Variant | null {
    const { dataType, value } = source;
    if (dataType === DataType.String && typeof value === "string") {
        const text = value.toLowerCase();
        const isTrue = text === "true" || text === "1";
        return isTrue || text === "false" || text === "0" ? makeVariant(DataType.Boolean, isTrue) : null;
    }
    const isNumber = toInteger(source) !== null || typeof value === "number";
    return isNumber && !Number.isNaN(value) ? makeVariant(DataType.Boolean, isNotZero(source)) : null;
}

function castToString(source: Variant): string | null {
    const { dataType, value } = source;
    const integer = toInteger(source);
    if (integer !== null) {
        return integer.toString();
    }
    switch (dataType) {
        case DataType.Boolean:
            return typeof value === "boolean" ? (value ? "1" : "0") : null;
        case DataType.Float:
        case DataType.Double:
            return typeof value === "number" ? String(value) : null;
        case DataType.DateTime:
            return value instanceof Date && !Number.isNaN(value.getTime()) ? value.toISOString() : null;
        case DataType.Guid:
            return typeof value === "string" ? value : null;
        case DataType.ByteString:
            return value instanceof Uint8Array ? Buffer.from(value).toString("hex").toUpperCase() : null;
        default:
            return toImplicitString(source);
    }
}

function castTo(source: Variant, target: DataType): Variant | null {
    const { dataType, value } = source;
    if (dataType === target) {
        return source;
    }
    if (integerTypes.has(target)) {
        return castToInteger(source, target);
    }
    const text = dataType === DataType.String && typeof value === "string" ? value : null;
    switch (target) {
        case DataType.Boolean:
            return castToBoolean(source);
        case DataType.Float:
        case DataType.Double:
            return castToFloatingPoint(source, target);
        case DataType.String: {
            const result = castToString(source);
            return result === null ? null : makeVariant(target, result);
        }
        case DataType.DateTime: {
            const date = text !== null && isoDate.test(text) ? new Date(text) : null;
            return date && !Number.isNaN(date.getTime()) ? makeVariant(target, date) : null;
        }
        case DataType.Guid:
            if (dataType === DataType.ByteString && value instanceof Uint8Array && value.length === 16) {
                return makeVariant(target, bytesToGuid(Buffer.from(value)));
            }
            return text !== null && guidText.test(text) ? makeVariant(target, text.toUpperCase()) : null;
        case DataType.ByteString: {
            if (dataType !== DataType.Guid || typeof value !== "string" || !guidText.test(value)) {
                return null;
            }
            return makeVariant(target, swapGuidBytes(Buffer.from(value.replaceAll("-", ""), "hex")));
        }
        case DataType.LocalizedText:
            if (text !== null || dataType === DataType.QualifiedName) {
                return makeVariant(target, new LocalizedText({ locale: "", text: toImplicitString(source) }));
            }
            return null;
        case DataType.QualifiedName:
            return text !== null ? makeVariant(target, new QualifiedName({ namespaceIndex: 0, name: text })) : null;
        case DataType.NodeId:
        case DataType.ExpandedNodeId: {
            const nodeId = value instanceof NodeId ? value : text !== null && nodeIdText.test(text) ? coerceNodeId(text) : null;
            if (!nodeId) {
                return null;
            }
            if (target === DataType.ExpandedNodeId) {
                return makeVariant(target, ExpandedNodeId.fromNodeId(nodeId));
            }
            const { namespaceUri, serverIndex } = nodeId as Partial<ExpandedNodeId>;
            // a node of another server, or of a namespace that has no index here, has no NodeId
            return namespaceUri || serverIndex
                ? null
                : makeVariant(target, new NodeId(nodeId.identifierType, nodeId.value, nodeId.namespace));
        }
        case DataType.StatusCode: {
            const code = dataType === DataType.SByte || dataType === DataType.Byte ? null : toInteger(source);
            if (code === null || dataType === DataType.Int16 || code < -0x80000000n || code > 0xffffffffn) {
                return null;
            }
            const bits = Number(BigInt.asUintN(32, code));
            return makeVariant(target, getStatusCodeFromCode(dataType === DataType.UInt16 ? (bits << 16) >>> 0 : bits));
        }
        default:
            return null;
    }
}

// each element is converted; an element that has no conversion makes the whole result NULL
function castArray(source: Variant, target: DataType): Variant | null {
    const elements: unknown[] = [];
    for (let i = 0; i < source.value.length; i++) {
        const element = elementOf(source, i);
        const result = element.value === null || element.value === undefined || isArray(element) ? null : castTo(element, target);
        if (result === null) {
            return null;
        }
        elements.push(result.value);
    }
    const array = makeVariant(target, elements);
    array.arrayType = source.arrayType;
    array.dimensions = source.dimensions;
    return array;
}

/** the value converted to the data type of a DataType node (Part 4 - Table 121); NULL if there is an error */
export function castVariant(filterContext: FilterContext, source: Variant, dataTypeId: Variant): Variant | null {
    if (!(dataTypeId.value instanceof NodeId)) {
        return null;
    }
    const target = builtInTypeOf(filterContext, dataTypeId.value);
    if (target === null) {
        return null;
    }
    try {
        return isArray(source) && source.dataType !== target ? castArray(source, target) : castTo(source, target);
    } catch {
        return null; // for example, the text of a NodeId that is not valid
    }
}

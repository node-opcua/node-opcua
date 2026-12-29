import { Int64ToBigInt, UInt64ToBigInt } from "node-opcua-basic-types";
import { NodeClass } from "node-opcua-data-model";
import { make_warningLog } from "node-opcua-debug";
import type { ExtensionObject } from "node-opcua-extension-object";
import { NodeId, sameNodeId } from "node-opcua-nodeid";
import { type StatusCode, StatusCodes } from "node-opcua-status-code";
import {
    AttributeOperand,
    type ContentFilter,
    type ContentFilterElement,
    ElementOperand,
    type FilterOperand,
    FilterOperator,
    LiteralOperand,
    SimpleAttributeOperand
} from "node-opcua-types";
import { DataType, Variant, VariantArrayType } from "node-opcua-variant";
//
import type { FilterContext } from "./filter_context.js";
import { bitwise, castVariant, elementOf, isArray, isNotZero, matchLike, toImplicitString } from "./filter_operators.js";
import { resolveOperand } from "./resolve_operand.js";

const warningLog = make_warningLog("Filter");

// The result of an element: null is the NULL of OPC UA Part 4 - 7.7 (an operand has no value)
type FilterResult = boolean | null;
// Cast, BitwiseAnd and BitwiseOr give a value; the other operators give TRUE, FALSE or NULL
type ElementResult = Variant | FilterResult;

// One evaluation of a ContentFilter against one event. An element may be referenced by several
// ElementOperands (a shared reference is a valid acyclic graph), and its result does not change
// during the evaluation: caching it keeps the cost linear in the filter size. Without the cache,
// a chain of N elements of the form And(e[i+1], e[i+1]) costs 2^N evaluations.
interface FilterEvaluation {
    /** the number of array elements that this evaluation has converted or compared */
    arrayElements?: number;
    contentFilter: ContentFilter;
    results: Map<number, ElementResult>;
    nullIsFalse: boolean;
}

// the evaluation runs for each event, and several elements can use the same array: above this number of
// array elements, the result is NULL
const maxArrayElements = 100_000;

const isNullVariant = (v: Variant): boolean => v.dataType === DataType.Null || v.value === null || v.value === undefined;

// an array of length 1 converts implicitly to a scalar of the same data type (Part 4 - 7.7)
function toScalar(v: Variant): Variant {
    return v.arrayType === VariantArrayType.Array && v.value?.length === 1 ? elementOf(v, 0) : v;
}

// an array does not resolve to a Boolean
function _coerceToBoolean(value: ElementResult): FilterResult {
    return value instanceof Variant ? (isArray(value) ? null : isNotZero(value)) : value;
}

function takeArrayElements(filter: FilterEvaluation, count: number): boolean {
    filter.arrayElements = (filter.arrayElements ?? 0) + count;
    return filter.arrayElements <= maxArrayElements;
}
// The value of a Variant in a form that JavaScript can compare, and its family: two values are comparable when
// they have the same family, or when Part 4 - Table 121 gives an implicit conversion between their families.
type ComparableFamily = "number" | "boolean" | "string" | "text" | "date" | "guid" | "bytes" | "xml";
interface Comparable {
    family: ComparableFamily;
    value: string | number | bigint;
}

function toComparable({ dataType, value }: Variant): Comparable | null {
    switch (dataType) {
        case DataType.Boolean:
            return typeof value === "boolean" ? { family: "boolean", value: Number(value) } : null;
        case DataType.SByte:
        case DataType.Byte:
        case DataType.Int16:
        case DataType.UInt16:
        case DataType.Int32:
        case DataType.UInt32:
        case DataType.Float:
        case DataType.Double:
            return typeof value === "number" ? { family: "number", value } : null;
        case DataType.Int64:
        case DataType.UInt64: {
            if (typeof value === "number") {
                return { family: "number", value };
            }
            const isPair = Array.isArray(value) && value.length === 2 && value.every((v) => typeof v === "number");
            if (!isPair) {
                return null; // an array of 64 bits integers
            }
            return { family: "number", value: dataType === DataType.Int64 ? Int64ToBigInt(value) : UInt64ToBigInt(value) };
        }
        case DataType.String:
            return typeof value === "string" ? { family: "string", value } : null;
        case DataType.LocalizedText:
            // LocalizedText and QualifiedName keep an empty string as null
            return Array.isArray(value) ? null : { family: "text", value: value.text ?? "" };
        case DataType.QualifiedName:
            return Array.isArray(value) ? null : { family: "text", value: value.name ?? "" };
        case DataType.DateTime:
            return value instanceof Date ? { family: "date", value: value.getTime() } : null;
        case DataType.Guid:
            return typeof value === "string" ? { family: "guid", value: value.toLowerCase() } : null;
        case DataType.ByteString:
            return value instanceof Uint8Array ? { family: "bytes", value: Buffer.from(value).toString("hex") } : null;
        case DataType.XmlElement:
            return typeof value === "string" ? { family: "xml", value } : null;
        default:
            return null;
    }
}

// a String as a value of the other family, or null when there is no conversion
function convertString(text: string, family: ComparableFamily): string | number | null {
    switch (family) {
        case "string":
        case "text":
            return text;
        case "guid":
            return text.toLowerCase();
        case "number":
            return text.trim() === "" ? null : Number(text); // NaN is never less than, equal to or greater than a value
        case "boolean": {
            const lower = text.toLowerCase();
            return lower === "true" || lower === "1" ? 1 : lower === "false" || lower === "0" ? 0 : null;
        }
        default:
            return null;
    }
}

const isNumeric = ({ family }: Comparable): boolean => family === "number" || family === "boolean";

/** a negative number, 0 or a positive number as a is less than, equal to or greater than b; NaN when they do not compare */
function compareVariants(variantA: Variant, variantB: Variant): number {
    const a = toComparable(variantA);
    const b = toComparable(variantB);
    if (!a || !b) {
        return Number.NaN;
    }
    let valueA: Comparable["value"] | null = a.value;
    let valueB: Comparable["value"] | null = b.value;
    if (a.family !== b.family && !(isNumeric(a) && isNumeric(b))) {
        if (a.family === "string") {
            valueA = convertString(a.value as string, b.family);
        } else if (b.family === "string") {
            valueB = convertString(b.value as string, a.family);
        } else {
            return Number.NaN;
        }
    }
    if (valueA === null || valueB === null) {
        return Number.NaN;
    }
    if (valueA < valueB) {
        return -1;
    }
    if (valueA > valueB) {
        return 1;
    }
    return valueA <= valueB ? 0 : Number.NaN;
}

/**
 * The value of an operand: the result of the element for an ElementOperand, a Variant for the others.
 * It is null when the operand has no value; the Variant of a null value keeps its data type. An event field that
 * gives a bad StatusCode in place of its value has none (Part 4 - 7.22.3); only a Cast reads this StatusCode
 * (Part 4 - 7.7.3).
 */
function resolveValue(
    filterContext: FilterContext,
    filter: FilterEvaluation,
    operand: FilterOperand,
    keepStatusCode = false
): ElementResult {
    if (operand instanceof ElementOperand) {
        return checkFilterAtIndex(filterContext, filter, operand.index);
    }
    let value: Variant | null = null;
    if (operand instanceof AttributeOperand || operand instanceof SimpleAttributeOperand) {
        value = resolveOperand(filterContext, operand);
        if (!keepStatusCode && value?.dataType === DataType.StatusCode && (value.value as StatusCode | null)?.isNotGood()) {
            return null;
        }
    } else if (operand instanceof LiteralOperand) {
        value = operand.value;
    }
    return value ? toScalar(value) : null;
}

/** as resolveValue, but null for a Variant with a null value too */
function evaluateOperand(
    filterContext: FilterContext,
    filter: FilterEvaluation,
    operand: FilterOperand,
    keepStatusCode = false
): ElementResult {
    const value = resolveValue(filterContext, filter, operand, keepStatusCode);
    return value instanceof Variant && isNullVariant(value) ? null : value;
}

// TRUE, FALSE or NULL for an operand of And, Or and Not
function evaluateBoolean(filterContext: FilterContext, filter: FilterEvaluation, operand: FilterOperand): FilterResult {
    const value = evaluateOperand(filterContext, filter, operand);
    if (value === null) {
        return filter.nullIsFalse ? false : null;
    }
    return _coerceToBoolean(value);
}

function checkOfType(filterContext: FilterContext, ofType: ExtensionObject | null): boolean {
    /* c8 ignore start */
    if (!ofType || !(ofType instanceof LiteralOperand)) {
        warningLog("checkOfType : unsupported case ! ofType is not a LiteralOperand , ofType = ", ofType?.toString());
        return false;
    }
    /* c8 ignore stop */
    /* c8 ignore start */
    if (ofType.value.dataType !== DataType.NodeId) {
        warningLog(`invalid operand type (expecting NodeId); got ${DataType[ofType.value.dataType]}`);
        return false;
    }
    /* c8 ignore stop */

    const ofTypeNode: NodeId = ofType.value.value;
    /* c8 ignore start */
    if (!ofTypeNode) {
        return false; // the ofType node is not known, we don't know what to do
    }
    /* c8 ignore stop */
    const ofTypeNodeNodeClass = filterContext.getNodeClass(ofTypeNode);

    /* c8 ignore start */
    if (
        ofTypeNodeNodeClass !== NodeClass.ObjectType &&
        ofTypeNodeNodeClass !== NodeClass.VariableType &&
        ofTypeNodeNodeClass !== NodeClass.DataType &&
        ofTypeNodeNodeClass !== NodeClass.ReferenceType
    ) {
        warningLog(`operand should be a ObjectType ${ofTypeNode.toString()}`);
        return false;
    }
    /* c8 ignore stop */

    if (!filterContext.eventSource || filterContext.eventSource.isEmpty()) {
        return false;
    }

    let sourceTypeDefinition = filterContext.eventSource;
    const sourceNodeClass = filterContext.getNodeClass(filterContext.eventSource);
    if (sourceNodeClass === NodeClass.Object || sourceNodeClass === NodeClass.Variable) {
        const typeDefinition = filterContext.getTypeDefinition(filterContext.eventSource);
        if (!typeDefinition) {
            return false;
        }
        sourceTypeDefinition = typeDefinition;
    }
    return filterContext.isSubtypeOf(sourceTypeDefinition, ofTypeNode);
}

function checkNot(filterContext: FilterContext, filter: FilterEvaluation, filteredOperands: FilterOperand[]): FilterResult {
    const operandA = evaluateBoolean(filterContext, filter, filteredOperands[0]);
    return operandA === null ? null : !operandA;
}

/**
 * TRUE if operand[0] or operand[1] are TRUE; otherwise NULL if one of them is NULL (Part 4 - Table 124).
 */
function checkOr(filterContext: FilterContext, filter: FilterEvaluation, filteredOperands: FilterOperand[]): FilterResult {
    const operandA = evaluateBoolean(filterContext, filter, filteredOperands[0]);
    const operandB = evaluateBoolean(filterContext, filter, filteredOperands[1]);
    if (operandA === true || operandB === true) {
        return true;
    }
    return operandA === null || operandB === null ? null : false;
}
/**
 * TRUE if operand[0] and operand[1] are TRUE; FALSE if one of them is FALSE; otherwise NULL (Part 4 - Table 123).
 */
function checkAnd(filterContext: FilterContext, filter: FilterEvaluation, filteredOperands: FilterOperand[]): FilterResult {
    const operandA = evaluateBoolean(filterContext, filter, filteredOperands[0]);
    const operandB = evaluateBoolean(filterContext, filter, filteredOperands[1]);
    if (operandA === false || operandB === false) {
        return false;
    }
    return operandA === null || operandB === null ? null : true;
}

type Comparison = (a: Variant | boolean, b: Variant | boolean) => boolean;

// the operands come from the client and from the event: they can have two different data types. The result of
// another element (a boolean) is compared as a Boolean.
const toVariant = (value: Variant | boolean): Variant =>
    value instanceof Variant ? value : new Variant({ dataType: DataType.Boolean, value });
const isLessThan: Comparison = (a, b) => compareVariants(toVariant(a), toVariant(b)) < 0;
const isLessThanOrEqual: Comparison = (a, b) => compareVariants(toVariant(a), toVariant(b)) <= 0;
const isEqualScalar = (a: Variant, b: Variant): boolean => {
    const isNodeId = ({ dataType }: Variant) => dataType === DataType.NodeId || dataType === DataType.ExpandedNodeId;
    if (isNodeId(a) && isNodeId(b)) {
        return a.value instanceof NodeId && b.value instanceof NodeId && sameNodeId(a.value, b.value);
    }
    if (a.dataType === DataType.QualifiedName && b.dataType === DataType.QualifiedName) {
        return a.value.namespaceIndex === b.value.namespaceIndex && a.value.name === b.value.name;
    }
    return compareVariants(a, b) === 0;
};

// a null or empty array, String or ByteString
function isNullOrEmpty(v: Variant): boolean {
    const canBeEmpty = isArray(v) || v.dataType === DataType.String || v.dataType === DataType.ByteString;
    return canBeEmpty && v.dataType !== DataType.Null && (v.value === null || v.value === undefined || v.value.length === 0);
}

const dimensionsOf = (v: Variant): number[] => (v.arrayType === VariantArrayType.Matrix && v.dimensions) || [];

function isEqualArray(filter: FilterEvaluation, a: Variant, b: Variant): FilterResult {
    const { length } = a.value;
    const dimensionsA = dimensionsOf(a);
    const dimensionsB = dimensionsOf(b);
    if (!isArray(a) || !isArray(b) || length !== b.value.length || dimensionsA.length !== dimensionsB.length) {
        return false;
    }
    if (!takeArrayElements(filter, dimensionsA.length)) {
        return null;
    }
    if (dimensionsA.some((dimension, i) => dimension !== dimensionsB[i])) {
        return false;
    }
    let result: FilterResult = true;
    for (let i = 0; i < length; i++) {
        if (!takeArrayElements(filter, 1)) {
            return null;
        }
        const isEqualElement = isEqual(filter, elementOf(a, i), elementOf(b, i));
        if (isEqualElement === false) {
            return false;
        }
        result = isEqualElement === null ? null : result;
    }
    return result;
}

/**
 * TRUE, FALSE, or NULL when an operand has no value. Part 4 - 7.7.3: null and empty arrays of the same data type
 * are equal, and so are null and empty Strings and ByteStrings.
 */
function isEqual(filter: FilterEvaluation, operandA: ElementResult, operandB: ElementResult): FilterResult {
    if (operandA === null || operandB === null) {
        return null;
    }
    const a = toVariant(operandA);
    const b = toVariant(operandB);
    if (a.dataType === b.dataType && isArray(a) === isArray(b) && isNullOrEmpty(a) && isNullOrEmpty(b)) {
        return true;
    }
    if (isNullVariant(a) || isNullVariant(b)) {
        return null;
    }
    return isArray(a) || isArray(b) ? isEqualArray(filter, a, b) : isEqualScalar(a, b);
}

function checkEquals(filterContext: FilterContext, filter: FilterEvaluation, filteredOperands: FilterOperand[]): FilterResult {
    const operandA = resolveValue(filterContext, filter, filteredOperands[0]);
    const operandB = resolveValue(filterContext, filter, filteredOperands[1]);
    return isEqual(filter, operandA, operandB);
}

/** an element that compares two operands is NULL when one of them has no value */
function checkComparison(
    filterContext: FilterContext,
    filter: FilterEvaluation,
    filteredOperands: FilterOperand[],
    comparison: Comparison
): FilterResult {
    const operandA = evaluateOperand(filterContext, filter, filteredOperands[0]);
    const operandB = evaluateOperand(filterContext, filter, filteredOperands[1]);
    return operandA === null || operandB === null ? null : comparison(operandA, operandB);
}

/**
 *
 * TRUE if operand[0] is greater or equal to operand[1] and less than or equal to operand[2].
 * The following restrictions apply to the operands:
 *   [0]: Any operand that resolves to an ordered value.
 *   [1]: Any operand that resolves to an ordered value.
 *   [2]: Any operand that resolves to an ordered value.
 * If the operands are of different types, the system shall perform any implicit conversion to match
 * all operands to a common type. If no implicit conversion is available and the operands are of different
 * types, the particular result is FALSE. See the discussion on data type precedence in Table 123
 * for more information how to convert operands of different types.
 */
function checkBetween(filterContext: FilterContext, filter: FilterEvaluation, filteredOperands: FilterOperand[]): FilterResult {
    const [operandA, operandLow, operandHigh] = filteredOperands.map((operand) => evaluateOperand(filterContext, filter, operand));
    if (operandA === null || operandLow === null || operandHigh === null) {
        return null;
    }
    return isLessThanOrEqual(operandLow, operandA) && isLessThanOrEqual(operandA, operandHigh);
}

/**
 * InList (OPC UA Part 4 - 7.7.4)
 * TRUE if operand[0] is equal to one or more of the remaining operands.
 * The Equals Operator is evaluated for operand[0] and each remaining operand in the
 * list. If any Equals evaluation is TRUE, InList returns TRUE.
 *
 * With no remaining operand there is nothing operand[0] can equal, so the result is
 * FALSE: an "InList(ConditionId)" with an empty list is how an alarm collector starts
 * (the OPC Foundation CTT creates it that way and fills the list with
 * ModifyMonitoredItems), not a malformed element.
 */
function checkInList(filterContext: FilterContext, filter: FilterEvaluation, filteredOperands: FilterOperand[]): FilterResult {
    if (filteredOperands.length < 2) {
        return false;
    }
    const value = resolveValue(filterContext, filter, filteredOperands[0]);
    let result: FilterResult = false;
    for (const operand of filteredOperands.slice(1)) {
        const isEqualOperand = isEqual(filter, value, resolveValue(filterContext, filter, operand));
        if (isEqualOperand) {
            return true;
        }
        if (isEqualOperand === null) {
            result = null; // as Or: TRUE if another operand is equal, NULL if not
        }
    }
    return result;
}

// TRUE if the operand is a null value, or a StatusCode in place of the value
function checkIsNull(filterContext: FilterContext, filter: FilterEvaluation, filteredOperands: FilterOperand[]): FilterResult {
    return evaluateOperand(filterContext, filter, filteredOperands[0]) === null;
}

// TRUE if operand[0] matches the pattern of operand[1]; FALSE if one of them does not convert to a String
function checkLike(filterContext: FilterContext, filter: FilterEvaluation, filteredOperands: FilterOperand[]): FilterResult {
    const operandA = evaluateOperand(filterContext, filter, filteredOperands[0]);
    const operandB = evaluateOperand(filterContext, filter, filteredOperands[1]);
    if (operandA === null || operandB === null) {
        return null;
    }
    const text = toImplicitString(toVariant(operandA));
    const pattern = toImplicitString(toVariant(operandB));
    return text === null || pattern === null ? false : matchLike(text, pattern);
}

function evaluateCast(filterContext: FilterContext, filter: FilterEvaluation, filteredOperands: FilterOperand[]): Variant | null {
    const value = evaluateOperand(filterContext, filter, filteredOperands[0], true);
    const dataType = evaluateOperand(filterContext, filter, filteredOperands[1]);
    if (value === null || dataType === null) {
        return null;
    }
    if (value instanceof Variant && isArray(value) && !takeArrayElements(filter, value.value.length)) {
        return null;
    }
    return castVariant(filterContext, toVariant(value), toVariant(dataType));
}

function evaluateBitwise(
    filterContext: FilterContext,
    filter: FilterEvaluation,
    filteredOperands: FilterOperand[],
    operation: (a: bigint, b: bigint) => bigint
): Variant | null {
    const operandA = evaluateOperand(filterContext, filter, filteredOperands[0]);
    const operandB = evaluateOperand(filterContext, filter, filteredOperands[1]);
    return operandA === null || operandB === null ? null : bitwise(toVariant(operandA), toVariant(operandB), operation);
}

const givesValue = (operator: FilterOperator | undefined): boolean =>
    operator === FilterOperator.Cast || operator === FilterOperator.BitwiseAnd || operator === FilterOperator.BitwiseOr;

function checkFilterAtIndex(filterContext: FilterContext, filter: FilterEvaluation, index: number): ElementResult {
    const cached = filter.results.get(index);
    if (cached !== undefined) {
        return cached;
    }
    const evaluated = evaluateElementAtIndex(filterContext, filter, index);
    // the element that uses a missing value is the one that is FALSE
    const isFalse = evaluated === null && filter.nullIsFalse && !givesValue(filter.contentFilter.elements?.[index]?.filterOperator);
    const result = isFalse ? false : evaluated;
    filter.results.set(index, result);
    return result;
}

function evaluateElementAtIndex(filterContext: FilterContext, filter: FilterEvaluation, index: number): ElementResult {
    const elements = filter.contentFilter.elements;
    if (!elements || elements.length === 0) {
        return true;
    }
    const element = elements[index];

    /* c8 ignore start */
    if (!element) {
        return true;
    }
    /* c8 ignore stop */
    const filterOperands = (element.filterOperands as FilterOperand[] | null) || [];

    switch (element.filterOperator) {
        case FilterOperator.Equals:
            return checkEquals(filterContext, filter, filterOperands);
        case FilterOperator.LessThan:
            return checkComparison(filterContext, filter, filterOperands, isLessThan);
        case FilterOperator.LessThanOrEqual:
            return checkComparison(filterContext, filter, filterOperands, isLessThanOrEqual);
        case FilterOperator.GreaterThan:
            return checkComparison(filterContext, filter, filterOperands, (a, b) => isLessThan(b, a));
        case FilterOperator.GreaterThanOrEqual:
            return checkComparison(filterContext, filter, filterOperands, (a, b) => isLessThanOrEqual(b, a));
        case FilterOperator.Between:
            return checkBetween(filterContext, filter, filterOperands);

        case FilterOperator.And:
            return checkAnd(filterContext, filter, filterOperands);
        case FilterOperator.Or:
            return checkOr(filterContext, filter, filterOperands);
        case FilterOperator.Not:
            return checkNot(filterContext, filter, filterOperands);

        case FilterOperator.OfType:
            return checkOfType(filterContext, element.filterOperands?.[0] ?? null);
        case FilterOperator.InList:
            return checkInList(filterContext, filter, filterOperands);

        case FilterOperator.IsNull:
            return checkIsNull(filterContext, filter, filterOperands);
        case FilterOperator.Like:
            return checkLike(filterContext, filter, filterOperands);
        case FilterOperator.Cast:
            return evaluateCast(filterContext, filter, filterOperands);
        case FilterOperator.BitwiseAnd:
            return evaluateBitwise(filterContext, filter, filterOperands, (a, b) => a & b);
        case FilterOperator.BitwiseOr:
            return evaluateBitwise(filterContext, filter, filterOperands, (a, b) => a | b);
        default:
            // from Spec  OPC Unified Architecture, Part 4 133 Release 1.04
            //  Any basic FilterOperator in Table 119 may be used in the whereClause, however, only the
            //  OfType_14 FilterOperator from Table 120 is permitted.
            warningLog(`checkFilter: operator ${FilterOperator[element.filterOperator]} is currently not supported in filter`);
            return false;
    }
}

// Number of operands each FilterOperator expects, as per OPC UA Part 4 - Table 118 / Table 119.
// `max = Infinity` is used for the variadic InList operator. Operators not listed here are
// not subject to an operand-count check.
//
// InList is 1..n, not 2..n: Part 4 7.7.4 defines it by its evaluation ("TRUE if operand[0] is
// equal to one or more of the remaining operands"), which with no remaining operand is FALSE,
// not an error. The OPC Foundation CTT's alarm collector monitors the Server object with
// "InList(ConditionId)" and no list, then grows the list with ModifyMonitoredItems; refusing
// the element with BadFilterOperandCountMismatch failed every Alarms and Conditions unit at
// its initialize step. An InList with no operand at all is still malformed.
const operandCountByOperator: { [operator: number]: { min: number; max: number } } = {
    [FilterOperator.Equals]: { min: 2, max: 2 },
    [FilterOperator.IsNull]: { min: 1, max: 1 },
    [FilterOperator.GreaterThan]: { min: 2, max: 2 },
    [FilterOperator.LessThan]: { min: 2, max: 2 },
    [FilterOperator.GreaterThanOrEqual]: { min: 2, max: 2 },
    [FilterOperator.LessThanOrEqual]: { min: 2, max: 2 },
    [FilterOperator.Like]: { min: 2, max: 2 },
    [FilterOperator.Not]: { min: 1, max: 1 },
    [FilterOperator.Between]: { min: 3, max: 3 },
    [FilterOperator.InList]: { min: 1, max: Number.POSITIVE_INFINITY },
    [FilterOperator.And]: { min: 2, max: 2 },
    [FilterOperator.Or]: { min: 2, max: 2 },
    [FilterOperator.Cast]: { min: 2, max: 2 },
    [FilterOperator.BitwiseAnd]: { min: 2, max: 2 },
    [FilterOperator.BitwiseOr]: { min: 2, max: 2 },
    [FilterOperator.InView]: { min: 1, max: 1 },
    [FilterOperator.OfType]: { min: 1, max: 1 },
    [FilterOperator.RelatedTo]: { min: 6, max: 6 }
};

/**
 * Validate the structure of a ContentFilter, returning a precise StatusCode (Good when valid).
 *
 * The following OPC UA Part 4 - 7.7 rules are enforced over the elements that are reachable from the
 * starting element (index 0); elements that cannot be traced back to the starting element are
 * ignored (7.7.1):
 *  - each operator carries the number of operands defined by Table 118 / Table 119, otherwise
 *    `BadFilterOperandCountMismatch` ("Extra operands for any operator shall result in an error");
 *  - each ElementOperand references an existing element (in-bounds), otherwise
 *    `BadFilterElementInvalid`;
 *  - the reference graph is acyclic, otherwise `BadFilterElementInvalid` ("The evaluation shall not
 *    introduce loops").
 *
 * The traversal is iterative so that validating a deeply-nested filter cannot itself exhaust the
 * stack.
 */
export function validateContentFilter(filter: ContentFilter): StatusCode {
    const elements = (filter.elements as ContentFilterElement[] | null) || [];
    const n = elements.length;
    if (n === 0) {
        return StatusCodes.Good;
    }

    // inspect a single element: validate its operand count and collect the in-bounds indices it
    // references through ElementOperands. `status` is non-Good when the element is malformed.
    const inspect = (elementIndex: number): { targets: number[]; status: StatusCode } => {
        const element = elements[elementIndex];
        // an element of the array may be null/undefined (e.g. a null ExtensionObject); see checkFilterAtIndex
        if (!element) {
            return { targets: [], status: StatusCodes.Good };
        }
        const operands = (element.filterOperands as FilterOperand[] | null) || [];
        const expected = operandCountByOperator[element.filterOperator];
        if (expected && (operands.length < expected.min || operands.length > expected.max)) {
            warningLog(
                `checkFilter: operator ${FilterOperator[element.filterOperator]} of element #${elementIndex} ` +
                    `has ${operands.length} operand(s), expected ${expected.min}${
                        expected.max === expected.min ? "" : `..${expected.max === Number.POSITIVE_INFINITY ? "n" : expected.max}`
                    }`
            );
            return { targets: [], status: StatusCodes.BadFilterOperandCountMismatch };
        }
        const targets: number[] = [];
        for (const operand of operands) {
            if (operand instanceof ElementOperand) {
                const index = operand.index;
                if (index < 0 || index >= n) {
                    warningLog(
                        `checkFilter: ElementOperand of element #${elementIndex} references out-of-bounds element #${index} ` +
                            `(elements.length = ${n})`
                    );
                    return { targets: [], status: StatusCodes.BadFilterElementInvalid };
                }
                targets.push(index);
            }
        }
        return { targets, status: StatusCodes.Good };
    };

    // 0 = unvisited, 1 = on the current DFS path, 2 = fully explored
    const color = new Array<number>(n).fill(0);

    const root = inspect(0);
    if (root.status.isNot(StatusCodes.Good)) {
        return root.status;
    }
    color[0] = 1;
    const stack: Array<{ node: number; targets: number[]; pos: number }> = [{ node: 0, targets: root.targets, pos: 0 }];

    while (stack.length > 0) {
        const frame = stack[stack.length - 1];
        if (frame.pos >= frame.targets.length) {
            color[frame.node] = 2;
            stack.pop();
            continue;
        }
        const next = frame.targets[frame.pos++];
        if (color[next] === 1) {
            // a back edge to an element still on the current path -> cycle
            warningLog(`checkFilter: cyclic ElementOperand reference detected involving element #${next}`);
            return StatusCodes.BadFilterElementInvalid;
        }
        if (color[next] === 0) {
            const r = inspect(next);
            if (r.status.isNot(StatusCodes.Good)) {
                return r.status;
            }
            color[next] = 1;
            stack.push({ node: next, targets: r.targets, pos: 0 });
        }
    }
    return StatusCodes.Good;
}

export interface CheckFilterOptions {
    /**
     * true: an element that has no value for one of its operands is FALSE and not NULL, so its Not is TRUE.
     * It is for an event that the server makes itself and that has none of the fields a client can name.
     */
    nullIsFalse?: boolean;
}

export function checkFilter(filterContext: FilterContext, contentFilter: ContentFilter, options?: CheckFilterOptions): boolean {
    if (validateContentFilter(contentFilter).isNot(StatusCodes.Good)) {
        return false;
    }
    const evaluation = { contentFilter, results: new Map(), nullIsFalse: options?.nullIsFalse ?? false };
    // a filter that is NULL after its evaluation counts as FALSE (Part 4 - 7.7)
    const result = checkFilterAtIndex(filterContext, evaluation, 0);
    return _coerceToBoolean(result) === true;
}

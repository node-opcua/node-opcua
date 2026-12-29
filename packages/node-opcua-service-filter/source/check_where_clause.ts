import { NodeClass } from "node-opcua-data-model";
import { make_warningLog } from "node-opcua-debug";
import type { ExtensionObject } from "node-opcua-extension-object";
import { type NodeId, sameNodeId } from "node-opcua-nodeid";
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
import { DataType, Variant } from "node-opcua-variant";
//
import type { FilterContext } from "./filter_context.js";
import { resolveOperand } from "./resolve_operand.js";

const warningLog = make_warningLog("Filter");

// One evaluation of a ContentFilter against one event. An element may be referenced by several
// ElementOperands (a shared reference is a valid acyclic graph), and its result does not change
// during the evaluation: caching it keeps the cost linear in the filter size. Without the cache,
// a chain of N elements of the form And(e[i+1], e[i+1]) costs 2^N evaluations.
interface FilterEvaluation {
    contentFilter: ContentFilter;
    results: Map<number, boolean>;
}

function _coerceToBoolean(value: Variant | string | number | null): boolean {
    if (value instanceof Variant) {
        return !!value.value;
    }
    return !!value;
}
// a value that is null, or that is not a scalar of its data type, gives NaN: no ordering is true for it
function _coerceToCompareable(value: Variant): string | number {
    if (value instanceof Variant) {
        switch (value.dataType) {
            case DataType.String:
                return value.value;
            case DataType.Byte:
            case DataType.SByte:
            case DataType.Int16:
            case DataType.Int32:
            case DataType.UInt16:
            case DataType.UInt32:
                return value.value;
            case DataType.Double:
                return value.value;
            case DataType.DateTime:
                return value.value instanceof Date ? value.value.getTime() : Number.NaN;
            case DataType.Guid:
                return typeof value.value === "string" ? value.value.toLowerCase() : Number.NaN;
            case DataType.ByteString:
                return value.value ? value.value.toString("hex") : Number.NaN;
            case DataType.XmlElement:
                return value.value;
            case DataType.LocalizedText:
                return value.value?.text ?? Number.NaN;
            case DataType.QualifiedName:
                return value.value?.name ?? Number.NaN; // not sure about this one
            default:
                return "";
        }
    }
    return "";
}

function _coerceToEqualable(value: Variant): Variant {
    return value;
}
// TIn varies by call site: most coerce functions only ever see a Variant (from an
// AttributeOperand/SimpleAttributeOperand/LiteralOperand), but an ElementOperand resolves
// through checkFilterAtIndex and produces a boolean instead. Rather than force every coerce
// function to declare a Variant | boolean | null param it mostly doesn't need, TIn is
// inferred from whichever coerce function is actually passed, and the casts below make that
// call-site contract explicit instead of silently typing the whole function `any`.
function evaluateOperand<TIn, T>(
    filterContext: FilterContext,
    filter: FilterEvaluation,
    operand: FilterOperand,
    coerce: (value: TIn) => T
): T {
    if (operand instanceof AttributeOperand) {
        return coerce(resolveOperand(filterContext, operand) as TIn);
    } else if (operand instanceof SimpleAttributeOperand) {
        return coerce(resolveOperand(filterContext, operand) as TIn);
    } else if (operand instanceof LiteralOperand) {
        return coerce(operand.value as TIn);
    } else if (operand instanceof ElementOperand) {
        const index = operand.index;
        return coerce(checkFilterAtIndex(filterContext, filter, index) as TIn);
    }
    // istanbul ignore
    return coerce(null as TIn);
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

function checkNot(filterContext: FilterContext, filter: FilterEvaluation, filteredOperands: FilterOperand[]): boolean {
    const operandA = evaluateOperand(filterContext, filter, filteredOperands[0], _coerceToBoolean);
    return !operandA;
}

function checkOr(filterContext: FilterContext, filter: FilterEvaluation, filteredOperands: FilterOperand[]): boolean {
    const operandA = evaluateOperand(filterContext, filter, filteredOperands[0], _coerceToBoolean);
    const operandB = evaluateOperand(filterContext, filter, filteredOperands[1], _coerceToBoolean);
    return operandA || operandB;
}
/**
 *
 * TRUE if operand[0] and operand[1] are TRUE.
 * The following restrictions apply to the operands:
 *  [0]: Any operand that resolves to a Boolean.
 *
 *   [1]: Any operand that resolves to a Boolean.
 * If any operand cannot be resolved to a Boolean it is considered a NULL. See below for a discussion on the handling of NULL.
 */
function checkAnd(filterContext: FilterContext, filter: FilterEvaluation, filteredOperands: FilterOperand[]): boolean {
    const operandA = evaluateOperand(filterContext, filter, filteredOperands[0], _coerceToBoolean);
    const operandB = evaluateOperand(filterContext, filter, filteredOperands[1], _coerceToBoolean);
    return operandA && operandB;
}
function checkLessThan(filterContext: FilterContext, filter: FilterEvaluation, filteredOperands: FilterOperand[]): boolean {
    const operandA = evaluateOperand(filterContext, filter, filteredOperands[0], _coerceToCompareable);
    const operandB = evaluateOperand(filterContext, filter, filteredOperands[1], _coerceToCompareable);
    return operandA < operandB;
}

function checkLessThanOrEqual(filterContext: FilterContext, filter: FilterEvaluation, filteredOperands: FilterOperand[]): boolean {
    const operandA = evaluateOperand(filterContext, filter, filteredOperands[0], _coerceToCompareable);
    const operandB = evaluateOperand(filterContext, filter, filteredOperands[1], _coerceToCompareable);
    return operandA <= operandB;
}

function checkGreaterThan(filterContext: FilterContext, filter: FilterEvaluation, filteredOperands: FilterOperand[]): boolean {
    const operandA = evaluateOperand(filterContext, filter, filteredOperands[0], _coerceToCompareable);
    const operandB = evaluateOperand(filterContext, filter, filteredOperands[1], _coerceToCompareable);
    return operandA > operandB;
}

function checkGreaterThanOrEqual(
    filterContext: FilterContext,
    filter: FilterEvaluation,
    filteredOperands: FilterOperand[]
): boolean {
    const operandA = evaluateOperand(filterContext, filter, filteredOperands[0], _coerceToCompareable);
    const operandB = evaluateOperand(filterContext, filter, filteredOperands[1], _coerceToCompareable);
    return operandA >= operandB;
}

const isNullValue = (v: Variant): boolean => v.value === null || v.value === undefined;

// the operands come from the client and from the event: they can have two different data types, and a null value
const isVariantEqual = (a: Variant | null, b: Variant | null): boolean => {
    if (!a || !b) {
        return false; // an operand that does not resolve
    }
    switch (a.dataType) {
        case DataType.Null:
            return b.dataType === DataType.Null;
        case DataType.Boolean:
            return a.value === b.value;
        case DataType.Byte:
        case DataType.SByte:
        case DataType.Int16:
        case DataType.Int32:
        case DataType.UInt16:
        case DataType.UInt32:
            return a.value === b.value;
        case DataType.Double:
            return a.value === b.value;
        case DataType.String:
            return a.value === b.value;
        case DataType.NodeId:
            if (isNullValue(a) || isNullValue(b)) {
                return a.dataType === b.dataType && isNullValue(a) && isNullValue(b);
            }
            return sameNodeId(a.value as NodeId, b.value as NodeId);
        case DataType.DateTime:
            if (a.value instanceof Date && b.value instanceof Date) {
                return a.value.getTime() === b.value.getTime();
            }
            return a.dataType === b.dataType && isNullValue(a) && isNullValue(b);
        case DataType.Guid:
            return `${a.value || ""}`.toLowerCase() === `${b.value || ""}`.toLowerCase();
        case DataType.ByteString:
            if (b.dataType !== DataType.ByteString) {
                return false;
            }
            if (isNullValue(a) || isNullValue(b)) {
                return isNullValue(a) && isNullValue(b);
            }
            return a.value.toString("hex") === b.value.toString("hex");
        case DataType.XmlElement:
            return a.value === b.value;
        case DataType.LocalizedText:
            return a.value?.text === b.value?.text;
        case DataType.QualifiedName:
            return a.value?.namespaceIndex === b.value?.namespaceIndex && a.value?.name === b.value?.name;
        case DataType.ExtensionObject:
            console.log("isVariantEqual: Not implemented for DataType.ExtensionObject");
            return false;
        default:
            return false; // not sure how to do
    }
};

function checkEquals(filterContext: FilterContext, filter: FilterEvaluation, filteredOperands: FilterOperand[]): boolean {
    const operandA = evaluateOperand(filterContext, filter, filteredOperands[0], _coerceToEqualable);
    const operandB = evaluateOperand(filterContext, filter, filteredOperands[1], _coerceToEqualable);
    return isVariantEqual(operandA, operandB);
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
function checkBetween(filterContext: FilterContext, filter: FilterEvaluation, filteredOperands: FilterOperand[]): boolean {
    const operandA = evaluateOperand(filterContext, filter, filteredOperands[0], _coerceToCompareable);
    const operandLow = evaluateOperand(filterContext, filter, filteredOperands[1], _coerceToCompareable);
    const operandHigh = evaluateOperand(filterContext, filter, filteredOperands[2], _coerceToCompareable);
    return operandA >= operandLow && operandA <= operandHigh;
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
function checkInList(context: FilterContext, filterOperands: FilterOperand[]): boolean {
    if (filterOperands.length < 2) {
        return false;
    }
    const operand0 = filterOperands[0];

    /* c8 ignore start */
    if (!(operand0 instanceof SimpleAttributeOperand)) {
        // unsupported case
        warningLog(`FilterOperator.InList operand0 is not a SimpleAttributeOperand ${operand0.constructor.name}`);
        return false;
    }
    /* c8 ignore stop */
    const value = resolveOperand(context, operand0);

    /* c8 ignore start */
    if (value.dataType !== DataType.NodeId) {
        return false;
    }
    /* c8 ignore stop */

    const nodeId: NodeId | null = value.value as NodeId;

    /* c8 ignore start */
    if (!nodeId) {
        return false;
    }
    /* c8 ignore stop */

    function _is(nodeId1: NodeId, operandX: LiteralOperand): boolean {
        if (operandX.value.dataType !== DataType.NodeId) {
            return false;
        }
        const nodeId2 = operandX.value.value as NodeId;
        const nodeClass = context.getNodeClass(nodeId2);
        if (nodeClass === NodeClass.Unspecified) {
            return false;
        }
        return sameNodeId(nodeId1, nodeId2);
    }

    for (let i = 1; i < filterOperands.length; i++) {
        const filterOperand = filterOperands[i];
        if (filterOperand instanceof LiteralOperand && _is(nodeId, filterOperand)) {
            return true;
        }
    }
    return false;
}

function checkFilterAtIndex(filterContext: FilterContext, filter: FilterEvaluation, index: number): boolean {
    const cached = filter.results.get(index);
    if (cached !== undefined) {
        return cached;
    }
    const result = evaluateElementAtIndex(filterContext, filter, index);
    filter.results.set(index, result);
    return result;
}

function evaluateElementAtIndex(filterContext: FilterContext, filter: FilterEvaluation, index: number): boolean {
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
            return checkLessThan(filterContext, filter, filterOperands);
        case FilterOperator.LessThanOrEqual:
            return checkLessThanOrEqual(filterContext, filter, filterOperands);
        case FilterOperator.GreaterThan:
            return checkGreaterThan(filterContext, filter, filterOperands);
        case FilterOperator.GreaterThanOrEqual:
            return checkGreaterThanOrEqual(filterContext, filter, filterOperands);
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
            return checkInList(filterContext, filterOperands);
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

export function checkFilter(filterContext: FilterContext, contentFilter: ContentFilter): boolean {
    if (validateContentFilter(contentFilter).isNot(StatusCodes.Good)) {
        return false;
    }
    return checkFilterAtIndex(filterContext, { contentFilter, results: new Map() }, 0);
}

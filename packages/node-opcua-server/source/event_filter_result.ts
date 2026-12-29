/**
 * @module node-opcua-server
 */
import type { BaseNode, UAObjectType } from "node-opcua-address-space";
import { checkSelectClauses, type EventFilter } from "node-opcua-service-filter";
import { ContentFilterResult, EventFilterResult } from "node-opcua-types";
import type { CompactMonitorableNode } from "./monitorable_node.js";

/** the result of each select clause of an EventFilter (OPC 10000-4 7.22.3, Table 144); null when it is not known */
export function analyzeEventFilterResult(node: BaseNode, eventFilter: EventFilter): EventFilterResult | null {
    const compactNode = node as Pick<CompactMonitorableNode, "analyzeEventFilter">;
    if (compactNode.analyzeEventFilter) {
        // a node of a session worker: the engine, where the event types are, checked the filter
        return compactNode.analyzeEventFilter(eventFilter) ?? null;
    }
    if (!node.addressSpace) {
        return null; // a node of a compact address space: the event types are not reached from it
    }
    return new EventFilterResult({
        selectClauseDiagnosticInfos: [],
        selectClauseResults: checkSelectClauses(node as UAObjectType, eventFilter.selectClauses || []),
        whereClauseResult: new ContentFilterResult()
    });
}

/** OPC 10000-4 Table 143: "At least one valid clause shall be specified" */
export function hasValidSelectClause(result: EventFilterResult | null): boolean {
    return !result?.selectClauseResults || result.selectClauseResults.some((statusCode) => statusCode.isGood());
}

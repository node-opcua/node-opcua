/**
 * @module node-opcua-address-space
 *
 * Bridge between the historical-data-node logic and a HistoryStore port.
 *
 * All the "how to talk to the port" glue lives here, so that
 * `address_space_historical_data_node.ts` stays about the OPC UA semantics (time-domain
 * rules, bounding values, continuation points) and the legacy in-memory historian:
 * it only decides *whether* a store is installed, and calls into this module.
 */
import type { RawHistoryQuery } from "node-opcua-address-space-base";
import type { DataValue } from "node-opcua-data-value";
import { minDate } from "node-opcua-date-time";
import { make_warningLog } from "node-opcua-debug";
import type { ReadRawModifiedDetails } from "node-opcua-service-history";
import type { CallbackT } from "node-opcua-status-code";
import type { UAVariableImpl } from "../ua_variable_impl.js";

const warningLog = make_warningLog("history_store_bridge");

/** async bound finders: look a bounding value up before/after a date */
export interface BoundFinders {
    findBefore: (date: Date) => Promise<DataValue | null>;
    findAfter: (date: Date) => Promise<DataValue | null>;
}

/**
 * hand a new value to the variable's history store. The monotonic-timestamp rule is domain
 * logic and stays in the core: it is applied (via the historian's `ensureMonotonic`) before
 * the port is called.
 */
export function pushToHistoryStore(node: UAVariableImpl, newDataValue: DataValue): void {
    const store = node.historyStore;
    if (!store) {
        throw new Error("pushToHistoryStore: no history store installed on " + node.nodeId.toString());
    }
    node.varHistorian?.ensureMonotonic?.(newDataValue);
    store.insert(node.nodeId, newDataValue).catch((err: Error) => {
        warningLog("history store insert failed for", node.nodeId.toString(), err.message);
    });
}

/**
 * read raw values through the variable's history store. The core has already normalized
 * the time domain (swap when endTime < startTime, minDate = unbounded): the port only
 * scans [startTime, endTime] in `order`, limited to `maxNumberToExtract` (0 = all).
 */
export function readRawFromHistoryStore(
    node: UAVariableImpl,
    historyReadRawModifiedDetails: ReadRawModifiedDetails,
    maxNumberToExtract: number,
    isReversed: boolean,
    reverseDataValue: boolean,
    callback: CallbackT<DataValue[]>
): void {
    const query: RawHistoryQuery = {
        startTime: historyReadRawModifiedDetails.startTime || minDate,
        endTime: historyReadRawModifiedDetails.endTime || minDate,
        limit: maxNumberToExtract,
        order: isReversed ? "desc" : "asc",
        isReadModified: historyReadRawModifiedDetails.isReadModified
    };
    const store = node.historyStore;
    if (!store) {
        callback(new Error("readRawFromHistoryStore: no history store installed on " + node.nodeId.toString()));
        return;
    }
    store
        .queryRaw(node.nodeId, query)
        .then((page) => {
            let values = page.values;
            if (reverseDataValue) {
                values = values.slice().reverse();
            }
            callback(null, values);
        })
        .catch((err: Error) => callback(err));
}

/**
 * the bound finders of a variable: from its history store when it implements them,
 * else from the legacy in-memory historian, else null (bounds then report
 * BadBoundNotSupported).
 */
export function boundFindersFor(node: UAVariableImpl): BoundFinders | null {
    const store = node.historyStore;
    if (store && store.findBoundBefore && store.findBoundAfter) {
        const findBoundBefore = store.findBoundBefore.bind(store);
        const findBoundAfter = store.findBoundAfter.bind(store);
        return {
            findBefore: (date: Date) => findBoundBefore(node.nodeId, date),
            findAfter: (date: Date) => findBoundAfter(node.nodeId, date)
        };
    }
    const historian = node.varHistorian;
    if (historian && historian.findBoundBefore && historian.findBoundAfter) {
        const findBoundBefore = historian.findBoundBefore.bind(historian);
        const findBoundAfter = historian.findBoundAfter.bind(historian);
        return {
            findBefore: async (date: Date) => findBoundBefore(date),
            findAfter: async (date: Date) => findBoundAfter(date)
        };
    }
    return null;
}

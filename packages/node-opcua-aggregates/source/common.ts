/**
 * @module node-opca-aggregates
 */
import { type ContinuationPoint, ContinuationPointManager, SessionContext, type UAVariable } from "node-opcua-address-space";
import { NodeClass } from "node-opcua-data-model";
import { DataValue } from "node-opcua-data-value";
import { coerceNodeId } from "node-opcua-nodeid";
import {
    countProcessedIntervals,
    type HistoryData,
    type HistoryReadResult,
    maxProcessedIntervals,
    ReadRawModifiedDetails
} from "node-opcua-service-history";
import { StatusCode } from "node-opcua-status-code";

import { getAggregateConfiguration } from "./aggregates.js";
import { type AggregateConfigurationOptionsEx, getInterval, type Interval } from "./interval.js";

/**
 * @internal
 */
function processAggregateData(
    node: UAVariable,
    processingInterval: number,
    startDate: Date,
    endDate: Date,
    dataValues: DataValue[],
    lambda: (interval: Interval, aggregateConfiguration: AggregateConfigurationOptionsEx) => DataValue,
    callback: (err: Error | null, dataValues?: DataValue[]) => void
) {
    const aggregateConfiguration = getAggregateConfiguration(node);

    const results: DataValue[] = [];

    const startTime = startDate.getTime();
    const intervalCount = countProcessedIntervals(startDate, endDate, processingInterval);

    // the intervals go forward in time: the search for an interval starts where the one before it starts
    let indexHint = 0;
    for (let i = 0; i < intervalCount; i++) {
        // 0 * Infinity is not a number: the first interval does not use the product
        const sourceTimestamp = new Date(i === 0 ? startTime : startTime + i * processingInterval);

        const interval = getInterval(sourceTimestamp, processingInterval, indexHint, dataValues);
        indexHint = interval.index >= 0 ? interval.index : dataValues.length;

        const dataValue = lambda(interval, aggregateConfiguration);

        /* c8 ignore start */
        if (!dataValue?.sourceTimestamp) {
            // const dataValue = interval.interpolatedValue(aggregateConfiguration);
            throw Error("invalid DataValue");
        }
        /* c8 ignore stop */
        results.push(dataValue);
        // debugLog(" => ", dataValue.sourceTimestamp.toISOString(), dataValue.statusCode.toString(), dataValue.value.value);
    }

    setImmediate(() => {
        callback(null, results);
    });
}

export function getAggregateData(
    node: UAVariable,
    processingInterval: number,
    startDate: Date,
    endDate: Date,
    lambda: (interval: Interval, aggregateConfiguration: AggregateConfigurationOptionsEx) => DataValue,
    callback: (err: Error | null, dataValues?: DataValue[]) => void
): void {
    /* c8 ignore start */
    if (node.nodeClass !== NodeClass.Variable) {
        callback(new Error("node must be UAVariable"));
        return;
    }
    /* c8 ignore stop */

    /* c8 ignore start */
    if (processingInterval <= 0) {
        callback(new Error("Invalid processing interval, shall be greater than 0"));
        return;
    }
    /* c8 ignore stop */

    if (countProcessedIntervals(startDate, endDate, processingInterval) > maxProcessedIntervals) {
        callback(new Error(`Too many intervals, shall be ${maxProcessedIntervals} or less`));
        return;
    }

    const continuationPointManager = new ContinuationPointManager();
    const context = new SessionContext({
        session: {
            continuationPointManager,
            getSessionId: () => coerceNodeId("i=0")
        }
    });
    const historyReadDetails = new ReadRawModifiedDetails({
        endTime: endDate,
        startTime: startDate,
        isReadModified: false,
        numValuesPerNode: 0
        // returnBounds: true,
    });
    const indexRange = null;
    const dataEncoding = null;
    const continuationPoint: ContinuationPoint | null = null;
    node.historyRead(
        context,
        historyReadDetails,
        indexRange,
        dataEncoding,
        { continuationPoint },
        (err: Error | null, result?: HistoryReadResult) => {
            /* c8 ignore start */
            if (err) {
                return callback(err);
            }
            /* c8 ignore stop */
            if (!result) {
                return callback(new Error("getAggregateData: expecting a result when err is null"));
            }
            const historyData = result.historyData as HistoryData;

            const dataValues = historyData.dataValues || [];

            processAggregateData(node, processingInterval, startDate, endDate, dataValues, lambda, callback);
        }
    );
}

export function interpolateValue(dataValue1: DataValue, dataValue2: DataValue, date: Date): DataValue {
    if (!dataValue1.sourceTimestamp || !dataValue2.sourceTimestamp) {
        throw new Error("interpolateValue: both dataValues must have a sourceTimestamp");
    }
    const t0 = dataValue1.sourceTimestamp.getTime();
    const t = date.getTime();
    const t1 = dataValue2.sourceTimestamp.getTime();
    const coef1 = (t - t0) / (t1 - t0);
    const coef2 = (t1 - t) / (t1 - t0);
    const value = dataValue1.value.clone();
    value.value = coef2 * dataValue1.value.value + coef1 * dataValue2.value.value;
    const statusCode = StatusCode.makeStatusCode(dataValue1.statusCode, "HistorianInterpolated");
    return new DataValue({
        sourceTimestamp: date,
        statusCode,
        value
    });
}

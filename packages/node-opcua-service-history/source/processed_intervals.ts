/**
 * @module node-opcua-service-history
 */

/**
 * The largest number of intervals that one HistoryRead with ReadProcessedDetails can ask for,
 * all its nodes together. The aggregate functions of node-opcua-aggregates use the same number
 * for one call.
 */
export const maxProcessedIntervals = 100_000;

/**
 * The number of intervals between two dates. The last interval can be shorter than the others.
 * A processing interval of 0 asks for one interval (OPC 10000-11, ReadProcessedDetails).
 */
export function countProcessedIntervals(startTime: Date, endTime: Date, processingInterval: number): number {
    const range = endTime.getTime() - startTime.getTime();
    if (!(range > 0)) {
        return 0;
    }
    if (!(processingInterval > 0)) {
        return 1;
    }
    return Math.max(1, Math.ceil(range / processingInterval));
}

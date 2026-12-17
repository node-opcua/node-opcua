/**
 * @module node-opcua-address-space-base
 *
 * Runtime helpers shared by HistoryStore adapters: comparison, cursor encoding and
 * range/bound scans over arrays of DataValue. Kept next to the port so every adapter
 * (in-memory, SQLite, PostgreSQL, time-series, ...) builds on the same keyset rules.
 *
 * @see HistoryStore, RawHistoryQuery, HistoryPage
 */
import type { DataValue } from "node-opcua-data-value";
import { isMinDate } from "node-opcua-date-time";

/**
 * ascending comparison of two DataValues by (sourceTimestamp, sourcePicoseconds).
 */
export function compareDataValuesAsc(a: DataValue, b: DataValue): number {
    const ta = a.sourceTimestamp?.getTime() ?? 0;
    const tb = b.sourceTimestamp?.getTime() ?? 0;
    if (ta !== tb) {
        return ta - tb;
    }
    return (a.sourcePicoseconds ?? 0) - (b.sourcePicoseconds ?? 0);
}

/**
 * the cursor of a value: its (sourceTimestamp, sourcePicoseconds) pair, keyset-pagination style.
 * Pass it back as the `cursor` of the next `queryRaw` call; the next page starts strictly after it.
 */
export function encodeCursor(dataValue: DataValue): string {
    return `${dataValue.sourceTimestamp?.getTime() ?? 0}_${dataValue.sourcePicoseconds ?? 0}`;
}

/**
 * decode a cursor produced by {@link encodeCursor}.
 */
export function decodeCursor(cursor: string): { ts: number; pico: number } {
    const [ts, pico] = cursor.split("_");
    return { ts: Number(ts), pico: Number(pico) };
}

/**
 * keep only the values inside the inclusive [startTime, endTime] domain
 * (a DateTime min value on either side means unbounded).
 */
export function filterRange(values: DataValue[], startTime: Date, endTime: Date): DataValue[] {
    const startMs = !startTime || isMinDate(startTime) ? Number.NEGATIVE_INFINITY : startTime.getTime();
    const endMs = !endTime || isMinDate(endTime) ? Number.POSITIVE_INFINITY : endTime.getTime();
    return values.filter((dv) => {
        const ts = dv.sourceTimestamp?.getTime() ?? 0;
        return ts >= startMs && ts <= endMs;
    });
}

/**
 * keep only the values strictly after `cursor` in the query direction.
 */
export function applyCursor(values: DataValue[], order: "asc" | "desc", cursor: string): DataValue[] {
    const { ts, pico } = decodeCursor(cursor);
    return values.filter((dv) => {
        const t = dv.sourceTimestamp?.getTime() ?? 0;
        const p = dv.sourcePicoseconds ?? 0;
        return order === "asc" ? t > ts || (t === ts && p > pico) : t < ts || (t === ts && p < pico);
    });
}

/**
 * the most recent value with a sourceTimestamp strictly before `date`, scanning an
 * ascending-sorted array. Returns null when there is none.
 */
export function findBoundBeforeIn(values: DataValue[], date: Date): DataValue | null {
    const timeMs = date.getTime();
    let result: DataValue | null = null;
    for (const dataValue of values) {
        if ((dataValue.sourceTimestamp?.getTime() ?? 0) >= timeMs) {
            break;
        }
        result = dataValue;
    }
    return result;
}

/**
 * the oldest value with a sourceTimestamp strictly after `date`, scanning an
 * ascending-sorted array. Returns null when there is none.
 */
export function findBoundAfterIn(values: DataValue[], date: Date): DataValue | null {
    const timeMs = date.getTime();
    for (const dataValue of values) {
        if ((dataValue.sourceTimestamp?.getTime() ?? 0) > timeMs) {
            return dataValue;
        }
    }
    return null;
}

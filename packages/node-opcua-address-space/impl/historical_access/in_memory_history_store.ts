/**
 * @module node-opcua-address-space
 *
 * The default HistoryStore adapter: timelines kept in memory, one per variable.
 * This is the adapter the legacy in-memory historian is being replaced with; it
 * implements the same port a SQL or time-series adapter would.
 *
 * @see HistoryStore
 */
import type { HistoryPage, HistoryStore, RawHistoryQuery } from "node-opcua-address-space-base";
import type { DataValue } from "node-opcua-data-value";
import { isMinDate } from "node-opcua-date-time";
import type { NodeId } from "node-opcua-nodeid";

/** options of {@link InMemoryHistoryStore} */
export interface InMemoryHistoryStoreOptions {
    /**
     * maximum number of values kept per variable, oldest trimmed from the head.
     * 0 (the default) keeps everything.
     */
    maxValuesPerNode?: number;
}

/**
 * ascending comparison of two DataValues by (sourceTimestamp, sourcePicoseconds).
 * @internal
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
 * @internal
 */
export function encodeCursor(dataValue: DataValue): string {
    return `${dataValue.sourceTimestamp?.getTime() ?? 0}_${dataValue.sourcePicoseconds ?? 0}`;
}

/**
 * decode a cursor produced by {@link encodeCursor}.
 * @internal
 */
export function decodeCursor(cursor: string): { ts: number; pico: number } {
    const [ts, pico] = cursor.split("_");
    return { ts: Number(ts), pico: Number(pico) };
}

/**
 * keep only the values inside the inclusive [startTime, endTime] domain (minDate = unbounded).
 * @internal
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
 * @internal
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
 * In-memory HistoryStore: one time-ordered array of DataValues per variable, oldest first.
 * Values are expected to arrive with increasing sourceTimestamp (the core enforces it before
 * calling the port), so `insert` appends at the tail.
 *
 * This is the zero-configuration default. For durable or large histories, use a
 * database-backed adapter behind a {@link BufferedHistoryStore} instead.
 *
 * @example
 * ```ts
 * const store = new InMemoryHistoryStore();
 * installHistoryStore(addressSpace, store);
 * ```
 */
export class InMemoryHistoryStore implements HistoryStore {
    private readonly _timelines = new Map<string, DataValue[]>();
    private readonly _maxValuesPerNode: number;

    /**
     * @param options.maxValuesPerNode maximum number of values kept per variable,
     *        oldest trimmed from the head. 0 (default) keeps everything.
     */
    constructor(options: InMemoryHistoryStoreOptions = {}) {
        this._maxValuesPerNode = options.maxValuesPerNode ?? 0;
    }

    private _timeline(nodeId: NodeId): DataValue[] {
        const key = nodeId.toString();
        let timeline = this._timelines.get(key);
        if (!timeline) {
            timeline = [];
            this._timelines.set(key, timeline);
        }
        return timeline;
    }

    /**
     * appends a value to the variable's timeline, trimming the head past maxValuesPerNode.
     * @see HistoryWriter.insert
     */
    public async insert(nodeId: NodeId, value: DataValue): Promise<void> {
        const timeline = this._timeline(nodeId);
        timeline.push(value);
        if (this._maxValuesPerNode > 0 && timeline.length > this._maxValuesPerNode) {
            timeline.splice(0, timeline.length - this._maxValuesPerNode);
        }
    }

    /** @inheritdoc */
    public async insertBatch(nodeId: NodeId, values: DataValue[]): Promise<void> {
        for (const value of values) {
            await this.insert(nodeId, value);
        }
    }

    /** @inheritdoc */
    public async queryRaw(nodeId: NodeId, query: RawHistoryQuery, cursor?: string): Promise<HistoryPage> {
        const timeline = this._timelines.get(nodeId.toString()) ?? [];
        let values = filterRange(timeline, query.startTime, query.endTime);
        if (query.order === "desc") {
            values = values.slice().reverse();
        }
        if (cursor) {
            values = applyCursor(values, query.order, cursor);
        }
        const limit = query.limit > 0 ? query.limit : values.length;
        const page = values.slice(0, limit);
        const hasMore = values.length > limit;
        return {
            values: page,
            hasMore,
            cursor: hasMore && page.length > 0 ? encodeCursor(page[page.length - 1]) : undefined
        };
    }

    /** @inheritdoc */
    public async findBoundBefore(nodeId: NodeId, date: Date): Promise<DataValue | null> {
        const timeline = this._timelines.get(nodeId.toString()) ?? [];
        const timeMs = date.getTime();
        let result: DataValue | null = null;
        for (const dataValue of timeline) {
            if ((dataValue.sourceTimestamp?.getTime() ?? 0) >= timeMs) {
                break;
            }
            result = dataValue;
        }
        return result;
    }

    /** @inheritdoc */
    public async findBoundAfter(nodeId: NodeId, date: Date): Promise<DataValue | null> {
        const timeline = this._timelines.get(nodeId.toString()) ?? [];
        const timeMs = date.getTime();
        for (const dataValue of timeline) {
            if ((dataValue.sourceTimestamp?.getTime() ?? 0) > timeMs) {
                return dataValue;
            }
        }
        return null;
    }

    /** @inheritdoc */
    public async startOfArchive(nodeId: NodeId): Promise<Date | null> {
        const timeline = this._timelines.get(nodeId.toString()) ?? [];
        return timeline.length > 0 ? (timeline[0].sourceTimestamp ?? null) : null;
    }

    /** clears every timeline */
    public async dispose(): Promise<void> {
        this._timelines.clear();
    }
}

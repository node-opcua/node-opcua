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
import { applyCursor, encodeCursor, filterRange, findBoundAfterIn, findBoundBeforeIn } from "node-opcua-address-space-base";
import type { DataValue } from "node-opcua-data-value";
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
    /** earliest sourceTimestamp (ms) per variable; timelines are in insertion order (backfill
     *  may append older values), so the head is NOT reliably the oldest */
    private readonly _minTs = new Map<string, number>();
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
        const key = nodeId.toString();
        const timeline = this._timeline(nodeId);
        timeline.push(value);
        const ts = value.sourceTimestamp?.getTime();
        if (ts !== undefined) {
            const min = this._minTs.get(key);
            if (min === undefined || ts < min) {
                this._minTs.set(key, ts);
            }
        }
        if (this._maxValuesPerNode > 0 && timeline.length > this._maxValuesPerNode) {
            timeline.splice(0, timeline.length - this._maxValuesPerNode);
            // the trim may have dropped the oldest: recompute this variable's min
            let min: number | undefined;
            for (const dv of timeline) {
                const t = dv.sourceTimestamp?.getTime();
                if (t !== undefined && (min === undefined || t < min)) {
                    min = t;
                }
            }
            if (min === undefined) {
                this._minTs.delete(key);
            } else {
                this._minTs.set(key, min);
            }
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
        return findBoundBeforeIn(this._timelines.get(nodeId.toString()) ?? [], date);
    }

    /** @inheritdoc */
    public async findBoundAfter(nodeId: NodeId, date: Date): Promise<DataValue | null> {
        return findBoundAfterIn(this._timelines.get(nodeId.toString()) ?? [], date);
    }

    /** @inheritdoc */
    public async startOfArchive(nodeId: NodeId): Promise<Date | null> {
        const min = this._minTs.get(nodeId.toString());
        return min === undefined ? null : new Date(min);
    }

    /** @inheritdoc */
    public async oldestStoredTimestamp(): Promise<Date | null> {
        let min: number | undefined;
        for (const t of this._minTs.values()) {
            if (min === undefined || t < min) {
                min = t;
            }
        }
        return min === undefined ? null : new Date(min);
    }

    /** clears every timeline */
    public async dispose(): Promise<void> {
        this._timelines.clear();
        this._minTs.clear();
    }
}

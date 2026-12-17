/**
 * @module node-opcua-address-space
 *
 * Write-behind decorator for a HistoryStore: `insert` only appends to a bounded in-memory
 * read window and a pending queue (so the `value_changed` event stays fast and reads see
 * the latest values immediately), and a background flush moves pending values to the
 * backing store in batches.
 */
import type { HistoryPage, HistoryStore, RawHistoryQuery } from "node-opcua-address-space-base";
import {
    applyCursor,
    compareDataValuesAsc,
    encodeCursor,
    filterRange,
    findBoundAfterIn,
    findBoundBeforeIn
} from "node-opcua-address-space-base";
import type { DataValue } from "node-opcua-data-value";
import { make_warningLog } from "node-opcua-debug";
import type { NodeId } from "node-opcua-nodeid";

/** options of {@link BufferedHistoryStore} */
export interface BufferedHistoryStoreOptions {
    /** the backing store pending values are flushed to */
    store: HistoryStore;
    /**
     * size of the per-variable in-memory read window (the latest values, served without
     * touching the backing store). 0 means unbounded. Default 1000.
     */
    maxBufferedValues?: number;
    /**
     * how often pending values are flushed to the backing store, in milliseconds.
     * 0 disables the timer: only explicit `flush()` and `dispose()` flush. Default 1000.
     */
    flushIntervalMs?: number;
    /**
     * maximum number of unflushed values kept per variable. When the backing store stays
     * down and the queue grows past this, the OLDEST pending values are dropped (and
     * logged): under a flood, losing the oldest history beats growing memory without
     * bound. 0 (the default) keeps everything.
     */
    maxPendingValues?: number;
}

interface Pending {
    nodeId: NodeId;
    values: DataValue[];
}

const warningLog = make_warningLog("BufferedHistoryStore");

/**
 * A HistoryStore that buffers writes in memory and flushes them asynchronously to a
 * backing store. Reads merge the backing store with the not-yet-flushed window (the
 * window wins on duplicate (sourceTimestamp, picoseconds)).
 *
 * Typical use: put a database-backed adapter behind this decorator, so that a burst of
 * value changes does not hit the database one row at a time:
 *
 * @example
 * ```ts
 * const store = new BufferedHistoryStore({
 *     store: new SqliteHistoryStore({ filename: "history.db" }), // any HistoryStore adapter
 *     maxBufferedValues: 1000,
 *     flushIntervalMs: 1000
 * });
 * installHistoryStore(addressSpace, store);
 * ```
 *
 * Note: the read window is bounded, but the pending queue is not — if the backing store
 * stays down, pending values accumulate in memory. That backpressure policy is deliberate
 * for now: losing history is worse than growing memory.
 *
 * @see HistoryStore
 */
export class BufferedHistoryStore implements HistoryStore {
    private readonly _store: HistoryStore;
    private readonly _maxBufferedValues: number;
    private readonly _maxPendingValues: number;
    private readonly _window = new Map<string, DataValue[]>();
    private readonly _pending = new Map<string, Pending>();
    private _timer?: ReturnType<typeof setInterval>;

    /**
     * @param options.store the backing store pending values are flushed to
     * @param options.maxBufferedValues size of the per-variable read window. Default 1000.
     * @param options.flushIntervalMs flush period in milliseconds; 0 disables the timer. Default 1000.
     */
    constructor(options: BufferedHistoryStoreOptions) {
        this._store = options.store;
        this._maxBufferedValues = options.maxBufferedValues ?? 1000;
        this._maxPendingValues = options.maxPendingValues ?? 0;
        const flushIntervalMs = options.flushIntervalMs ?? 1000;
        if (flushIntervalMs > 0) {
            this._timer = setInterval(() => {
                this.flush().catch((err: Error) => {
                    // pending values are kept and retried on the next tick; log instead of staying silent
                    warningLog("flush failed, pending values kept for the next flush:", err.message);
                });
            }, flushIntervalMs);
            this._timer.unref?.();
        }
    }

    /** the backing store this decorator flushes to */
    public get backingStore(): HistoryStore {
        return this._store;
    }

    /** total number of values waiting for a flush across all variables */
    public get pendingValueCount(): number {
        let n = 0;
        for (const pending of this._pending.values()) {
            n += pending.values.length;
        }
        return n;
    }

    /**
     * buffers a value: appended to the variable's pending queue and read window.
     * Returns immediately; the backing store is updated by the next flush.
     * @see HistoryWriter.insert
     */
    public async insert(nodeId: NodeId, value: DataValue): Promise<void> {
        const key = nodeId.toString();
        let pending = this._pending.get(key);
        if (!pending) {
            pending = { nodeId, values: [] };
            this._pending.set(key, pending);
        }
        pending.values.push(value);
        if (this._maxPendingValues > 0 && pending.values.length > this._maxPendingValues) {
            const dropped = pending.values.splice(0, pending.values.length - this._maxPendingValues);
            warningLog(
                `pending queue full (${this._maxPendingValues}): dropped ${dropped.length} oldest value(s) for`,
                nodeId.toString()
            );
        }

        let window = this._window.get(key);
        if (!window) {
            window = [];
            this._window.set(key, window);
        }
        window.push(value);
        if (this._maxBufferedValues > 0 && window.length > this._maxBufferedValues) {
            window.splice(0, window.length - this._maxBufferedValues);
        }
    }

    /** @inheritdoc */
    public async insertBatch(nodeId: NodeId, values: DataValue[]): Promise<void> {
        for (const value of values) {
            await this.insert(nodeId, value);
        }
    }

    /**
     * reads a page from the merged view of the backing store and the not-yet-flushed
     * window, deduplicated by (sourceTimestamp, picoseconds), the window winning.
     * @see HistoryReader.queryRaw
     */
    public async queryRaw(nodeId: NodeId, query: RawHistoryQuery, cursor?: string): Promise<HistoryPage> {
        const key = nodeId.toString();
        // the whole range from the backing store (it pages internally when it can)
        const backingPage = await this._store.queryRaw(nodeId, { ...query, limit: 0 }, undefined);
        const window = filterRange(this._window.get(key) ?? [], query.startTime, query.endTime);

        // merge, dedupe by (sourceTimestamp, picoseconds); the window wins
        const merged = new Map<string, DataValue>();
        for (const dataValue of backingPage.values) {
            merged.set(encodeCursor(dataValue), dataValue);
        }
        for (const dataValue of window) {
            merged.set(encodeCursor(dataValue), dataValue);
        }
        let values = [...merged.values()].sort(compareDataValuesAsc);
        if (query.order === "desc") {
            values.reverse();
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

    /**
     * the latest bound before `date`, looking at both the backing store and the window.
     * @see HistoryReader.findBoundBefore
     */
    public async findBoundBefore(nodeId: NodeId, date: Date): Promise<DataValue | null> {
        const candidates: DataValue[] = [];
        if (this._store.findBoundBefore) {
            const bound = await this._store.findBoundBefore(nodeId, date);
            if (bound) {
                candidates.push(bound);
            }
        }
        const window = this._window.get(nodeId.toString()) ?? [];
        const local = findBoundBeforeIn(window, date);
        if (local) {
            candidates.push(local);
        }
        if (candidates.length === 0) {
            return null;
        }
        return candidates.reduce((a, b) => (compareDataValuesAsc(a, b) >= 0 ? a : b)); // the latest before the date
    }

    /**
     * the earliest bound after `date`, looking at both the backing store and the window.
     * @see HistoryReader.findBoundAfter
     */
    public async findBoundAfter(nodeId: NodeId, date: Date): Promise<DataValue | null> {
        const candidates: DataValue[] = [];
        if (this._store.findBoundAfter) {
            const bound = await this._store.findBoundAfter(nodeId, date);
            if (bound) {
                candidates.push(bound);
            }
        }
        const window = this._window.get(nodeId.toString()) ?? [];
        const local = findBoundAfterIn(window, date);
        if (local) {
            candidates.push(local);
        }
        if (candidates.length === 0) {
            return null;
        }
        return candidates.reduce((a, b) => (compareDataValuesAsc(a, b) <= 0 ? a : b)); // the earliest after the date
    }

    /**
     * the earliest stored timestamp across the backing store and the window.
     * @see HistoryReader.startOfArchive
     */
    public async startOfArchive(nodeId: NodeId): Promise<Date | null> {
        let result: Date | null = null;
        if (this._store.startOfArchive) {
            result = await this._store.startOfArchive(nodeId);
        }
        const window = this._window.get(nodeId.toString()) ?? [];
        // the window is in insertion order (backfill may append older values): scan it
        let windowStart: Date | null = null;
        for (const dv of window) {
            const t = dv.sourceTimestamp;
            if (t && (!windowStart || t.getTime() < windowStart.getTime())) {
                windowStart = t;
            }
        }
        if (result && windowStart) {
            return result.getTime() <= windowStart.getTime() ? result : windowStart;
        }
        return result ?? windowStart;
    }

    /**
     * the earliest stored timestamp across the backing store and every buffered window.
     * @see HistoryReader.oldestStoredTimestamp
     */
    public async oldestStoredTimestamp(): Promise<Date | null> {
        let min: Date | null = this._store.oldestStoredTimestamp ? await this._store.oldestStoredTimestamp() : null;
        for (const window of this._window.values()) {
            for (const dv of window) {
                const t = dv.sourceTimestamp;
                if (t && (!min || t.getTime() < min.getTime())) {
                    min = t;
                }
            }
        }
        return min;
    }

    /**
     * flush all pending values to the backing store, in batches when the backing
     * store implements `insertBatch`.
     */
    public async flush(): Promise<void> {
        for (const [key, pending] of [...this._pending.entries()]) {
            if (pending.values.length === 0) {
                continue;
            }
            if (this._store.insertBatch) {
                await this._store.insertBatch(pending.nodeId, pending.values);
            } else {
                for (const value of pending.values) {
                    await this._store.insert(pending.nodeId, value);
                }
            }
            this._pending.delete(key);
        }
    }

    /**
     * stop the flush timer and flush everything pending. The backing store is NOT disposed:
     * the decorator does not own it, the caller that created it does.
     */
    public async dispose(): Promise<void> {
        if (this._timer) {
            clearInterval(this._timer);
            this._timer = undefined;
        }
        try {
            await this.flush();
        } catch (err) {
            // never reject on dispose: log the loss instead
            warningLog("final flush failed, pending values are lost:", (err as Error).message);
        }
        this._window.clear();
        this._pending.clear();
    }
}

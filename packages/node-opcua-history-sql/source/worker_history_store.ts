/**
 * @module node-opcua-history-sql
 *
 * A HistoryStore that runs in a worker thread: every port call is posted to the
 * worker and awaited, so a synchronous driver (node:sqlite) never blocks the OPC UA
 * server's event loop (docs/adr/0003-history-store-threading.md).
 */

import { Worker } from "node:worker_threads";
import type { HistoryPage, HistoryStore, RawHistoryQuery } from "node-opcua-address-space-base";
import type { DataValue } from "node-opcua-data-value";
import type { NodeId } from "node-opcua-nodeid";
import { decodeDataValueFromBytes, encodeDataValueToBytes } from "./codec.js";
import type { SqliteHistoryStoreOptions } from "./sqlite_history_store.js";
import type { WorkerRequest, WorkerResponse } from "./worker_protocol.js";

export interface WorkerHistoryStoreOptions {
    /** passed to the worker entry as workerData */
    workerData?: unknown;
}

/**
 * a HistoryStore served by a worker thread. Use {@link WorkerHistoryStore.createSqlite}
 * for the built-in SQLite worker entry, or pass any worker entry module that calls
 * `serveHistoryStoreInWorker` from `worker_protocol`.
 */
export class WorkerHistoryStore implements HistoryStore {
    private readonly worker: Worker;
    private seq = 0;
    private readonly pending = new Map<number, { resolve: (r: WorkerResponse) => void; reject: (e: Error) => void }>();

    /**
     * @param workerEntry path/URL of the worker entry module (a JS file, e.g. in dist)
     * @param options.workerData given to the entry as workerData
     */
    constructor(workerEntry: string | URL, options: WorkerHistoryStoreOptions = {}) {
        this.worker = new Worker(workerEntry, { workerData: options.workerData });
        this.worker.on("message", (res: WorkerResponse) => {
            const p = this.pending.get(res.id);
            if (!p) {
                return;
            }
            this.pending.delete(res.id);
            if (res.ok) {
                p.resolve(res);
            } else {
                p.reject(new Error(res.error ?? "worker error"));
            }
        });
        this.worker.on("error", (err: unknown) => {
            const error = err instanceof Error ? err : new Error(String(err));
            for (const p of this.pending.values()) {
                p.reject(error);
            }
            this.pending.clear();
        });
    }

    /** a WorkerHistoryStore running a SqliteHistoryStore in a worker thread */
    public static createSqlite(sqliteOptions: SqliteHistoryStoreOptions = {}): WorkerHistoryStore {
        return new WorkerHistoryStore(new URL("./sqlite_worker_entry.js", import.meta.url), {
            workerData: { options: sqliteOptions }
        });
    }

    private call(op: WorkerRequest["op"], payload: Omit<WorkerRequest, "id" | "op">): Promise<WorkerResponse> {
        const id = ++this.seq;
        return new Promise<WorkerResponse>((resolve, reject) => {
            this.pending.set(id, { resolve, reject });
            this.worker.postMessage({ id, op, ...payload } satisfies WorkerRequest);
        });
    }

    public async insert(nodeId: NodeId, value: DataValue): Promise<void> {
        await this.call("insert", { nodeId: nodeId.toString(), value: encodeDataValueToBytes(value) });
    }

    public async insertBatch(nodeId: NodeId, values: DataValue[]): Promise<void> {
        await this.call("insertBatch", { nodeId: nodeId.toString(), values: values.map((v) => encodeDataValueToBytes(v)) });
    }

    public async queryRaw(nodeId: NodeId, query: RawHistoryQuery, cursor?: string): Promise<HistoryPage> {
        const res = await this.call("queryRaw", { nodeId: nodeId.toString(), query, cursor });
        return {
            values: (res.values ?? []).map((b) => decodeDataValueFromBytes(b)),
            hasMore: res.hasMore ?? false,
            cursor: res.cursor
        };
    }

    public async findBoundBefore(nodeId: NodeId, date: Date): Promise<DataValue | null> {
        const res = await this.call("findBoundBefore", { nodeId: nodeId.toString(), date });
        return res.value ? decodeDataValueFromBytes(res.value) : null;
    }

    public async findBoundAfter(nodeId: NodeId, date: Date): Promise<DataValue | null> {
        const res = await this.call("findBoundAfter", { nodeId: nodeId.toString(), date });
        return res.value ? decodeDataValueFromBytes(res.value) : null;
    }

    public async startOfArchive(nodeId: NodeId): Promise<Date | null> {
        const res = await this.call("startOfArchive", { nodeId: nodeId.toString() });
        return res.date ?? null;
    }

    public async oldestStoredTimestamp(): Promise<Date | null> {
        const res = await this.call("oldestStoredTimestamp", {});
        return res.date ?? null;
    }

    public async dispose(): Promise<void> {
        try {
            await this.call("dispose", {});
        } finally {
            await this.worker.terminate();
        }
    }
}

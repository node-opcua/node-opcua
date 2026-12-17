/**
 * @module node-opcua-history-sql
 *
 * Wire protocol between a WorkerHistoryStore (main thread) and a store served in a
 * worker thread (see sqlite_worker_entry.ts). DataValues cross the thread boundary as
 * their OPC UA binary encoding (structured clone does not keep class prototypes);
 * NodeIds as strings; RawHistoryQuery as a plain object (Dates survive structured clone).
 */

import { parentPort } from "node:worker_threads";
import type { HistoryStore, RawHistoryQuery } from "node-opcua-address-space-base";
import type { DataValue } from "node-opcua-data-value";
import { coerceNodeId } from "node-opcua-nodeid";
import { decodeDataValueFromBytes, encodeDataValueToBytes } from "./codec.js";

export interface WorkerRequest {
    id: number;
    op:
        | "insert"
        | "insertBatch"
        | "queryRaw"
        | "findBoundBefore"
        | "findBoundAfter"
        | "startOfArchive"
        | "oldestStoredTimestamp"
        | "dispose";
    nodeId?: string;
    value?: Uint8Array;
    values?: Uint8Array[];
    query?: RawHistoryQuery;
    cursor?: string;
    date?: Date;
}

export interface WorkerResponse {
    id: number;
    ok: boolean;
    values?: Uint8Array[];
    value?: Uint8Array | null;
    cursor?: string;
    hasMore?: boolean;
    date?: Date | null;
    error?: string;
}

/** serve a HistoryStore on the worker's parentPort: every request gets one response */
export function serveHistoryStoreInWorker(store: HistoryStore): void {
    parentPort!.on("message", async (req: WorkerRequest) => {
        const post = (res: Omit<WorkerResponse, "id" | "ok">) => parentPort!.postMessage({ id: req.id, ok: true, ...res });
        const fail = (err: unknown) =>
            parentPort!.postMessage({ id: req.id, ok: false, error: err instanceof Error ? err.message : String(err) });
        try {
            switch (req.op) {
                case "insert":
                    await store.insert(coerceNodeId(req.nodeId!), decodeDataValueFromBytes(req.value!));
                    post({});
                    break;
                case "insertBatch":
                    await store.insertBatch!(
                        coerceNodeId(req.nodeId!),
                        req.values!.map((b) => decodeDataValueFromBytes(b))
                    );
                    post({});
                    break;
                case "queryRaw": {
                    const page = await store.queryRaw(coerceNodeId(req.nodeId!), req.query!, req.cursor);
                    post({
                        values: page.values.map((dv) => encodeDataValueToBytes(dv)),
                        cursor: page.cursor,
                        hasMore: page.hasMore
                    });
                    break;
                }
                case "findBoundBefore":
                case "findBoundAfter": {
                    const bound =
                        req.op === "findBoundBefore"
                            ? await store.findBoundBefore!(coerceNodeId(req.nodeId!), req.date!)
                            : await store.findBoundAfter!(coerceNodeId(req.nodeId!), req.date!);
                    post({ value: bound ? encodeDataValueToBytes(bound) : null });
                    break;
                }
                case "startOfArchive":
                    post({ date: (await store.startOfArchive!(coerceNodeId(req.nodeId!))) ?? null });
                    break;
                case "oldestStoredTimestamp":
                    post({ date: (await store.oldestStoredTimestamp!()) ?? null });
                    break;
                case "dispose":
                    await store.dispose?.();
                    post({});
                    break;
                default:
                    fail(new Error("unknown op " + req.op));
            }
        } catch (err) {
            fail(err);
        }
    });
}

/** decode a DataValue received from the worker side */
export function decodeWorkerValue(bytes: Uint8Array | null | undefined): DataValue | null {
    return bytes ? decodeDataValueFromBytes(bytes) : null;
}

/**
 * @module node-opcua-history-sql
 *
 * Worker entry: run a SqliteHistoryStore in this thread and serve WorkerHistoryStore
 * requests on the parent port. Spawned by WorkerHistoryStore.createSqlite with
 * workerData = { options: SqliteHistoryStoreOptions }.
 */
import { workerData } from "node:worker_threads";
import { SqliteHistoryStore, type SqliteHistoryStoreOptions } from "./sqlite_history_store.js";
import { serveHistoryStoreInWorker } from "./worker_protocol.js";

const options = (workerData as { options?: SqliteHistoryStoreOptions } | undefined)?.options ?? {};
serveHistoryStoreInWorker(new SqliteHistoryStore(options));

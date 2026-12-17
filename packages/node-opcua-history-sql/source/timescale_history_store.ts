/**
 * @module node-opcua-history-sql
 *
 * TimescaleDB-backed HistoryStore: the same table as PostgreSQL, but the `ts` column is a
 * TIMESTAMPTZ and the table is turned into a hypertable, so fast time series (many rows per
 * second, range scans, retention by time) are chunked and indexed natively.
 *
 * Raw reads, cursors, bounding values and retention work exactly as on PostgreSQL.
 * Aggregate push-down (`time_bucket` in `queryProcessed`) is the next step: the core
 * still computes ReadProcessedDetails from raw reads, which works today.
 */
import { type PgClientLike, PostgresHistoryStore, type PostgresHistoryStoreOptions } from "./postgres_history_store.js";

export interface TimescaleHistoryStoreOptions extends PostgresHistoryStoreOptions {
    /** chunk interval of the hypertable, e.g. "1 day". Default "1 day" */
    chunkInterval?: string;
}

/**
 * a HistoryStore in TimescaleDB (PostgreSQL + the TimescaleDB extension).
 *
 * @example
 * ```ts
 * import { Pool } from "pg";
 * import { TimescaleHistoryStore } from "node-opcua-history-sql";
 *
 * const pool = new Pool({ connectionString: "postgres://localhost/tsdb" });
 * // requires: CREATE EXTENSION IF NOT EXISTS timescaledb;
 * installHistoryStore(addressSpace, new TimescaleHistoryStore(pool, { chunkInterval: "1 hour" }));
 * ```
 */
export class TimescaleHistoryStore extends PostgresHistoryStore {
    private readonly _chunkInterval: string;

    constructor(client: PgClientLike, options: TimescaleHistoryStoreOptions = {}) {
        super(client, options);
        this._chunkInterval = options.chunkInterval ?? "1 day";
    }

    protected tsColumnType(): string {
        return "TIMESTAMPTZ";
    }

    protected tsParam(ms: number): unknown {
        return new Date(ms); // timestamptz binds a Date
    }

    protected tsFromRow(v: unknown): number {
        if (v instanceof Date) {
            return v.getTime();
        }
        return Number(v);
    }

    protected async afterCreateTable(): Promise<void> {
        // the TimescaleDB extension must exist in the database (CREATE EXTENSION timescaledb)
        await this.driver.exec(
            `SELECT create_hypertable('${this._table}', 'ts', if_not_exists => TRUE, chunk_time_interval => INTERVAL '${this._chunkInterval}')`
        );
    }
}

/**
 * @module node-opcua-history-sql
 *
 * TimescaleDB-backed HistoryStore: the same table as PostgreSQL, but the `ts` column is a
 * TIMESTAMPTZ and the table is turned into a hypertable, so fast time series (many rows per
 * second, range scans, retention by time) are chunked and indexed natively.
 *
 * Raw reads, cursors, bounding values and retention work exactly as on PostgreSQL.
 * Aggregate push-down: ReadProcessedDetails for Average/Minimum/Maximum/Count is computed
 * natively with `time_bucket` over a numeric_value column (see queryProcessed).
 */
import type { HistoryPage } from "node-opcua-address-space-base";
import { AggregateFunction } from "node-opcua-constants";
import { DataValue } from "node-opcua-data-value";
import { coerceNodeId, type NodeId } from "node-opcua-nodeid";
import type { ReadProcessedDetails } from "node-opcua-service-history";
import { StatusCode, StatusCodes } from "node-opcua-status-code";
import { DataType } from "node-opcua-variant";
import { type PgClientLike, PostgresHistoryStore, type PostgresHistoryStoreOptions } from "./postgres_history_store.js";
import { placeholder } from "./sql_driver.js";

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

    protected extraColumns(): { name: string; type: string }[] {
        // numeric copy of the value, so aggregates can be pushed down to the database
        return [{ name: "numeric_value", type: "DOUBLE PRECISION" }];
    }

    protected extraInsertValues(value: DataValue): unknown[] {
        const v = value.value?.value;
        return [typeof v === "number" ? v : null];
    }

    /** the standard aggregates this store computes natively with time_bucket */
    public supportedAggregates(_nodeId: NodeId): NodeId[] {
        return ["Average", "Minimum", "Maximum", "Count"].map((name) =>
            coerceNodeId(`ns=0;i=${(AggregateFunction as unknown as Record<string, number>)[name]}`)
        );
    }

    /**
     * ReadProcessedDetails push-down: one aggregate per processingInterval bucket,
     * aligned on startTime (time_bucket origin), half-open [bucket, bucket+interval).
     */
    public async queryProcessed(nodeId: NodeId, details: ReadProcessedDetails, _cursor?: string): Promise<HistoryPage> {
        await this.ensureInitialized();
        const agg = details.aggregateType?.[0];
        const fnById: Record<number, string> = {
            [AggregateFunction.Average]: "avg",
            [AggregateFunction.Minimum]: "min",
            [AggregateFunction.Maximum]: "max",
            [AggregateFunction.Count]: "count"
        };
        const fn = agg ? fnById[agg.value as number] : undefined;
        if (!fn || !details.startTime || !details.endTime) {
            return { values: [], hasMore: false };
        }
        const intervalMs = details.processingInterval || details.endTime.getTime() - details.startTime.getTime();
        const start = new Date(details.startTime.getTime());
        const end = new Date(details.endTime.getTime());
        const p = (i: number) => placeholder(this.driver, i);
        const rows = await this.driver.all<{ bucket: Date; v: number | string | null }>(
            `SELECT time_bucket(make_interval(secs => ${p(2)}::double precision / 1000.0), ts, ${p(3)}::timestamptz) AS bucket, ` +
                `${fn}(numeric_value) AS v FROM ${this._table} ` +
                `WHERE node_id = ${p(1)} AND ts >= ${p(3)} AND ts < ${p(4)} GROUP BY bucket ORDER BY bucket ASC`,
            [nodeId.toString(), intervalMs, start, end]
        );
        const values = rows
            .filter((row) => row.v !== null)
            .map(
                (row) =>
                    new DataValue({
                        sourceTimestamp: new Date(row.bucket),
                        statusCode: StatusCode.makeStatusCode(StatusCodes.Good, "HistorianCalculated"),
                        value: { dataType: DataType.Double, value: Number(row.v) }
                    })
            );
        return { values, hasMore: false };
    }

    protected async afterCreateTable(): Promise<void> {
        // the TimescaleDB extension must exist in the database (CREATE EXTENSION timescaledb)
        await this.driver.exec(
            `SELECT create_hypertable('${this._table}', 'ts', if_not_exists => TRUE, chunk_time_interval => INTERVAL '${this._chunkInterval}')`
        );
    }
}

/**
 * @module node-opcua-history-sql
 *
 * Dialect-agnostic SQL implementation of the HistoryStore port. One table, keyed by
 * (node_id, sourceTimestamp, sourcePicoseconds); the full DataValue rides in a binary
 * payload column, so nothing is lost in translation.
 *
 * Reads are keyset-paginated: the continuation cursor is the (ts, pico) of the last
 * returned row, using the shared helpers of node-opcua-address-space-base.
 */
import type { HistoryPage, HistoryStore, RawHistoryQuery } from "node-opcua-address-space-base";
import { decodeCursor, encodeCursor } from "node-opcua-address-space-base";
import type { DataValue } from "node-opcua-data-value";
import { isMinDate } from "node-opcua-date-time";
import type { NodeId } from "node-opcua-nodeid";
import { decodeDataValueFromBytes, encodeDataValueToBytes } from "./codec.js";
import { placeholder, type SqlDriver } from "./sql_driver.js";

export interface SqlHistoryStoreOptions {
    /** maximum number of rows kept per variable, oldest deleted. 0 (default) keeps everything */
    maxValuesPerNode?: number;
    /** table name, default "history" */
    tableName?: string;
}

/**
 * SQL-backed HistoryStore. Subclasses provide a {@link SqlDriver}; see
 * {@link SqliteHistoryStore} and {@link PostgresHistoryStore}.
 *
 * Note: a synchronous driver (node:sqlite) blocks the caller's thread while it runs.
 * On an OPC UA server, wrap this store in a worker-thread adapter (see
 * docs/adr/0003-history-store-threading.md) so the event loop never waits on the database.
 */
export abstract class SqlHistoryStore implements HistoryStore {
    protected readonly driver: SqlDriver;
    protected readonly _table: string;
    private readonly _maxValuesPerNode: number;
    private readonly _retentionCount = new Map<string, number>();
    private _initPromise?: Promise<void>;

    constructor(driver: SqlDriver, options: SqlHistoryStoreOptions = {}) {
        this.driver = driver;
        this._table = options.tableName ?? "history";
        this._maxValuesPerNode = options.maxValuesPerNode ?? 0;
    }

    /** the column type for the payload: BLOB on SQLite, BYTEA on PostgreSQL */
    protected abstract payloadColumnType(): string;

    /** the column type for the timestamp: INTEGER (64-bit) on SQLite, BIGINT on PostgreSQL */
    protected abstract tsColumnType(): string;

    /** the INSERT prefix: "INSERT OR IGNORE" on SQLite, plain "INSERT" on PostgreSQL */
    protected abstract insertPrefix(): string;

    /** what follows the VALUES clause: "" on SQLite, "ON CONFLICT ... DO NOTHING" on PostgreSQL */
    protected abstract conflictSuffix(): string;

    /**
     * how a timestamp (ms since epoch) is bound as a SQL parameter: a number on SQLite,
     * a Date on PostgreSQL/TimescaleDB (timestamptz). Default: the ms number.
     */
    protected tsParam(ms: number): unknown {
        return ms;
    }

    /** how a timestamp read from the ts column is converted back to ms. Default: Number(v) (pg BIGINT comes back as a string) */
    protected tsFromRow(v: unknown): number {
        if (v instanceof Date) {
            return v.getTime();
        }
        return Number(v);
    }

    /** extra DDL after the table is created (a TimescaleDB adapter makes the table a hypertable here) */
    protected async afterCreateTable(): Promise<void> {}

    /** extra columns (a TimescaleDB adapter adds a numeric_value column for aggregate push-down) */
    protected extraColumns(): { name: string; type: string }[] {
        return [];
    }

    /** values for the extra columns, aligned with extraColumns() */
    protected extraInsertValues(_value: DataValue): unknown[] {
        return [];
    }

    protected ensureInitialized(): Promise<void> {
        // memoized: concurrent first inserts/queryRaw must not run the DDL twice
        this._initPromise ??= this.doInitialize();
        return this._initPromise;
    }

    private async doInitialize(): Promise<void> {
        // tableName is interpolated below: it is a developer-supplied constructor option,
        // never user input
        const extra = this.extraColumns();
        await this.driver.exec(
            `CREATE TABLE IF NOT EXISTS ${this._table} (` +
                "node_id TEXT NOT NULL, " +
                `ts ${this.tsColumnType()} NOT NULL, ` + // sourceTimestamp in ms
                "pico INTEGER NOT NULL DEFAULT 0, " + // sourcePicoseconds
                `payload ${this.payloadColumnType()} NOT NULL, ` +
                extra.map((c) => `${c.name} ${c.type}`).join(", ") +
                (extra.length ? ", " : "") +
                "PRIMARY KEY (node_id, ts, pico))"
        );
        await this.driver.exec(`CREATE INDEX IF NOT EXISTS idx_${this._table}_node_ts ON ${this._table} (node_id, ts, pico)`);
        await this.afterCreateTable();
    }

    public async insert(nodeId: NodeId, value: DataValue): Promise<void> {
        await this.ensureInitialized();
        const p = (i: number) => placeholder(this.driver, i);
        const tsMs = value.sourceTimestamp?.getTime() ?? 0;
        const extraCols = this.extraColumns();
        const colNames = ["node_id", "ts", "pico", "payload", ...extraCols.map((c) => c.name)];
        const placeholders = colNames.map((_, i) => p(i + 1)).join(", ");
        await this.driver.run(
            `${this.insertPrefix()} INTO ${this._table} (${colNames.join(", ")}) VALUES (${placeholders}) ${this.conflictSuffix()}`,
            [
                nodeId.toString(),
                this.tsParam(tsMs),
                value.sourcePicoseconds ?? 0,
                encodeDataValueToBytes(value),
                ...this.extraInsertValues(value)
            ]
        );
        if (this._maxValuesPerNode > 0) {
            // keep only the N most recent rows of this variable. The DELETE is throttled:
            // running it on every insert would hurt under a flood of values.
            const key = nodeId.toString();
            const sinceLast = (this._retentionCount.get(key) ?? 0) + 1;
            const interval = Math.max(1, Math.floor(this._maxValuesPerNode / 10));
            if (sinceLast >= interval) {
                this._retentionCount.set(key, 0);
                await this.driver.run(
                    `DELETE FROM ${this._table} WHERE node_id = ${p(1)} AND (ts, pico) NOT IN ` +
                        `(SELECT ts, pico FROM ${this._table} WHERE node_id = ${p(2)} ORDER BY ts DESC, pico DESC LIMIT ${p(3)})`,
                    [key, key, this._maxValuesPerNode]
                );
            } else {
                this._retentionCount.set(key, sinceLast);
            }
        }
    }

    public async insertBatch(nodeId: NodeId, values: DataValue[]): Promise<void> {
        if (this.driver.transaction) {
            // one transaction per batch: atomic, and far fewer fsyncs under a flood
            await this.driver.transaction(async () => {
                for (const value of values) {
                    await this.insert(nodeId, value);
                }
            });
        } else {
            for (const value of values) {
                await this.insert(nodeId, value);
            }
        }
    }

    public async queryRaw(nodeId: NodeId, query: RawHistoryQuery, cursor?: string): Promise<HistoryPage> {
        await this.ensureInitialized();
        const p = (i: number) => placeholder(this.driver, i);
        const nodeKey = nodeId.toString();
        const conds: string[] = [`node_id = ${p(1)}`];
        const params: unknown[] = [nodeKey];
        let i = 1;
        if (query.startTime && !isMinDate(query.startTime)) {
            i++;
            conds.push(`ts >= ${p(i)}`);
            params.push(this.tsParam(query.startTime.getTime()));
        }
        if (query.endTime && !isMinDate(query.endTime)) {
            i++;
            conds.push(`ts <= ${p(i)}`);
            params.push(this.tsParam(query.endTime.getTime()));
        }
        if (cursor) {
            const { ts, pico } = decodeCursor(cursor);
            i++;
            const tsP = p(i);
            i++;
            const tsP2 = p(i);
            i++;
            const picoP = p(i);
            if (query.order === "asc") {
                conds.push(`(ts > ${tsP} OR (ts = ${tsP2} AND pico > ${picoP}))`);
            } else {
                conds.push(`(ts < ${tsP} OR (ts = ${tsP2} AND pico < ${picoP}))`);
            }
            params.push(this.tsParam(ts), this.tsParam(ts), pico);
        }
        const dir = query.order === "asc" ? "ASC" : "DESC";
        let sql = `SELECT payload FROM ${this._table} WHERE ${conds.join(" AND ")} ORDER BY ts ${dir}, pico ${dir}`;
        // fetch one extra row to know whether there is a next page
        if (query.limit > 0) {
            i++;
            sql += ` LIMIT ${p(i)}`;
            params.push(query.limit + 1);
        }
        const rows = await this.driver.all<{ payload: Uint8Array }>(sql, params);
        const values = rows.map((row) => decodeDataValueFromBytes(row.payload));
        const hasMore = query.limit > 0 && values.length > query.limit;
        const page = query.limit > 0 ? values.slice(0, query.limit) : values;
        return {
            values: page,
            hasMore,
            cursor: hasMore && page.length > 0 ? encodeCursor(page[page.length - 1]) : undefined
        };
    }

    public async findBoundBefore(nodeId: NodeId, date: Date): Promise<DataValue | null> {
        await this.ensureInitialized();
        const p = (i: number) => placeholder(this.driver, i);
        const row = await this.driver.get<{ payload: Uint8Array }>(
            `SELECT payload FROM ${this._table} WHERE node_id = ${p(1)} AND ts < ${p(2)} ORDER BY ts DESC, pico DESC LIMIT 1`,
            [nodeId.toString(), this.tsParam(date.getTime())]
        );
        return row ? decodeDataValueFromBytes(row.payload) : null;
    }

    public async findBoundAfter(nodeId: NodeId, date: Date): Promise<DataValue | null> {
        await this.ensureInitialized();
        const p = (i: number) => placeholder(this.driver, i);
        const row = await this.driver.get<{ payload: Uint8Array }>(
            `SELECT payload FROM ${this._table} WHERE node_id = ${p(1)} AND ts > ${p(2)} ORDER BY ts ASC, pico ASC LIMIT 1`,
            [nodeId.toString(), this.tsParam(date.getTime())]
        );
        return row ? decodeDataValueFromBytes(row.payload) : null;
    }

    public async startOfArchive(nodeId: NodeId): Promise<Date | null> {
        await this.ensureInitialized();
        const p = (i: number) => placeholder(this.driver, i);
        const row = await this.driver.get<{ ts: number | string }>(
            `SELECT ts FROM ${this._table} WHERE node_id = ${p(1)} ORDER BY ts ASC, pico ASC LIMIT 1`,
            [nodeId.toString()]
        );
        return row ? new Date(this.tsFromRow(row.ts)) : null;
    }

    /** @inheritdoc */
    public async oldestStoredTimestamp(): Promise<Date | null> {
        await this.ensureInitialized();
        // NB: the alias is quoted — Postgres folds unquoted identifiers to lower case
        const row = await this.driver.get<{ minTs: unknown }>(`SELECT MIN(ts) AS "minTs" FROM ${this._table}`, []);
        if (!row || row.minTs === null || row.minTs === undefined) {
            return null;
        }
        return new Date(this.tsFromRow(row.minTs));
    }

    public async dispose(): Promise<void> {
        await this.driver.close();
        // allow reopening after dispose: the next call re-runs the DDL
        this._initPromise = undefined;
    }
}

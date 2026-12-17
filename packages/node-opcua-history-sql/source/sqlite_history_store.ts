/**
 * @module node-opcua-history-sql
 *
 * SQLite-backed HistoryStore, using the built-in `node:sqlite` module (Node >= 22.13):
 * zero native dependency, one file (or `:memory:`).
 *
 * Warning: `node:sqlite` is synchronous. On an OPC UA server, wrap this store in a
 * worker-thread adapter so the event loop never blocks (docs/adr/0003-history-store-threading.md).
 */
import { DatabaseSync } from "node:sqlite";
import type { SqlDriver } from "./sql_driver.js";
import { SqlHistoryStore, type SqlHistoryStoreOptions } from "./sql_history_store.js";

export interface SqliteHistoryStoreOptions extends SqlHistoryStoreOptions {
    /**
     * database file, or ":memory:" (the default) for a transient store.
     * File databases are opened in WAL mode.
     */
    filename?: string;
}

class SqliteDriver implements SqlDriver {
    public readonly placeholderStyle = "?" as const;
    constructor(private readonly db: DatabaseSync) {}

    async exec(sql: string): Promise<void> {
        this.db.exec(sql);
    }
    async run(sql: string, params: unknown[]): Promise<void> {
        this.db.prepare(sql).run(...(params as never[]));
    }
    async all<T = Record<string, unknown>>(sql: string, params: unknown[]): Promise<T[]> {
        return this.db.prepare(sql).all(...(params as never[])) as T[];
    }
    async get<T = Record<string, unknown>>(sql: string, params: unknown[]): Promise<T | undefined> {
        return this.db.prepare(sql).get(...(params as never[])) as T | undefined;
    }
    async transaction(fn: () => Promise<void>): Promise<void> {
        this.db.exec("BEGIN");
        try {
            await fn();
            this.db.exec("COMMIT");
        } catch (err) {
            this.db.exec("ROLLBACK");
            throw err;
        }
    }
    async close(): Promise<void> {
        this.db.close();
    }
}

/**
 * a HistoryStore in a SQLite database, through `node:sqlite`.
 *
 * @example
 * ```ts
 * import { installHistoryStore } from "node-opcua-address-space";
 * import { BufferedHistoryStore } from "node-opcua-address-space";
 * import { SqliteHistoryStore } from "node-opcua-history-sql";
 *
 * installHistoryStore(addressSpace, new BufferedHistoryStore({
 *     store: new SqliteHistoryStore({ filename: "history.db" })
 * }));
 * ```
 */
export class SqliteHistoryStore extends SqlHistoryStore {
    /**
     * @param options.filename database file or ":memory:" (default); file databases use WAL
     * @param options.maxValuesPerNode retention: rows kept per variable, oldest deleted. 0 = all
     * @param options.tableName table name, default "history"
     */
    constructor(options: SqliteHistoryStoreOptions = {}) {
        const filename = options.filename ?? ":memory:";
        const db = new DatabaseSync(filename);
        if (filename !== ":memory:") {
            db.exec("PRAGMA journal_mode=WAL");
        }
        super(new SqliteDriver(db), options);
    }

    protected payloadColumnType(): string {
        return "BLOB";
    }

    protected tsColumnType(): string {
        return "INTEGER"; // 64-bit in SQLite
    }

    protected insertPrefix(): string {
        return "INSERT OR IGNORE";
    }

    protected conflictSuffix(): string {
        return "";
    }
}

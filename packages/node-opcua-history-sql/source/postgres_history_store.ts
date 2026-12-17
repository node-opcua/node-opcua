/**
 * @module node-opcua-history-sql
 *
 * PostgreSQL-backed HistoryStore. Takes any `pg`-compatible client (a Pool or Client),
 * so `pg` stays an optional peer dependency: install it yourself.
 *
 * The payload column is BYTEA; `ts` is BIGINT (read back with Number(), since pg returns
 * int8 as a string). Because `pg` is asynchronous, this store does not block the event
 * loop and can run on the server thread directly (docs/adr/0003-history-store-threading.md).
 */

import type { SqlDriver } from "./sql_driver.js";
import { SqlHistoryStore, type SqlHistoryStoreOptions } from "./sql_history_store.js";

/** the part of the `pg` API this store needs: Pool and Client both satisfy it */
export interface PgClientLike {
    query(text: string, values?: unknown[]): Promise<{ rows: unknown[] }>;
}

export interface PostgresHistoryStoreOptions extends SqlHistoryStoreOptions {}

class PgDriver implements SqlDriver {
    public readonly placeholderStyle = "$n" as const;
    constructor(private readonly client: PgClientLike) {}

    async exec(sql: string): Promise<void> {
        await this.client.query(sql);
    }
    async run(sql: string, params: unknown[]): Promise<void> {
        await this.client.query(sql, params);
    }
    async all<T = Record<string, unknown>>(sql: string, params: unknown[]): Promise<T[]> {
        const result = await this.client.query(sql, params);
        return result.rows as T[];
    }
    async get<T = Record<string, unknown>>(sql: string, params: unknown[]): Promise<T | undefined> {
        const result = await this.client.query(sql, params);
        return result.rows[0] as T | undefined;
    }
    async transaction(fn: () => Promise<void>): Promise<void> {
        // a Pool lends one client for the whole transaction; a bare Client runs it directly
        const pool = this.client as { connect?: () => Promise<PgClientLike & { release?: () => void }> };
        if (pool.connect) {
            const client = await pool.connect();
            try {
                await client.query("BEGIN");
                await fn();
                await client.query("COMMIT");
            } catch (err) {
                await client.query("ROLLBACK");
                throw err;
            } finally {
                client.release?.();
            }
        } else {
            await this.client.query("BEGIN");
            try {
                await fn();
                await this.client.query("COMMIT");
            } catch (err) {
                await this.client.query("ROLLBACK");
                throw err;
            }
        }
    }
    async close(): Promise<void> {
        const end = (this.client as { end?: () => Promise<void> }).end;
        if (end) {
            await end.call(this.client);
        }
    }
}

/**
 * a HistoryStore in PostgreSQL, through a `pg` Pool or Client.
 *
 * @example
 * ```ts
 * import { Pool } from "pg";
 * import { PostgresHistoryStore } from "node-opcua-history-sql";
 *
 * const pool = new Pool({ connectionString: "postgres://localhost/opcua" });
 * installHistoryStore(addressSpace, new PostgresHistoryStore(pool));
 * ```
 */
export class PostgresHistoryStore extends SqlHistoryStore {
    /**
     * @param client a `pg` Pool or Client (duck-typed: anything with `query(text, values)`)
     * @param options.maxValuesPerNode retention: rows kept per variable, oldest deleted. 0 = all
     * @param options.tableName table name, default "history"
     */
    constructor(client: PgClientLike, options: PostgresHistoryStoreOptions = {}) {
        super(new PgDriver(client), options);
    }

    protected payloadColumnType(): string {
        return "BYTEA";
    }

    protected tsColumnType(): string {
        return "BIGINT"; // pg INTEGER is 32-bit, too small for ms timestamps
    }

    protected insertPrefix(): string {
        return "INSERT";
    }

    protected conflictSuffix(): string {
        return "ON CONFLICT (node_id, ts, pico) DO NOTHING";
    }
}

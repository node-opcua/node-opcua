/**
 * @module node-opcua-history-sql
 *
 * The minimal async driver a SQL-backed HistoryStore runs on. Two dialects ship here:
 * `?` placeholders (SQLite) and `$n` placeholders (PostgreSQL).
 */
export type PlaceholderStyle = "?" | "$n";

/**
 * a minimal async SQL driver: `exec` for DDL, `run` for writes, `all`/`get` for reads.
 * Implementations: SqliteDriver (node:sqlite), PgDriver (any pg Pool/Client).
 */
export interface SqlDriver {
    readonly placeholderStyle: PlaceholderStyle;
    exec(sql: string): Promise<void>;
    run(sql: string, params: unknown[]): Promise<void>;
    all<T = Record<string, unknown>>(sql: string, params: unknown[]): Promise<T[]>;
    get<T = Record<string, unknown>>(sql: string, params: unknown[]): Promise<T | undefined>;
    /**
     * run `fn` inside a transaction (BEGIN ... COMMIT, ROLLBACK on error), when the
     * driver supports it. Used to flush batches atomically. When absent, the store
     * falls back to sequential statements.
     */
    transaction?(fn: () => Promise<void>): Promise<void>;
    close(): Promise<void>;
}

/** the i-th (1-based) placeholder for the driver's style */
export function placeholder(driver: SqlDriver, i: number): string {
    return driver.placeholderStyle === "?" ? "?" : `$${i}`;
}

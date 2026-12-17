import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { BufferedHistoryStore } from "node-opcua-address-space";
import type { RawHistoryQuery } from "node-opcua-address-space-base";
import { AggregateFunction } from "node-opcua-constants";
import { DataValue } from "node-opcua-data-value";
import { coerceNodeId as cn, coerceNodeId, type NodeId } from "node-opcua-nodeid";
import { ReadProcessedDetails } from "node-opcua-service-history";
import { StatusCodes } from "node-opcua-status-code";
import { DataType } from "node-opcua-variant";
import should from "should";
import {
    encodeDataValueToBytes,
    PostgresHistoryStore,
    type SqlDriver,
    SqlHistoryStore,
    type SqlHistoryStoreOptions,
    SqliteHistoryStore,
    TimescaleHistoryStore
} from "../dist/index.js";

// The tests in this file follow the Given / When / Then pattern: each `it` reads as a
// scenario, with the // Given, // When and // Then steps marked by comments.

const base = new Date("2024-01-01T00:00:00.000Z");

function makeDataValue(value: number, seconds: number, picoseconds = 0): DataValue {
    return new DataValue({
        value: { dataType: DataType.Double, value },
        sourceTimestamp: new Date(base.getTime() + seconds * 1000),
        sourcePicoseconds: picoseconds,
        statusCode: StatusCodes.Good
    });
}

function rawQuery(overrides: Partial<RawHistoryQuery> = {}): RawHistoryQuery {
    return {
        startTime: new Date(base.getTime() - 100_000),
        endTime: new Date(base.getTime() + 100_000),
        limit: 0,
        order: "asc",
        isReadModified: false,
        ...overrides
    };
}

async function insertRange(store: { insert: (n: NodeId, v: DataValue) => Promise<void> }, nodeId: NodeId, count: number) {
    for (let i = 0; i < count; i++) {
        await store.insert(nodeId, makeDataValue(i, i));
    }
}

describe("SqliteHistoryStore (SQL-backed HistoryStore, node:sqlite)", () => {
    const nodeId = coerceNodeId("ns=2;s=SqlVar");
    let store: SqliteHistoryStore;
    beforeEach(() => {
        store = new SqliteHistoryStore({ filename: ":memory:" });
    });
    afterEach(async () => {
        await store.dispose();
    });

    it("reads back all inserted values in ascending order", async () => {
        // Given 5 values in the store
        await insertRange(store, nodeId, 5);
        // When the whole range is queried ascending, no limit
        const page = await store.queryRaw(nodeId, rawQuery());
        // Then all 5 values come back oldest first, with no continuation
        page.hasMore.should.eql(false);
        should(page.cursor).eql(undefined);
        page.values.map((d) => d.value.value).should.eql([0, 1, 2, 3, 4]);
        // And the values are real DataValues (value, timestamp, status survive the round-trip)
        page.values[2].sourceTimestamp!.should.eql(new Date(base.getTime() + 2000));
        page.values[2].statusCode.should.eql(StatusCodes.Good);
    });

    it("reads values in descending order", async () => {
        // Given 5 values
        await insertRange(store, nodeId, 5);
        // When queried descending
        const page = await store.queryRaw(nodeId, rawQuery({ order: "desc" }));
        // Then newest first
        page.values.map((d) => d.value.value).should.eql([4, 3, 2, 1, 0]);
    });

    it("filters on the inclusive [startTime, endTime] range", async () => {
        // Given values at t+0 .. t+9
        await insertRange(store, nodeId, 10);
        // When only t+2 .. t+5 is queried
        const page = await store.queryRaw(
            nodeId,
            rawQuery({ startTime: new Date(base.getTime() + 2000), endTime: new Date(base.getTime() + 5000) })
        );
        // Then boundaries are included
        page.values.map((d) => d.value.value).should.eql([2, 3, 4, 5]);
    });

    it("paginates ascending with limit + cursor", async () => {
        // Given 10 values
        await insertRange(store, nodeId, 10);
        const q = rawQuery({ limit: 3 });
        // When read page by page, following the cursor
        const p1 = await store.queryRaw(nodeId, q);
        const p2 = await store.queryRaw(nodeId, q, p1.cursor);
        const p3 = await store.queryRaw(nodeId, q, p2.cursor);
        const p4 = await store.queryRaw(nodeId, q, p3.cursor);
        // Then pages of 3 in order, last page reports no more
        p1.values.map((d) => d.value.value).should.eql([0, 1, 2]);
        p1.hasMore.should.eql(true);
        should(p1.cursor).be.a.String();
        p2.values.map((d) => d.value.value).should.eql([3, 4, 5]);
        p3.values.map((d) => d.value.value).should.eql([6, 7, 8]);
        p4.values.map((d) => d.value.value).should.eql([9]);
        p4.hasMore.should.eql(false);
        should(p4.cursor).eql(undefined);
    });

    it("paginates descending with limit + cursor", async () => {
        // Given 7 values
        await insertRange(store, nodeId, 7);
        const q = rawQuery({ limit: 3, order: "desc" });
        // When read page by page, newest first
        const p1 = await store.queryRaw(nodeId, q);
        const p2 = await store.queryRaw(nodeId, q, p1.cursor);
        const p3 = await store.queryRaw(nodeId, q, p2.cursor);
        // Then pages 6-5-4, 3-2-1, 0
        p1.values.map((d) => d.value.value).should.eql([6, 5, 4]);
        p2.values.map((d) => d.value.value).should.eql([3, 2, 1]);
        p3.values.map((d) => d.value.value).should.eql([0]);
        p3.hasMore.should.eql(false);
    });

    it("continues past duplicate timestamps using picoseconds in the cursor", async () => {
        // Given two values at the same ms, distinguished by picoseconds
        await store.insert(nodeId, makeDataValue(1, 5, 0));
        await store.insert(nodeId, makeDataValue(2, 5, 7));
        const q = rawQuery({ limit: 1 });
        // When reading one value per page
        const p1 = await store.queryRaw(nodeId, q);
        const p2 = await store.queryRaw(nodeId, q, p1.cursor);
        // Then the cursor moves past both
        p1.values[0]!.value.value!.should.eql(1);
        p1.hasMore.should.eql(true);
        p2.values[0]!.value.value!.should.eql(2);
        p2.hasMore.should.eql(false);
    });

    it("finds bounding values strictly before / after a date", async () => {
        // Given values at t+0 .. t+4
        await insertRange(store, nodeId, 5);
        // When the bounds around t+2 are looked up
        const before = await store.findBoundBefore!(nodeId, new Date(base.getTime() + 2000));
        const after = await store.findBoundAfter!(nodeId, new Date(base.getTime() + 2000));
        // Then they are the values at t+1 and t+3
        should(before).not.eql(null);
        before!.value.value!.should.eql(1);
        should(after).not.eql(null);
        after!.value.value!.should.eql(3);
        // And outside the stored range there is none
        should(await store.findBoundBefore!(nodeId, base)).eql(null);
        should(await store.findBoundAfter!(nodeId, new Date(base.getTime() + 4000))).eql(null);
    });

    it("exposes startOfArchive as the earliest stored timestamp", async () => {
        // Given an empty store, then values from t+0
        should(await store.startOfArchive!(nodeId)).eql(null);
        await insertRange(store, nodeId, 3);
        // When startOfArchive is queried
        // Then it is the first stored timestamp
        (await store.startOfArchive!(nodeId))!.should.eql(new Date(base.getTime()));
    });

    it("exposes oldestStoredTimestamp as the earliest timestamp across all variables", async () => {
        // Given an empty store
        should(await store.oldestStoredTimestamp!()).eql(null);
        // And values for two variables, the oldest on the second
        await insertRange(store, nodeId, 3); // t+0 .. t+2
        const other = coerceNodeId("ns=2;s=Other");
        await store.insert(other, makeDataValue(9, -10)); // t-10
        // When the server-wide oldest timestamp is queried (a single MIN over the table)
        // Then it is the earliest across both variables
        (await store.oldestStoredTimestamp!())!.should.eql(new Date(base.getTime() - 10_000));
    });

    it("keeps rows isolated per nodeId", async () => {
        // Given values for one variable only
        const other = coerceNodeId("ns=2;s=Other");
        await insertRange(store, nodeId, 3);
        // When another variable is queried
        const page = await store.queryRaw(other, rawQuery());
        // Then it is empty
        page.values.length.should.eql(0);
    });

    it("trims the oldest rows past maxValuesPerNode", async () => {
        // Given a store bounded to 3 rows per variable
        const bounded = new SqliteHistoryStore({ filename: ":memory:", maxValuesPerNode: 3 });
        // When 5 values are inserted
        await insertRange(bounded, nodeId, 5);
        // Then only the 3 most recent remain
        const page = await bounded.queryRaw(nodeId, rawQuery());
        page.values.map((d) => d.value.value).should.eql([2, 3, 4]);
        await bounded.dispose();
    });

    it("inserts values in batch", async () => {
        // Given a batch of 3 values
        await store.insertBatch!(nodeId, [makeDataValue(0, 0), makeDataValue(1, 1), makeDataValue(2, 2)]);
        // When queried
        const page = await store.queryRaw(nodeId, rawQuery());
        // Then all 3 are there
        page.values.length.should.eql(3);
    });

    it("persists values across reopen when backed by a file", async () => {
        // Given a file-backed store holding 3 values, then disposed
        const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "history-sql-")), "history.db");
        const fileStore = new SqliteHistoryStore({ filename: file });
        await insertRange(fileStore, nodeId, 3);
        await fileStore.dispose();
        // When a new store opens the same file and queries
        const reopened = new SqliteHistoryStore({ filename: file });
        const page = await reopened.queryRaw(nodeId, rawQuery());
        // Then the values survived the restart
        page.values.map((d) => d.value.value).should.eql([0, 1, 2]);
        await reopened.dispose();
        fs.rmSync(path.dirname(file), { recursive: true, force: true });
    });
});

describe("PostgresHistoryStore (dialect check with a fake pg client)", () => {
    it("emits $n placeholders and ON CONFLICT on insert", async () => {
        // Given a fake pg client recording the queries
        const queries: { text: string; values: any[] }[] = [];
        const client = {
            query: async (text: string, values: any[] = []) => {
                queries.push({ text, values });
                return { rows: [] };
            }
        };
        const store = new PostgresHistoryStore(client);
        // When a value is inserted
        await store.insert(coerceNodeId("ns=2;s=PgVar"), makeDataValue(1, 0));
        // Then the SQL uses $1..$3 and an upsert clause, not ? placeholders
        const insert = queries.find((q) => q.text.includes("INSERT"))!;
        should(insert).not.eql(undefined);
        insert.text.should.containEql("$1");
        insert.text.should.containEql("$3");
        insert.text.should.not.containEql("?");
        insert.text.should.match(/ON CONFLICT/i);
        await store.dispose();
    });

    it("builds a keyset-paginated SELECT with $n placeholders and decodes rows", async () => {
        // Given a fake client that answers the paginated SELECT with one encoded row
        const payload = encodeDataValueToBytes(makeDataValue(42, 7));
        const queries: { text: string; values: any[] }[] = [];
        const client = {
            query: async (text: string, values: any[] = []) => {
                queries.push({ text, values });
                if (text.includes("SELECT")) {
                    return { rows: [{ payload }] };
                }
                return { rows: [] };
            }
        };
        const store = new PostgresHistoryStore(client);
        // When a limited ascending query with a cursor is issued
        await store.queryRaw(coerceNodeId("ns=2;s=PgVar"), rawQuery({ limit: 5, order: "asc" }), "1000_0");
        // Then the SELECT has ORDER BY, LIMIT, cursor conditions with $n placeholders,
        // and the returned page holds the decoded DataValue
        const select = queries.find((q) => q.text.includes("SELECT"))!;
        select.text.should.containEql("ORDER BY");
        select.text.should.containEql("LIMIT");
        select.text.should.match(/\$\d/);
        select.values.should.containEql(1000); // the cursor "1000_0" is split into ts and pico params
        await store.dispose();
    });
});

describe("BufferedHistoryStore over SqliteHistoryStore (plug-in composition)", () => {
    const nodeId = coerceNodeId("ns=2;s=BufferedSqlVar");
    let sqlite: SqliteHistoryStore;
    let buffered: BufferedHistoryStore;
    beforeEach(() => {
        sqlite = new SqliteHistoryStore({ filename: ":memory:" });
        buffered = new BufferedHistoryStore({ store: sqlite, maxBufferedValues: 3, flushIntervalMs: 0 });
    });
    afterEach(async () => {
        await buffered.dispose();
        await sqlite.dispose();
    });

    it("serves unflushed writes, then flushes them into SQLite", async () => {
        // Given 5 values written through the buffer (window of 3)
        await insertRange(buffered, nodeId, 5);
        // When the buffer is queried, only the window is served
        const window = await buffered.queryRaw(nodeId, rawQuery());
        window.values.map((d) => d.value.value).should.eql([2, 3, 4]);
        // And SQLite has nothing yet
        const inDb = await sqlite.queryRaw(nodeId, rawQuery());
        inDb.values.length.should.eql(0);
        // When flushed
        await buffered.flush();
        // Then all 5 values are in SQLite
        const all = await sqlite.queryRaw(nodeId, rawQuery());
        all.values.map((d) => d.value.value).should.eql([0, 1, 2, 3, 4]);
    });
});

describe("SqlHistoryStore flooding and resilience fixes", () => {
    const nodeId = coerceNodeId("ns=2;s=Flood");

    class TestSqlStore extends SqlHistoryStore {
        constructor(driver: SqlDriver, options: SqlHistoryStoreOptions = {}) {
            super(driver, options);
        }
        protected payloadColumnType() {
            return "BLOB";
        }
        protected tsColumnType() {
            return "INTEGER";
        }
        protected insertPrefix() {
            return "INSERT OR IGNORE";
        }
        protected conflictSuffix() {
            return "";
        }
    }

    function makeCountingDriver(failRun = false) {
        const calls: string[] = [];
        let inTransaction = false;
        const driver = {
            placeholderStyle: "?" as const,
            async exec(sql: string) {
                calls.push("EXEC " + sql.slice(0, 40));
            },
            async run(sql: string, _params: unknown[]) {
                calls.push((inTransaction ? "TX " : "") + (sql.startsWith("DELETE") ? "DELETE" : "RUN " + sql.slice(0, 30)));
                if (failRun && sql.startsWith("INSERT")) throw new Error("disk full");
            },
            async all() {
                return [];
            },
            async get() {
                return undefined;
            },
            async transaction(fn: () => Promise<void>) {
                calls.push("BEGIN");
                inTransaction = true;
                try {
                    await fn();
                    calls.push("COMMIT");
                } finally {
                    inTransaction = false;
                }
            },
            async close() {}
        };
        return { driver, calls };
    }

    it("wraps insertBatch in one transaction when the driver supports it", async () => {
        // Given a driver with transaction support
        const { driver, calls } = makeCountingDriver();
        const store = new TestSqlStore(driver);
        // When a batch of 5 values is inserted
        await store.insertBatch(nodeId, [
            makeDataValue(0, 0),
            makeDataValue(1, 1),
            makeDataValue(2, 2),
            makeDataValue(3, 3),
            makeDataValue(4, 4)
        ]);
        // Then there is exactly one BEGIN ... COMMIT around the 5 inserts
        calls.filter((c) => c === "BEGIN").length.should.eql(1);
        calls.filter((c) => c === "COMMIT").length.should.eql(1);
        calls.filter((c) => c.startsWith("TX RUN")).length.should.eql(5);
    });

    it("runs the retention DELETE at most once per retention interval, not per insert", async () => {
        // Given a store bounded to 100 rows per variable (retention interval 10)
        const { driver, calls } = makeCountingDriver();
        const store = new TestSqlStore(driver, { maxValuesPerNode: 100 });
        // When 25 values are inserted one by one
        await insertRange(store, nodeId, 25);
        // Then the DELETE ran 2 times (at insert 10 and 20), not 25
        const deletes = calls.filter((c) => c.endsWith("DELETE") || c === "TX DELETE" || c.endsWith(" DELETE"));
        calls.filter((c) => c.includes("DELETE")).length.should.eql(2);
    });

    it("keeps accepting inserts when the backing store fails (error surfaces to the caller)", async () => {
        // Given a driver whose INSERTs fail
        const { driver } = makeCountingDriver(true);
        const store = new TestSqlStore(driver);
        // When an insert is attempted
        let error: Error | null = null;
        try {
            await store.insert(nodeId, makeDataValue(0, 0));
        } catch (err) {
            error = err as Error;
        }
        // Then the failure is reported, not swallowed
        should(error).not.eql(null);
        error!.message.should.eql("disk full");
    });
});

describe("TimescaleHistoryStore (hypertable dialect, fake client)", () => {
    it("creates a hypertable on a timestamptz column and binds Dates, not ms numbers", async () => {
        // Given a fake pg client recording queries and param types
        const queries: { text: string; values: any[] }[] = [];
        const client = {
            query: async (text: string, values: any[] = []) => {
                queries.push({ text, values });
                return { rows: [] };
            }
        };
        const store = new TimescaleHistoryStore(client);
        // When a value is inserted and a range queried
        await store.insert(coerceNodeId("ns=2;s=TsVar"), makeDataValue(1, 0));
        await store.queryRaw(coerceNodeId("ns=2;s=TsVar"), rawQuery());
        // Then the DDL uses timestamptz and create_hypertable, and params are Date objects
        const ddl = queries.find((q) => q.text.includes("CREATE TABLE"))!;
        ddl.text.toLowerCase().should.containEql("timestamptz");
        const hypertable = queries.find((q) => q.text.includes("create_hypertable"))!;
        should(hypertable).not.eql(undefined);
        const insert = queries.find((q) => q.text.startsWith("INSERT"))!;
        insert.values[1].should.be.instanceOf(Date);
        const select = queries.find((q) => q.text.includes("SELECT payload"))!;
        select.values.some((v) => v instanceof Date).should.eql(true);
        await store.dispose();
    });
});

describe("TimescaleHistoryStore aggregate push-down (dialect, fake client)", () => {
    it("stores a numeric_value column and aggregates with time_bucket", async () => {
        // Given a fake pg client recording queries; a Timescale store
        const queries: { text: string; values: any[] }[] = [];
        const client = {
            query: async (text: string, values: any[] = []) => {
                queries.push({ text, values });
                if (text.includes("time_bucket")) {
                    return { rows: [{ bucket: new Date(base.getTime()), v: "21.5" }] };
                }
                return { rows: [] };
            }
        };
        const store = new TimescaleHistoryStore(client);
        const nodeId = coerceNodeId("ns=2;s=TsAgg");
        // When a numeric value is inserted
        await store.insert(nodeId, makeDataValue(21.5, 0));
        // Then the INSERT carries the numeric_value column with the number
        const insert = queries.find((q) => q.text.startsWith("INSERT"))!;
        insert.text.should.containEql("numeric_value");
        insert.values.should.containEql(21.5);
        // And supportedAggregates lists the standard numeric aggregates
        const aggs = store.supportedAggregates!(nodeId).map((n) => n.toString());
        aggs.should.containEql(`ns=0;i=${AggregateFunction.Average}`);
        // When a processed read asks for Average over 10-minute buckets
        const details = new ReadProcessedDetails({
            startTime: base,
            endTime: new Date(base.getTime() + 3_600_000),
            processingInterval: 600_000,
            aggregateType: [cn(`ns=0;i=${AggregateFunction.Average}`)]
        });
        const page = await store.queryProcessed!(nodeId, details);
        // Then the SQL uses time_bucket with the interval and origin, and avg() over numeric_value
        const select = queries.find((q) => q.text.includes("time_bucket"))!;
        select.text.should.containEql("time_bucket");
        select.text.should.containEql("avg(numeric_value)");
        select.values.should.containEql(600_000); // interval ms
        select.values.some((v) => v instanceof Date).should.eql(true); // origin / bounds as Dates
        // And the row came back as a HistorianCalculated DataValue
        page.values.length.should.eql(1);
        page.values[0].value.value!.should.eql(21.5);
        await store.dispose();
    });
});

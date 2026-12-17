import type { RawHistoryQuery } from "node-opcua-address-space-base";
import { AggregateFunction } from "node-opcua-constants";
import { DataValue } from "node-opcua-data-value";
import { coerceNodeId, type NodeId } from "node-opcua-nodeid";
import { ReadProcessedDetails } from "node-opcua-service-history";
import { StatusCodes } from "node-opcua-status-code";
import { DataType } from "node-opcua-variant";
import should from "should";
import { PostgresHistoryStore, TimescaleHistoryStore } from "../dist/index.js";

/**
 * Docker-gated integration tests for PostgresHistoryStore and TimescaleHistoryStore.
 *
 * They run only when HISTORY_SQL_DOCKER=1 AND the matching URL env var is set:
 *
 *   HISTORY_SQL_PG_URL    postgres://user:pass@host:5432/db     (postgres image)
 *   HISTORY_SQL_TSDB_URL  postgres://user:pass@host:5433/db     (timescale/timescaledb image)
 *
 * The `pg` module is imported dynamically (through a variable specifier, so this
 * file type-checks without pg installed) only when the gate is on: the default sqlite
 * test run has no dependency on it. .github/workflows/history-sql.yml provides the
 * two services and sets the env vars.
 *
 * The tests follow the Given / When / Then pattern: each `it` reads as a scenario.
 */

const RUN = process.env.HISTORY_SQL_DOCKER === "1";
const PG_URL = process.env.HISTORY_SQL_PG_URL;
const TSDB_URL = process.env.HISTORY_SQL_TSDB_URL;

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

/** load `pg` at runtime, only when the docker gate is on */
async function loadPg(): Promise<any> {
    const specifier = "pg";
    return await import(specifier);
}

async function makeClient(url: string): Promise<any> {
    const pg = await loadPg();
    const client = new pg.Client({ connectionString: url });
    await client.connect();
    return client;
}

(RUN && PG_URL ? describe : describe.skip)("PostgresHistoryStore (docker, HISTORY_SQL_PG_URL)", function () {
    this.timeout(30_000);
    const nodeId = coerceNodeId("ns=2;s=DockerPgVar");
    const table = "opcua_history_docker_pg";
    let client: any;
    let store: PostgresHistoryStore;

    before(async () => {
        // Given a reachable Postgres and a clean table
        client = await makeClient(PG_URL!);
        await client.query(`DROP TABLE IF EXISTS ${table}`);
        store = new PostgresHistoryStore(client, { tableName: table });
    });
    after(async () => {
        // drop the table BEFORE dispose: dispose closes the client (the store owns it now)
        await client.query(`DROP TABLE IF EXISTS ${table}`).catch(() => {});
        await store.dispose().catch(() => {});
        await client.end().catch(() => {});
    });

    it("round-trips values through a real Postgres", async () => {
        // Given 5 values inserted into Postgres
        await insertRange(store, nodeId, 5);
        // When the whole range is queried ascending
        const page = await store.queryRaw(nodeId, rawQuery());
        // Then all 5 come back oldest first, values and timestamps intact
        page.hasMore.should.eql(false);
        page.values.map((d) => d.value.value).should.eql([0, 1, 2, 3, 4]);
        should(page.values[2].sourceTimestamp?.getTime()).eql(base.getTime() + 2000);
        page.values[2].statusCode.should.eql(StatusCodes.Good);
    });

    it("paginates with cursors against real Postgres", async () => {
        // Given 5 values (from the previous test)
        const q = rawQuery({ limit: 2 });
        // When read page by page, following the cursor
        const pages: number[][] = [];
        let cursor: string | undefined;
        do {
            const p = await store.queryRaw(nodeId, q, cursor);
            pages.push(p.values.map((d) => d.value.value as number));
            cursor = p.hasMore ? p.cursor : undefined;
        } while (cursor);
        // Then pages of 2 in order, last page of 1
        pages.should.eql([[0, 1], [2, 3], [4]]);
    });

    it("finds bounding values and the oldest timestamp in real Postgres", async () => {
        // Given the 5 values at t+0 .. t+4
        // When the bounds around t+2 and the archive starts are queried
        const before = await store.findBoundBefore!(nodeId, new Date(base.getTime() + 2500));
        const after = await store.findBoundAfter!(nodeId, new Date(base.getTime() + 1500));
        const start = await store.startOfArchive!(nodeId);
        const oldest = await store.oldestStoredTimestamp!();
        // Then they are the values at t+2 / t+2 and the earliest timestamps
        should(before?.value.value).eql(2);
        should(after?.value.value).eql(2);
        should(start?.getTime()).eql(base.getTime());
        should(oldest?.getTime()).eql(base.getTime());
        // And a second variable backfilled older moves the server-wide oldest
        const other = coerceNodeId("ns=2;s=DockerPgOther");
        await store.insert(other, makeDataValue(9, -60));
        should((await store.oldestStoredTimestamp!())?.getTime()).eql(base.getTime() - 60_000);
    });
});

(RUN && TSDB_URL ? describe : describe.skip)("TimescaleHistoryStore (docker, HISTORY_SQL_TSDB_URL)", function () {
    this.timeout(60_000);
    const nodeId = coerceNodeId("ns=2;s=DockerTsVar");
    const table = "opcua_history_docker_tsdb";
    let client: any;
    let store: TimescaleHistoryStore;

    before(async () => {
        // Given a reachable TimescaleDB and a clean table
        client = await makeClient(TSDB_URL!);
        await client.query(`DROP TABLE IF EXISTS ${table}`);
        store = new TimescaleHistoryStore(client, { tableName: table });
    });
    after(async () => {
        // drop the table BEFORE dispose: dispose closes the client (the store owns it now)
        await client.query(`DROP TABLE IF EXISTS ${table}`).catch(() => {});
        await store.dispose().catch(() => {});
        await client.end().catch(() => {});
    });

    it("creates a hypertable and round-trips values", async () => {
        // Given 5 values inserted into the hypertable
        await insertRange(store, nodeId, 5);
        // When queried back
        const page = await store.queryRaw(nodeId, rawQuery());
        // Then they round-trip
        page.values.map((d) => d.value.value).should.eql([0, 1, 2, 3, 4]);
        // And the table really is a hypertable
        const check = await client.query(
            "SELECT count(*)::int AS n FROM timescaledb_information.hypertables WHERE hypertable_name = $1",
            [table]
        );
        check.rows[0].n.should.eql(1);
    });

    it("computes Average natively with time_bucket", async () => {
        // Given 3 values in the same minute (t+0s=10, t+10s=20, t+20s=30)
        const aggNode = coerceNodeId("ns=2;s=DockerTsAgg");
        await store.insert(aggNode, makeDataValue(10, 0));
        await store.insert(aggNode, makeDataValue(20, 10));
        await store.insert(aggNode, makeDataValue(30, 20));
        // When a processed read asks for the Average over 1-minute buckets
        const details = new ReadProcessedDetails({
            startTime: base,
            endTime: new Date(base.getTime() + 600_000),
            processingInterval: 60_000,
            aggregateType: [coerceNodeId(`ns=0;i=${AggregateFunction.Average}`)]
        });
        const page = await store.queryProcessed!(aggNode, details);
        // Then the first bucket averages 10, 20, 30 into 20
        page.values.length.should.be.greaterThan(0);
        should(page.values[0].value.value).eql(20);
        // And supportedAggregates advertises Average for the variable
        const aggs = store.supportedAggregates!(aggNode).map((n) => n.toString());
        aggs.should.containEql(`ns=0;i=${AggregateFunction.Average}`);
    });
});

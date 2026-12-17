import type { RawHistoryQuery } from "node-opcua-address-space-base";
import { DataValue } from "node-opcua-data-value";
import { coerceNodeId } from "node-opcua-nodeid";
import { StatusCodes } from "node-opcua-status-code";
import { DataType } from "node-opcua-variant";
import should from "should";
import { WorkerHistoryStore } from "../dist/index.js";

// Given / When / Then style, as in the other test files.

const base = new Date("2024-01-01T00:00:00.000Z");

function makeDataValue(value: number, seconds: number): DataValue {
    return new DataValue({
        value: { dataType: DataType.Double, value },
        sourceTimestamp: new Date(base.getTime() + seconds * 1000),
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

describe("WorkerHistoryStore (HistoryStore in a worker thread)", () => {
    const nodeId = coerceNodeId("ns=2;s=WorkerVar");
    let store: WorkerHistoryStore;
    beforeEach(() => {
        store = WorkerHistoryStore.createSqlite({ filename: ":memory:" });
    });
    afterEach(async () => {
        await store.dispose();
    });

    it("round-trips inserts, paged reads, bounds and startOfArchive through the thread boundary", async () => {
        // Given 10 values inserted from the main thread into the worker's SQLite
        for (let i = 0; i < 10; i++) {
            await store.insert(nodeId, makeDataValue(i, i));
        }
        // When the range is read page by page, 4 at a time
        const p1 = await store.queryRaw(nodeId, rawQuery({ limit: 4 }));
        const p2 = await store.queryRaw(nodeId, rawQuery({ limit: 4 }), p1.cursor);
        const p3 = await store.queryRaw(nodeId, rawQuery({ limit: 4 }), p2.cursor);
        // Then the pages are complete and in order, with values decoded back to DataValues
        p1.values.map((d) => d.value.value).should.eql([0, 1, 2, 3]);
        p1.hasMore.should.eql(true);
        should(p1.cursor).be.a.String();
        p2.values.map((d) => d.value.value).should.eql([4, 5, 6, 7]);
        p3.values.map((d) => d.value.value).should.eql([8, 9]);
        p3.hasMore.should.eql(false);
        // And bounds / startOfArchive cross the boundary too
        const before = await store.findBoundBefore!(nodeId, new Date(base.getTime() + 5000));
        before!.value.value!.should.eql(4);
        const after = await store.findBoundAfter!(nodeId, new Date(base.getTime() + 5000));
        after!.value.value!.should.eql(6);
        (await store.startOfArchive!(nodeId))!.should.eql(base);
    });

    it("batches inserts in the worker", async () => {
        // Given a batch of 3 values
        await store.insertBatch!(nodeId, [makeDataValue(0, 0), makeDataValue(1, 1), makeDataValue(2, 2)]);
        // When the range is queried
        const page = await store.queryRaw(nodeId, rawQuery());
        // Then all 3 are there
        page.values.length.should.eql(3);
    });
});

import fs from "node:fs";
import type { HistoryStore, RawHistoryQuery } from "node-opcua-address-space-base";
import { AggregateFunction } from "node-opcua-constants";
import { DataValue } from "node-opcua-data-value";
import { describeWithLeakDetector as describe } from "node-opcua-leak-detector";
import { coerceNodeId, type NodeId } from "node-opcua-nodeid";
import { nodesets } from "node-opcua-nodesets";
import { type HistoryData, ReadProcessedDetails, ReadRawModifiedDetails } from "node-opcua-service-history";
import { StatusCodes } from "node-opcua-status-code";
import { DataType } from "node-opcua-variant";
import should from "should";
import {
    AddressSpace,
    BufferedHistoryStore,
    type ContinuationPoint,
    ContinuationPointManager,
    getHistoryStore,
    InMemoryHistoryStore,
    installHistoryStore,
    SessionContext
} from "../../dist/api/index.js";
import { generateAddressSpace } from "../../nodeJS.js";
import { date_add } from "../../testHelpers.js";

// The tests in this file follow the Given / When / Then pattern: each `it` reads as a
// scenario, with the // Given, // When and // Then steps marked by comments.

const base = new Date("2024-01-01T00:00:00.000Z");

function makeDataValue(value: number, seconds: number, picoseconds = 0): DataValue {
    return new DataValue({
        value: { dataType: DataType.Double, value },
        sourceTimestamp: date_add(base, { seconds }),
        sourcePicoseconds: picoseconds,
        statusCode: StatusCodes.Good
    });
}

function rawQuery(overrides: Partial<RawHistoryQuery> = {}): RawHistoryQuery {
    return {
        startTime: date_add(base, { seconds: -100 }),
        endTime: date_add(base, { seconds: 100 }),
        limit: 0,
        order: "asc",
        isReadModified: false,
        ...overrides
    };
}

async function insertRange(store: HistoryStore, nodeId: NodeId, count: number): Promise<void> {
    for (let i = 0; i < count; i++) {
        await store.insert(nodeId, makeDataValue(i, i));
    }
}

describe("InMemoryHistoryStore (HistoryStore adapter)", () => {
    const nodeId = coerceNodeId("ns=2;s=MyVar");
    let store: InMemoryHistoryStore;
    beforeEach(() => {
        store = new InMemoryHistoryStore();
    });
    afterEach(async () => {
        await store.dispose();
    });

    it("reads back all inserted values in ascending order", async () => {
        // Given a store holding 5 values
        await insertRange(store, nodeId, 5);
        // When the whole time range is queried ascending, with no limit
        const page = await store.queryRaw(nodeId, rawQuery());
        // Then all 5 values come back oldest first, with no continuation
        page.hasMore.should.eql(false);
        should(page.cursor).eql(undefined);
        page.values.map((d) => d.value.value).should.eql([0, 1, 2, 3, 4]);
    });

    it("reads values in descending order", async () => {
        // Given a store holding 5 values
        await insertRange(store, nodeId, 5);
        // When the range is queried descending
        const page = await store.queryRaw(nodeId, rawQuery({ order: "desc" }));
        // Then the values come back newest first
        page.values.map((d) => d.value.value).should.eql([4, 3, 2, 1, 0]);
    });

    it("filters on the inclusive [startTime, endTime] range", async () => {
        // Given a store holding values at t+0 .. t+9
        await insertRange(store, nodeId, 10);
        // When only the t+2 .. t+5 window is queried
        const page = await store.queryRaw(
            nodeId,
            rawQuery({ startTime: date_add(base, { seconds: 2 }), endTime: date_add(base, { seconds: 5 }) })
        );
        // Then only the values inside the window, boundaries included, come back
        page.values.map((d) => d.value.value).should.eql([2, 3, 4, 5]);
    });

    it("paginates ascending with limit + opaque cursor", async () => {
        // Given a store holding 10 values
        await insertRange(store, nodeId, 10);
        const q = rawQuery({ limit: 3 });
        // When the range is read page by page, following the returned cursor
        const p1 = await store.queryRaw(nodeId, q);
        const p2 = await store.queryRaw(nodeId, q, p1.cursor);
        const p3 = await store.queryRaw(nodeId, q, p2.cursor);
        const p4 = await store.queryRaw(nodeId, q, p3.cursor);
        // Then each page holds 3 values, in order, and the last page reports no more data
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
        // Given a store holding 7 values
        await insertRange(store, nodeId, 7);
        const q = rawQuery({ limit: 3, order: "desc" });
        // When the range is read page by page, newest first
        const p1 = await store.queryRaw(nodeId, q);
        const p2 = await store.queryRaw(nodeId, q, p1.cursor);
        const p3 = await store.queryRaw(nodeId, q, p2.cursor);
        // Then the pages are 6-5-4, 3-2-1, 0 and the last one has no continuation
        p1.values.map((d) => d.value.value).should.eql([6, 5, 4]);
        p2.values.map((d) => d.value.value).should.eql([3, 2, 1]);
        p3.values.map((d) => d.value.value).should.eql([0]);
        p3.hasMore.should.eql(false);
    });

    it("continues past duplicate timestamps using picoseconds in the cursor", async () => {
        // Given two values sharing the same timestamp, distinguished by picoseconds
        await store.insert(nodeId, makeDataValue(1, 5, 0));
        await store.insert(nodeId, makeDataValue(2, 5, 7));
        const q = rawQuery({ limit: 1 });
        // When reading one value per page
        const p1 = await store.queryRaw(nodeId, q);
        const p2 = await store.queryRaw(nodeId, q, p1.cursor);
        // Then the cursor moves past both, thanks to the picoseconds part
        should(p1.values[0]?.value.value).eql(1);
        p1.hasMore.should.eql(true);
        should(p2.values[0]?.value.value).eql(2);
        p2.hasMore.should.eql(false);
    });

    it("finds bounding values strictly before / after a date", async () => {
        // Given values at t+0 .. t+4
        await insertRange(store, nodeId, 5);
        // When the nearest values around t+2 are looked up
        const before = await store.findBoundBefore!(nodeId, date_add(base, { seconds: 2 }));
        const after = await store.findBoundAfter!(nodeId, date_add(base, { seconds: 2 }));
        // Then they are the values at t+1 and t+3 (strictly before / after)
        should(before).not.eql(null);
        should(before?.value.value).eql(1);
        should(after).not.eql(null);
        should(after?.value.value).eql(3);
        // And outside the stored range there is no bound
        should(await store.findBoundBefore!(nodeId, base)).eql(null);
        should(await store.findBoundAfter!(nodeId, date_add(base, { seconds: 4 }))).eql(null);
    });

    it("exposes startOfArchive as the earliest stored timestamp", async () => {
        // Given an empty store, then a store with values from t+0
        should(await store.startOfArchive!(nodeId)).eql(null);
        await insertRange(store, nodeId, 3);
        // When startOfArchive is queried
        // Then it is the timestamp of the first stored value
        should((await store.startOfArchive!(nodeId))?.getTime()).eql(date_add(base, { seconds: 0 }).getTime());
    });

    it("exposes oldestStoredTimestamp as the earliest timestamp across all variables", async () => {
        // Given an empty store
        should(await store.oldestStoredTimestamp!()).eql(null);
        // And values for two variables, the oldest being on the second variable
        await insertRange(store, nodeId, 3); // t+0 .. t+2
        const other = coerceNodeId("ns=2;s=Other");
        await store.insert(other, makeDataValue(9, -10)); // t-10
        // When the server-wide oldest timestamp is queried
        // Then it is the earliest across both variables
        should((await store.oldestStoredTimestamp!())?.getTime()).eql(date_add(base, { seconds: -10 }).getTime());
        // And when an older value is backfilled into an existing timeline (insertion order
        // is NOT sorted), the per-node startOfArchive and the global min follow it
        await store.insert(nodeId, makeDataValue(8, -20)); // t-20
        should((await store.startOfArchive!(nodeId))?.getTime()).eql(date_add(base, { seconds: -20 }).getTime());
        should((await store.oldestStoredTimestamp!())?.getTime()).eql(date_add(base, { seconds: -20 }).getTime());
    });

    it("keeps timelines isolated per nodeId", async () => {
        // Given values stored for one variable only
        const other = coerceNodeId("ns=2;s=Other");
        await insertRange(store, nodeId, 3);
        // When another variable is queried
        const page = await store.queryRaw(other, rawQuery());
        // Then it comes back empty
        page.values.length.should.eql(0);
        page.hasMore.should.eql(false);
    });

    it("trims the oldest values past maxValuesPerNode", async () => {
        // Given a store bounded to 3 values per variable
        const bounded = new InMemoryHistoryStore({ maxValuesPerNode: 3 });
        // When 5 values are inserted
        await insertRange(bounded, nodeId, 5);
        // Then only the 3 most recent remain
        const page = await bounded.queryRaw(nodeId, rawQuery());
        page.values.map((d) => d.value.value).should.eql([2, 3, 4]);
        await bounded.dispose();
    });

    it("inserts values in batch", async () => {
        // Given a batch of 3 values inserted at once
        await store.insertBatch!(nodeId, [makeDataValue(0, 0), makeDataValue(1, 1), makeDataValue(2, 2)]);
        // When the range is queried
        const page = await store.queryRaw(nodeId, rawQuery());
        // Then all 3 are there
        page.values.length.should.eql(3);
    });

    it("returns an empty page after dispose", async () => {
        // Given a store holding 3 values
        await insertRange(store, nodeId, 3);
        // When the store is disposed
        await store.dispose();
        // Then reads come back empty
        const page = await store.queryRaw(nodeId, rawQuery());
        page.values.length.should.eql(0);
    });
});

describe("BufferedHistoryStore (write-behind decorator over a HistoryStore)", () => {
    const nodeId = coerceNodeId("ns=2;s=BufferedVar");
    let backing: InMemoryHistoryStore;
    let buffered: BufferedHistoryStore;
    beforeEach(() => {
        backing = new InMemoryHistoryStore();
        buffered = new BufferedHistoryStore({ store: backing, maxBufferedValues: 3, flushIntervalMs: 0 });
    });
    afterEach(async () => {
        await buffered.dispose();
    });

    it("exposes oldestStoredTimestamp across backing store and buffered window", async () => {
        // Given one old value in the backing store and a newer one still in the buffer
        await backing.insert(nodeId, makeDataValue(0, -5));
        await buffered.insert(nodeId, makeDataValue(1, 0));
        // When the server-wide oldest timestamp is queried
        // Then it comes from the backing store (the buffer holds nothing older)
        should((await buffered.oldestStoredTimestamp!())?.getTime()).eql(date_add(base, { seconds: -5 }).getTime());
        // And when the buffer holds the older value
        await backing.dispose();
        const backing2 = new InMemoryHistoryStore();
        const buffered2 = new BufferedHistoryStore({ store: backing2, maxBufferedValues: 3, flushIntervalMs: 0 });
        await buffered2.insert(nodeId, makeDataValue(1, -20));
        await backing2.insert(nodeId, makeDataValue(0, 0));
        // Then the buffered (not yet flushed) older value wins
        should((await buffered2.oldestStoredTimestamp!())?.getTime()).eql(date_add(base, { seconds: -20 }).getTime());
        await buffered2.dispose();
    });

    it("serves unflushed writes before the flush (read-your-writes)", async () => {
        // Given 3 values written through the buffer, not flushed yet
        await insertRange(buffered, nodeId, 3);
        // When the buffer is queried
        const fromBuffer = await buffered.queryRaw(nodeId, rawQuery());
        // Then the 3 values are already visible
        fromBuffer.values.length.should.eql(3);
        // And the backing store has not received them yet
        const fromBacking = await backing.queryRaw(nodeId, rawQuery());
        fromBacking.values.length.should.eql(0);
        // When the buffer is flushed
        await buffered.flush();
        // Then the backing store has the values
        const afterFlush = await backing.queryRaw(nodeId, rawQuery());
        afterFlush.values.length.should.eql(3);
    });

    it("bounds the read window but flushes every pending value", async () => {
        // Given a buffer with a read window of 3, fed with 5 values
        await insertRange(buffered, nodeId, 5);
        // When the buffer is queried, only the 3 latest are served
        const window = await buffered.queryRaw(nodeId, rawQuery());
        window.values.map((d) => d.value.value).should.eql([2, 3, 4]);
        // When flushed, all 5 pending values reach the backing store: nothing is lost
        await buffered.flush();
        const all = await backing.queryRaw(nodeId, rawQuery());
        all.values.map((d) => d.value.value).should.eql([0, 1, 2, 3, 4]);
    });

    it("merges backing and buffered values, deduplicated by (timestamp, picoseconds)", async () => {
        // Given 2 values already in the backing store, 2 more in the buffer,
        // and a duplicate of a buffered value written directly to the backing store
        await backing.insert(nodeId, makeDataValue(0, 0));
        await backing.insert(nodeId, makeDataValue(1, 1));
        await buffered.insert(nodeId, makeDataValue(2, 2));
        await buffered.insert(nodeId, makeDataValue(3, 3));
        await backing.insert(nodeId, makeDataValue(1, 1));
        // When the buffer is queried
        const page = await buffered.queryRaw(nodeId, rawQuery());
        // Then the merged view is ordered and each (timestamp, picoseconds) appears once
        page.values.map((d) => d.value.value).should.eql([0, 1, 2, 3]);
    });

    it("answers bounding values across backing store and buffer", async () => {
        // Given one value in the backing store (t+0) and one in the buffer (t+4)
        await backing.insert(nodeId, makeDataValue(0, 0));
        await buffered.insert(nodeId, makeDataValue(10, 4));
        // When the bounds around t+2 are looked up
        const before = await buffered.findBoundBefore!(nodeId, date_add(base, { seconds: 2 }));
        const after = await buffered.findBoundAfter!(nodeId, date_add(base, { seconds: 2 }));
        // Then they come from the backing store and the buffer respectively
        should(before?.value.value).eql(0);
        should(after?.value.value).eql(10);
    });

    it("flushes pending values on dispose", async () => {
        // Given 4 unflushed values in the buffer
        await insertRange(buffered, nodeId, 4);
        // When the buffer is disposed
        await buffered.dispose();
        // Then everything pending has been flushed to the backing store
        const all = await backing.queryRaw(nodeId, rawQuery());
        all.values.length.should.eql(4);
    });
});

describe("HistoryStore wiring: HistoryRead served through the port", () => {
    const context = new SessionContext({
        session: {
            continuationPointManager: new ContinuationPointManager(),
            getSessionId: () => coerceNodeId(1)
        }
    });
    let addressSpace: AddressSpace;
    before(async () => {
        addressSpace = AddressSpace.create();
        const xml_files = [nodesets.standard];
        fs.existsSync(xml_files[0]).should.be.eql(true, `file ${xml_files[0]} must exist`);
        addressSpace.registerNamespace("MyPrivateNamespace");
        await generateAddressSpace(addressSpace, xml_files);
    });
    after(() => {
        addressSpace.dispose();
    });

    async function readRaw(
        node: any,
        details: ReadRawModifiedDetails,
        continuationPoint: ContinuationPoint | null,
        releaseContinuationPoints = false
    ) {
        return await node.historyRead(context, details, null, null, { continuationPoint, releaseContinuationPoints });
    }

    it("registers a store per address space with installHistoryStore", () => {
        // Given an address space with no store installed
        should(getHistoryStore(addressSpace)).eql(undefined);
        // When a store is installed on it
        const store = new InMemoryHistoryStore();
        installHistoryStore(addressSpace, store);
        // Then getHistoryStore returns it, until it is uninstalled
        should(getHistoryStore(addressSpace)).eql(store);
        installHistoryStore(addressSpace, undefined);
        should(getHistoryStore(addressSpace)).eql(undefined);
    });

    it("serves raw HistoryRead through a per-node store option", async () => {
        // Given a historizing variable backed by an InMemoryHistoryStore
        const store = new InMemoryHistoryStore();
        const node = addressSpace.getOwnNamespace().addVariable({
            browseName: "VarWithStore",
            dataType: "Double"
        });
        addressSpace.installHistoricalDataNode(node, { store });
        should(node.historyStore).eql(store);
        // And 5 values written to the variable
        for (let i = 0; i < 5; i++) {
            node.setValueFromSource({ dataType: "Double", value: i }, StatusCodes.Good, date_add(base, { seconds: i }));
        }
        // When a raw HistoryRead covers the whole range
        const details = new ReadRawModifiedDetails({
            startTime: date_add(base, { seconds: -10 }),
            endTime: date_add(base, { seconds: 10 }),
            isReadModified: false,
            numValuesPerNode: 0
        });
        const result = await readRaw(node, details, null);
        // Then the 5 values come back in order, read through the store
        result.statusCode.should.eql(StatusCodes.Good);
        const dataValues = (result.historyData as HistoryData).dataValues!;
        dataValues.map((d) => d.value.value).should.eql([0, 1, 2, 3, 4]);
        await store.dispose();
    });

    it("supports continuation points on the store path", async () => {
        // Given a store-backed variable holding 5 values
        const store = new InMemoryHistoryStore();
        const node = addressSpace.getOwnNamespace().addVariable({
            browseName: "VarWithStoreCP",
            dataType: "Double"
        });
        addressSpace.installHistoricalDataNode(node, { store });
        for (let i = 0; i < 5; i++) {
            node.setValueFromSource({ dataType: "Double", value: i }, StatusCodes.Good, date_add(base, { seconds: i }));
        }
        const details = new ReadRawModifiedDetails({
            startTime: date_add(base, { seconds: -10 }),
            endTime: date_add(base, { seconds: 10 }),
            isReadModified: false,
            numValuesPerNode: 2
        });
        // When the history is read 2 values at a time, following the continuation point
        const r1 = await readRaw(node, details, null);
        const r2 = await readRaw(node, details, r1.continuationPoint);
        const r3 = await readRaw(node, details, r2.continuationPoint);
        // Then the values arrive in pages of 2, and the last page has no continuation point
        should((r1.historyData as HistoryData).dataValues?.map((d) => d.value.value)).eql([0, 1]);
        should(r1.continuationPoint).not.eql(null);
        should((r2.historyData as HistoryData).dataValues?.map((d) => d.value.value)).eql([2, 3]);
        should(r2.continuationPoint).not.eql(null);
        should((r3.historyData as HistoryData).dataValues?.map((d) => d.value.value)).eql([4]);
        should(r3.continuationPoint).eql(null);
        await store.dispose();
    });

    it("computes bounding values from the store when returnBounds=true", async () => {
        // Given a store-backed variable holding 0 at t+0 and 10 at t+4
        const store = new InMemoryHistoryStore();
        const node = addressSpace.getOwnNamespace().addVariable({
            browseName: "VarWithStoreBounds",
            dataType: "Double"
        });
        addressSpace.installHistoricalDataNode(node, { store });
        node.setValueFromSource({ dataType: "Double", value: 0 }, StatusCodes.Good, date_add(base, { seconds: 0 }));
        node.setValueFromSource({ dataType: "Double", value: 10 }, StatusCodes.Good, date_add(base, { seconds: 4 }));
        // When a bounded read asks for t+2 .. t+6 with returnBounds=true
        const details = new ReadRawModifiedDetails({
            startTime: date_add(base, { seconds: 2 }),
            endTime: date_add(base, { seconds: 6 }),
            isReadModified: false,
            numValuesPerNode: 0,
            returnBounds: true
        });
        const result = await readRaw(node, details, null);
        // Then the answer is: the start bound (interpolated to 5 at t+2), the raw value at
        // t+4, and the end bound (BadBoundNotFound at t+6, nothing stored after t+4)
        result.statusCode.should.eql(StatusCodes.Good);
        const dataValues = (result.historyData as HistoryData).dataValues!;
        dataValues.length.should.eql(3);
        should(dataValues[0].sourceTimestamp).eql(date_add(base, { seconds: 2 }));
        should(dataValues[0].value.value).eql(5);
        should(dataValues[1].sourceTimestamp).eql(date_add(base, { seconds: 4 }));
        should(dataValues[1].value.value).eql(10);
        should(dataValues[2].sourceTimestamp).eql(date_add(base, { seconds: 6 }));
        dataValues[2].statusCode.should.eql(StatusCodes.BadBoundNotFound);
        await store.dispose();
    });

    it("uses the address-space-wide store installed with installHistoryStore", async () => {
        // Given a store installed on the address space
        const store = new InMemoryHistoryStore();
        installHistoryStore(addressSpace, store);
        try {
            // And a historizing variable installed without any option
            const node = addressSpace.getOwnNamespace().addVariable({
                browseName: "VarWithGlobalStore",
                dataType: "Double"
            });
            addressSpace.installHistoricalDataNode(node);
            should(node.historyStore).eql(store);
            // And 3 values written to it
            for (let i = 0; i < 3; i++) {
                node.setValueFromSource({ dataType: "Double", value: i * 10 }, StatusCodes.Good, date_add(base, { seconds: i }));
            }
            // When a raw HistoryRead covers the range
            const details = new ReadRawModifiedDetails({
                startTime: date_add(base, { seconds: -10 }),
                endTime: date_add(base, { seconds: 10 }),
                isReadModified: false,
                numValuesPerNode: 0
            });
            const result = await readRaw(node, details, null);
            // Then the values are read through the installed store
            should((result.historyData as HistoryData).dataValues?.map((d) => d.value.value)).eql([0, 10, 20]);
        } finally {
            installHistoryStore(addressSpace, undefined);
            await store.dispose();
        }
    });

    it("keeps the legacy in-memory historian path when no store is installed", async () => {
        // Given a historizing variable with no store anywhere
        const node = addressSpace.getOwnNamespace().addVariable({
            browseName: "VarLegacy",
            dataType: "Double"
        });
        addressSpace.installHistoricalDataNode(node, { maxOnlineValues: 10 });
        // Then the variable has a historian and no store
        should(node.historyStore).eql(undefined);
        should((node as unknown as { varHistorian?: unknown }).varHistorian).not.eql(undefined);
        // When a value is written and the history read back
        node.setValueFromSource({ dataType: "Double", value: 42 }, StatusCodes.Good, date_add(base, { seconds: 0 }));
        const details = new ReadRawModifiedDetails({
            startTime: date_add(base, { seconds: -10 }),
            endTime: date_add(base, { seconds: 10 }),
            isReadModified: false,
            numValuesPerNode: 0
        });
        const result = await readRaw(node, details, null);
        // Then the legacy path answers with the value
        const dataValues = (result.historyData as HistoryData).dataValues!;
        dataValues.length.should.eql(1);
        should(dataValues[0].value.value).eql(42);
    });
});

describe("BufferedHistoryStore resilience", () => {
    const nodeId = coerceNodeId("ns=2;s=FailingBacking");

    it("reports flush failures and keeps pending values; dispose never rejects", async () => {
        // Given a backing store that always fails on insert, and a buffer in front of it
        let insertCalls = 0;
        const failing = {
            insert: async () => {
                insertCalls++;
                throw new Error("db down");
            },
            queryRaw: async () => ({ values: [], hasMore: false })
        };
        const buffered = new BufferedHistoryStore({ store: failing as unknown as HistoryStore, flushIntervalMs: 0 });
        await buffered.insert(nodeId, makeDataValue(1, 0));
        // When a flush is attempted
        let flushError: Error | null = null;
        try {
            await buffered.flush();
        } catch (err) {
            flushError = err as Error;
        }
        // Then the failure is reported to the caller
        should(flushError).not.eql(null);
        should(flushError?.message).eql("db down");
        // And the pending value is still there: a later flush can retry it
        insertCalls.should.eql(1);
        // When the buffer is disposed while the backing is still down
        // Then dispose completes without rejecting (the loss is logged, not thrown)
        await buffered.dispose();
        insertCalls.should.eql(2); // dispose retried the flush once
    });

    it("bounds the pending queue at maxPendingValues, dropping the oldest under a flood", async () => {
        // Given a backing store that always fails and a buffer capped at 3 pending values
        const failing = {
            insert: async () => {
                throw new Error("db down");
            },
            queryRaw: async () => ({ values: [], hasMore: false })
        };
        const buffered = new BufferedHistoryStore({
            store: failing as unknown as HistoryStore,
            flushIntervalMs: 0,
            maxPendingValues: 3
        });
        // When 5 values arrive while the backing is down
        const nodeId2 = coerceNodeId("ns=2;s=FloodPending");
        for (let i = 0; i < 5; i++) {
            await buffered.insert(nodeId2, makeDataValue(i, i));
        }
        // Then only the 3 most recent are kept pending (the 2 oldest are dropped and logged)
        buffered.pendingValueCount.should.eql(3);
        await buffered.dispose();
    });
});

describe("HistoryStore cursor pagination (streaming, memory-efficient)", () => {
    const context2 = new SessionContext({
        session: {
            continuationPointManager: new ContinuationPointManager(),
            getSessionId: () => coerceNodeId(1)
        }
    });
    let addressSpace2: AddressSpace;
    before(async () => {
        addressSpace2 = AddressSpace.create();
        addressSpace2.registerNamespace("MyPrivateNamespace");
        await generateAddressSpace(addressSpace2, [nodesets.standard]);
    });
    after(() => {
        addressSpace2.dispose();
    });

    async function readRaw(
        node: any,
        details: ReadRawModifiedDetails,
        continuationPoint: ContinuationPoint | null,
        release = false
    ) {
        return await node.historyRead(context2, details, null, null, { continuationPoint, releaseContinuationPoints: release });
    }

    it("pages a large range through the store with limit=numValuesPerNode, never limit=0", async () => {
        // Given a store holding 50,000 values, spied to record the requested limits
        const store = new InMemoryHistoryStore();
        const limits: number[] = [];
        const spy: HistoryStore = {
            insert: (n, v) => store.insert(n, v),
            queryRaw: (n, q, c) => {
                limits.push(q.limit);
                return store.queryRaw(n, q, c);
            },
            findBoundBefore: (n, d) => store.findBoundBefore!(n, d),
            findBoundAfter: (n, d) => store.findBoundAfter!(n, d)
        };
        const ns = addressSpace2.getOwnNamespace();
        const nodeId = coerceNodeId(`ns=${ns.index};s=BigVar`);
        for (let i = 0; i < 50_000; i++) {
            await store.insert(nodeId, makeDataValue(i, i));
        }
        const node = ns.addVariable({ browseName: "BigVar", nodeId, dataType: "Double" });
        addressSpace2.installHistoricalDataNode(node, { store: spy });
        // When the whole range is read 1000 values at a time, following the continuation points
        const details = new ReadRawModifiedDetails({
            startTime: date_add(base, { seconds: -10 }),
            endTime: date_add(base, { seconds: 60_000 }),
            isReadModified: false,
            numValuesPerNode: 1000
        });
        let count = 0;
        let cp: ContinuationPoint | null = null;
        do {
            const r = await readRaw(node, details, cp);
            count += ((r.historyData as HistoryData).dataValues ?? []).length;
            cp = (r.continuationPoint as ContinuationPoint | null) ?? null;
        } while (cp);
        // Then all 50,000 values arrived, and every store call asked for a page of 1000,
        // never limit=0 (which would have materialized the whole range in the server)
        count.should.eql(50_000);
        limits.length.should.eql(50);
        limits.every((l) => l === 1000).should.eql(true);
    });

    it("answers BadContinuationPointInvalid for an unknown continuation point on the store path", async () => {
        // Given a store-backed variable
        const store = new InMemoryHistoryStore();
        const node = addressSpace2.getOwnNamespace().addVariable({ browseName: "VarBadCP", dataType: "Double" });
        addressSpace2.installHistoricalDataNode(node, { store });
        const details = new ReadRawModifiedDetails({
            startTime: date_add(base, { seconds: -10 }),
            endTime: date_add(base, { seconds: 10 }),
            isReadModified: false,
            numValuesPerNode: 2
        });
        // When a read resumes from a continuation point the server never issued
        const r = await readRaw(node, details, Buffer.from("bogus"));
        // Then it is rejected
        r.statusCode.should.eql(StatusCodes.BadContinuationPointInvalid);
    });

    it("releases a cursor continuation point on releaseContinuationPoints", async () => {
        // Given a store-backed variable with 5 values
        const store = new InMemoryHistoryStore();
        const ns = addressSpace2.getOwnNamespace();
        const nodeId = coerceNodeId(`ns=${ns.index};s=RelVar`);
        for (let i = 0; i < 5; i++) {
            await store.insert(nodeId, makeDataValue(i, i));
        }
        const node = ns.addVariable({ browseName: "RelVar", nodeId, dataType: "Double" });
        addressSpace2.installHistoricalDataNode(node, { store });
        const details = new ReadRawModifiedDetails({
            startTime: date_add(base, { seconds: -10 }),
            endTime: date_add(base, { seconds: 10 }),
            isReadModified: false,
            numValuesPerNode: 2
        });
        // When a first page is read, then the continuation point is released
        const r1 = await readRaw(node, details, null);
        should(r1.continuationPoint).not.eql(null);
        const r2 = await readRaw(node, details, r1.continuationPoint, true);
        // Then the release answers Good with no data
        r2.statusCode.should.eql(StatusCodes.Good);
        ((r2.historyData as HistoryData).dataValues ?? []).length.should.eql(0);
        // And the released point is now invalid
        const r3 = await readRaw(node, details, r1.continuationPoint);
        r3.statusCode.should.eql(StatusCodes.BadContinuationPointInvalid);
    });
});

describe("ReadProcessedDetails push-down to the store (aggregates)", () => {
    const context3 = new SessionContext({
        session: {
            continuationPointManager: new ContinuationPointManager(),
            getSessionId: () => coerceNodeId(1)
        }
    });
    let addressSpace3: AddressSpace;
    before(async () => {
        addressSpace3 = AddressSpace.create();
        addressSpace3.registerNamespace("MyPrivateNamespace");
        await generateAddressSpace(addressSpace3, [nodesets.standard]);
    });
    after(() => {
        addressSpace3.dispose();
    });

    const avgNodeId = coerceNodeId(`ns=0;i=${AggregateFunction.Average}`);

    it("delegates ReadProcessedDetails to the store when it supports the aggregate", async () => {
        // Given a store that computes Average natively, and a variable using it
        const calls: string[] = [];
        const canned = [makeDataValue(42, 0), makeDataValue(43, 60)];
        const store = {
            insert: async () => {},
            queryRaw: async () => ({ values: [], hasMore: false }),
            supportedAggregates: () => [avgNodeId],
            queryProcessed: async (_n: unknown, d: ReadProcessedDetails) => {
                calls.push(`avg:${d.processingInterval}`);
                return { values: canned, hasMore: false };
            }
        } as unknown as HistoryStore;
        const node = addressSpace3.getOwnNamespace().addVariable({ browseName: "VarAgg", dataType: "Double" });
        addressSpace3.installHistoricalDataNode(node, { store });
        // When a processed read asks for Average over one hour buckets
        const details = new ReadProcessedDetails({
            startTime: date_add(base, { seconds: -10 }),
            endTime: date_add(base, { seconds: 3600 }),
            processingInterval: 3600_000,
            aggregateType: [avgNodeId]
        });
        const result = await node.historyRead(context3, details, null, null, { continuationPoint: null });
        // Then the store computed it (not the in-memory fallback), values come back
        calls.should.eql(["avg:3600000"]);
        result.statusCode.should.eql(StatusCodes.Good);
        ((result.historyData as HistoryData).dataValues ?? []).map((d) => d.value.value).should.eql([42, 43]);
    });

    it("falls back when the store does not support the aggregate", async () => {
        // Given a store without push-down
        const store = {
            insert: async () => {},
            queryRaw: async () => ({ values: [], hasMore: false })
        } as unknown as HistoryStore;
        const node = addressSpace3.getOwnNamespace().addVariable({ browseName: "VarAggFallback", dataType: "Double" });
        addressSpace3.installHistoricalDataNode(node, { store });
        // When a processed read asks for Average
        const details = new ReadProcessedDetails({
            startTime: date_add(base, { seconds: -10 }),
            endTime: date_add(base, { seconds: 3600 }),
            processingInterval: 3600_000,
            aggregateType: [avgNodeId]
        });
        const result = await node.historyRead(context3, details, null, null, { continuationPoint: null });
        // Then no push-down happened and the in-memory hook answers (unsupported here)
        result.statusCode.should.eql(StatusCodes.BadHistoryOperationUnsupported);
    });
});

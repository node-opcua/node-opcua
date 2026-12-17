// Backfill demo: several variables with more than 3 months of history at a 1-minute
// interval, stored in SQLite through the HistoryStore port, then read back page by page
// with HistoryRead continuation points.
//
// Run with: npx tsx history_sqlite_backfill_3months.ts
//
// 3 variables x 95 days x 1440 values/day = 410,400 rows. The backfill goes straight to
// the SqliteHistoryStore in transactional batches (it is historical data, not live
// values, so it does not go through the BufferedHistoryStore window); the reads go
// through the full stack (client -> server -> address space -> buffer -> SQLite).

import fs from "node:fs";
import {
    BufferedHistoryStore,
    DataType,
    DataValue,
    type HistoryData,
    HistoryReadRequest,
    installHistoryStore,
    nodesets,
    OPCUAClient,
    OPCUAServer,
    ReadRawModifiedDetails,
    StatusCodes,
    TimestampsToReturn,
    type UAVariable
} from "node-opcua";
import { SqliteHistoryStore } from "node-opcua-history-sql";

const DAYS = 95; // more than 3 months
const VALUES_PER_DAY = 24 * 60; // one value per minute
const TOTAL_PER_VARIABLE = DAYS * VALUES_PER_DAY; // 136,800
const VARIABLE_NAMES = ["Temperature", "Pressure", "Flow"];
const BATCH_SIZE = 5000;
const PAGE_SIZE = 5000;

async function main(): Promise<void> {
    const dbFile = process.env.HISTORY_DB ?? "history-backfill-demo.db";
    fs.rmSync(dbFile, { force: true });

    const server = new OPCUAServer({ nodeset_filename: [nodesets.standard] });
    await server.initialize();
    const addressSpace = server.engine.addressSpace!;
    const namespace = addressSpace.getOwnNamespace();

    // Given a SQLite store behind a write-behind buffer, installed on the address space
    const sqlite = new SqliteHistoryStore({ filename: dbFile });
    const store = new BufferedHistoryStore({ store: sqlite, flushIntervalMs: 1000 });
    installHistoryStore(addressSpace, store);

    const myObject = namespace.addObject({ organizedBy: addressSpace.rootFolder.objects, browseName: "BackfillObject" });
    const variables: { nodeId: string; variable: UAVariable }[] = [];
    for (const name of VARIABLE_NAMES) {
        const nodeId = `ns=${namespace.index};s=BackfillObject.${name}`;
        const variable = namespace.addVariable({ componentOf: myObject, browseName: name, nodeId, dataType: "Double" });
        addressSpace.installHistoricalDataNode(variable);
        variables.push({ nodeId, variable });
    }

    // When we backfill each variable with 95 days of 1-minute values, straight into SQLite
    // in transactional batches
    const startTs = Date.now() - DAYS * 24 * 3600 * 1000;
    let t0 = Date.now();
    for (const { nodeId } of variables) {
        for (let start = 0; start < TOTAL_PER_VARIABLE; start += BATCH_SIZE) {
            const batch: DataValue[] = [];
            const end = Math.min(start + BATCH_SIZE, TOTAL_PER_VARIABLE);
            for (let i = start; i < end; i++) {
                const ts = new Date(startTs + i * 60_000);
                batch.push(
                    new DataValue({
                        value: { dataType: DataType.Double, value: 20 + Math.sin(i / 720) * 5 },
                        sourceTimestamp: ts,
                        statusCode: StatusCodes.Good
                    })
                );
            }
            await sqlite.insertBatch(nodeId as never, batch);
        }
    }
    const insertMs = Date.now() - t0;
    console.log(`backfilled ${variables.length} variables x ${TOTAL_PER_VARIABLE} values in ${insertMs} ms`);
    console.log(`db file size: ${(fs.statSync(dbFile).size / 1024 / 1024).toFixed(1)} MiB`);

    await server.start();

    // When a client reads the whole 95-day range page by page (5000 values per call)
    const client = OPCUAClient.create({ requestedSessionTimeout: 600000 });
    await client.connect(server.endpoints[0].endpointDescriptions()[0].endpointUrl!);
    const session = await client.createSession();

    for (const { nodeId } of variables) {
        t0 = Date.now();
        let count = 0;
        let continuationPoint: Buffer | null = null;
        let pages = 0;
        const endTime = new Date();
        const startTime = new Date(startTs);
        do {
            const response = await session.historyRead(
                new HistoryReadRequest({
                    historyReadDetails: new ReadRawModifiedDetails({
                        startTime,
                        endTime,
                        isReadModified: false,
                        numValuesPerNode: PAGE_SIZE
                    }),
                    nodesToRead: [{ nodeId, continuationPoint }],
                    releaseContinuationPoints: false,
                    timestampsToReturn: TimestampsToReturn.Both
                })
            );
            const result = response.results![0];
            if (pages === 0) {
                console.log(`${nodeId}: first page status=${result.statusCode.toString()}`);
            }
            const dataValues = (result.historyData as HistoryData | null)?.dataValues ?? [];
            count += dataValues.length;
            continuationPoint = (result.continuationPoint as Buffer | null) ?? null;
            pages++;
        } while (continuationPoint);
        const readMs = Date.now() - t0;
        console.log(
            `${nodeId}: read ${count} values in ${pages} pages in ${readMs} ms ` +
                `(expected ${TOTAL_PER_VARIABLE}: ${count === TOTAL_PER_VARIABLE ? "OK" : "MISMATCH"})`
        );
    }

    await session.close();
    await client.disconnect();
    await store.dispose();
    await server.shutdown();
    console.log("done");
    process.exit(0);
}

main().catch((err) => {
    console.error(err);
    process.exit(1);
});

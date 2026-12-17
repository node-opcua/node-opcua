// Server sample: historizing variables backed by a SQLite database instead of memory.
//
// The HistoryStore port (node-opcua-address-space-base) is plugged with a SQL adapter
// (node-opcua-history-sql); a BufferedHistoryStore in front keeps writes fast and flushes
// them to SQLite in batches. History is durable: it survives a server restart.
//
// Run with: npx tsx server_with_sqlite_history_store.ts
// Then read the history with any OPC UA client (HistoryRead on ns=2;s=MyObject.Temperature),
// or with the client part at the bottom of this file.

import {
    BufferedHistoryStore,
    type HistoryData,
    HistoryReadRequest,
    installHistoryStore,
    nodesets,
    OPCUAClient,
    OPCUAServer,
    ReadRawModifiedDetails,
    TimestampsToReturn
} from "node-opcua";
import { SqliteHistoryStore } from "node-opcua-history-sql";

async function main(): Promise<void> {
    const dbFile = process.env.HISTORY_DB ?? "history-demo.db";

    const server = new OPCUAServer({
        nodeset_filename: [nodesets.standard]
    });
    await server.initialize();

    const addressSpace = server.engine.addressSpace!;
    const namespace = addressSpace.getOwnNamespace();

    // Given a SQL-backed history store, buffered in front of it, installed on the address space
    const store = new BufferedHistoryStore({
        store: new SqliteHistoryStore({ filename: dbFile }),
        maxBufferedValues: 1000, // read window served from memory
        flushIntervalMs: 1000 // pending values flushed to SQLite every second
    });
    installHistoryStore(addressSpace, store);

    const myObject = namespace.addObject({
        organizedBy: addressSpace.rootFolder.objects,
        browseName: "MyObject"
    });
    const temperatureNodeId = `ns=${namespace.index};s=MyObject.Temperature`;
    const temperature = namespace.addVariable({
        componentOf: myObject,
        browseName: "Temperature",
        nodeId: temperatureNodeId,
        dataType: "Double"
    });
    // When the variable is made historizing, it reads/writes through the installed store
    addressSpace.installHistoricalDataNode(temperature);

    let counter = 0;
    const timer = setInterval(() => {
        counter += 1;
        temperature.setValueFromSource({ dataType: "Double", value: 20 + Math.sin(counter / 5) * 3 });
        if (counter % 10 === 0) {
            console.log(`value #${counter} written (buffered, flushed to ${dbFile} every second)`);
        }
    }, 200);
    timer.unref();

    await server.start();
    console.log(`Server started on ${server.endpoints[0].endpointDescriptions()[0].endpointUrl}`);
    console.log(`History of ${temperatureNodeId} is stored in SQLite file "${dbFile}"`);

    // let a few values accumulate before reading
    await new Promise((resolve) => setTimeout(resolve, 1500));

    // When a client issues a raw HistoryRead over the last minute
    const client = OPCUAClient.create({ requestedSessionTimeout: 60000 });
    const endpointUrl = server.endpoints[0].endpointDescriptions()[0].endpointUrl;
    if (!endpointUrl) {
        throw new Error("no endpoint url");
    }
    await client.connect(endpointUrl);
    const session = await client.createSession();
    const endTime = new Date();
    const startTime = new Date(endTime.getTime() - 60_000);
    const request = new HistoryReadRequest({
        historyReadDetails: new ReadRawModifiedDetails({
            startTime,
            endTime,
            isReadModified: false,
            numValuesPerNode: 0
        }),
        nodesToRead: [
            {
                nodeId: temperatureNodeId
            }
        ],
        releaseContinuationPoints: false,
        timestampsToReturn: TimestampsToReturn.Both
    });
    const response = await session.historyRead(request);
    // Then the values come back from the SQLite store
    const result = response.results?.[0];
    if (!result) {
        throw new Error("HistoryRead returned no result");
    }
    const dataValues = (result.historyData as HistoryData | null)?.dataValues ?? [];
    console.log(
        `HistoryRead status=${result.statusCode.toString()}, ${dataValues.length} values, e.g.`,
        dataValues.at(-1)?.toString()
    );

    await session.close();
    await client.disconnect();

    clearInterval(timer);
    await store.dispose(); // flushes pending values before the server stops
    await server.shutdown();
    console.log("done");
    process.exit(0);
}

main().catch((err) => {
    console.error(err);
    process.exit(1);
});

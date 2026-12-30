import {
    ContinuationPointManager,
    type INamespace,
    InMemoryHistoryStore,
    SessionContext,
    type UAVariable
} from "node-opcua-address-space";
import { get_mini_nodeset_filename } from "node-opcua-address-space/testHelpers.js";
import { describeWithLeakDetector as describe } from "node-opcua-leak-detector";
import { coerceNodeId, makeNodeId } from "node-opcua-nodeid";
import { type HistoryData, HistoryReadRequest, type HistoryReadResult, ReadRawModifiedDetails } from "node-opcua-service-history";
import { TimestampsToReturn } from "node-opcua-service-read";
import { StatusCodes } from "node-opcua-status-code";
import { DataType, Variant, VariantArrayType } from "node-opcua-variant";
import should from "should";
import sinon from "sinon";
import { ServerEngine } from "../source/index.js";

const mini_nodeset_filename = get_mini_nodeset_filename();
const context = new SessionContext({
    session: {
        continuationPointManager: new ContinuationPointManager(),
        getSessionId: () => coerceNodeId(1)
    }
});

async function pause(ms: number) {
    await new Promise((resolve) => setTimeout(resolve, ms));
}

describe("ServerEngine with the historyStore option", () => {
    const base = new Date("2024-06-01T00:00:00.000Z");
    let engine: ServerEngine;
    let store: InMemoryHistoryStore;
    let variable: UAVariable;

    before(async () => {
        // Given a ServerEngine initialized with an explicit history store
        store = new InMemoryHistoryStore();
        engine = new ServerEngine({
            applicationUri: "URI:NODEOPCUA-HISTORY-STORE-TEST",
            buildInfo: {
                manufacturerName: "<Manufacturer>",
                productName: "NODEOPCUA-SERVER",
                productUri: "URI:NODEOPCUA-SERVER",
                softwareVersion: "1.0"
            }
        });
        await new Promise<void>((resolve, reject) => {
            engine.initialize({ nodeset_filename: mini_nodeset_filename, historyStore: store }, (err) =>
                err ? reject(err) : resolve()
            );
        });
        const addressSpace = engine.addressSpace;
        if (!addressSpace) {
            throw new Error("addressSpace is null");
        }
        const namespace: INamespace = addressSpace.getOwnNamespace();
        variable = namespace.addVariable({
            organizedBy: addressSpace.findNode("ObjectsFolder") || makeNodeId(85),
            browseName: "HistorizedVar",
            nodeId: "s=HistorizedVar",
            dataType: "Double",
            minimumSamplingInterval: 100,
            value: {
                get: () =>
                    new Variant({
                        dataType: DataType.Double,
                        arrayType: VariantArrayType.Scalar,
                        value: 0
                    })
            }
        });
        addressSpace.installHistoricalDataNode(variable);
    });

    after(async () => {
        if (engine.addressSpace) {
            await engine.shutdown();
        }
    });

    it("routes writes of a historizing variable to the store", async () => {
        // Given 5 values written to the historizing variable with source timestamps
        for (let i = 0; i < 5; i++) {
            variable.setValueFromSource({ dataType: "Double", value: i }, StatusCodes.Good, new Date(base.getTime() + i * 1000));
        }
        // When the store is queried directly over the whole range
        const page = await store.queryRaw(variable.nodeId, {
            startTime: new Date(base.getTime() - 1000),
            endTime: new Date(base.getTime() + 10_000),
            limit: 0,
            order: "asc",
            isReadModified: false
        });
        // Then all 5 values went to the store, oldest first
        page.values.map((d) => d.value.value).should.eql([0, 1, 2, 3, 4]);
    });

    it("serves HistoryRead through the installed store", async () => {
        // Given the values written in the previous test
        // When a raw HistoryRead is issued on the variable
        const request = new HistoryReadRequest({
            historyReadDetails: new ReadRawModifiedDetails({
                startTime: new Date(base.getTime() - 1000),
                endTime: new Date(base.getTime() + 10_000),
                numValuesPerNode: 0,
                returnBounds: false,
                isReadModified: false
            }),
            timestampsToReturn: TimestampsToReturn.Source,
            nodesToRead: [{ nodeId: variable.nodeId, continuationPoint: undefined }]
        });
        const results = await engine.historyRead(context, request);
        // Then the result is Good and carries the stored values
        results[0].statusCode.should.eql(StatusCodes.Good);
        const dataValues = (results[0] as HistoryReadResult).historyData as HistoryData;
        should(dataValues.dataValues?.map((d) => d.value.value)).eql([0, 1, 2, 3, 4]);
    });

    it("exposes the store's oldest timestamp as the HA StartOfArchive", async () => {
        // Given values stored from `base` (see the write test); the engine feeds
        // HAConfiguration StartOfArchive from the store asynchronously, so poll
        let value: Date | null = null;
        for (let i = 0; i < 50; i++) {
            value = engine.haStartOfArchive;
            if (value && value.getTime() === base.getTime()) {
                break;
            }
            await pause(100);
        }
        // Then the engine reports the earliest timestamp in the store
        should.exist(value);
        should(value?.getTime()).eql(base.getTime());
    });

    it("disposes the store at shutdown", async () => {
        // Given a spy on the store's dispose
        const spy = sinon.spy(store, "dispose");
        // When the engine shuts down
        await engine.shutdown();
        // Then the store was disposed exactly once
        spy.calledOnce.should.eql(true);
        should(engine.addressSpace).eql(null);
    });
});

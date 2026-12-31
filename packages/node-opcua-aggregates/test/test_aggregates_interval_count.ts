import { AddressSpace, SessionContext, type UAVariable } from "node-opcua-address-space";
import { generateAddressSpace } from "node-opcua-address-space/nodeJS.js";
import { type DataValue, TimestampsToReturn } from "node-opcua-data-value";
import { describeWithLeakDetector as describe } from "node-opcua-leak-detector";
import { nodesets } from "node-opcua-nodesets";
import { ServerEngine } from "node-opcua-server";
import { type HistoryData, HistoryReadRequest, type HistoryReadResult, ReadProcessedDetails } from "node-opcua-service-history";
import { StatusCodes } from "node-opcua-status-code";
import { DataType } from "node-opcua-variant";
import should from "should";
import { AggregateFunction, addAggregateSupport, getAverageData } from "../dist/index.js";

const startDate = new Date(Date.UTC(2026, 0, 1));
const at = (ms: number) => new Date(startDate.getTime() + ms);

function addHistory(addressSpace: AddressSpace, browseName: string, count: number, stepMs: number): UAVariable {
    const variable = addressSpace.getOwnNamespace().addVariable({
        browseName,
        dataType: DataType.Double,
        nodeId: `s=${browseName}`,
        organizedBy: addressSpace.rootFolder.objects
    });
    addressSpace.installHistoricalDataNode(variable, { maxOnlineValues: count });
    for (let i = 0; i < count; i++) {
        variable.setValueFromSource({ dataType: DataType.Double, value: i }, StatusCodes.Good, at(i * stepMs));
    }
    return variable;
}

describe("Aggregates - number of intervals", () => {
    let addressSpace: AddressSpace;
    let variable: UAVariable;

    before(async () => {
        addressSpace = AddressSpace.create();
        await generateAddressSpace(addressSpace, [nodesets.standard]);
        addressSpace.registerNamespace("PRIVATE-NAMESPACE");
        addAggregateSupport(addressSpace);
        variable = addHistory(addressSpace, "Slow", 10, 100);
    });
    after(() => addressSpace.dispose());

    const average = (processingInterval: number, rangeMs: number) =>
        new Promise<DataValue[]>((resolve, reject) =>
            getAverageData(variable, processingInterval, startDate, at(rangeMs), (err, dataValues) =>
                err ? reject(err) : resolve(dataValues!)
            )
        );

    it("should give one value for each interval when the interval is a fraction of a millisecond", async () => {
        // a sum of 10000 steps of 0.1 is not 1000: each step rounds
        (await average(0.1, 1000)).length.should.eql(10000);
    });
    it("should start each interval at a multiple of the processing interval", async () => {
        const dataValues = await average(250, 1000);
        dataValues.map((d) => d.sourceTimestamp!.getTime() - startDate.getTime()).should.eql([0, 250, 500, 750]);
    });
    it("should use one interval when the interval is longer than the range", async () => {
        for (const processingInterval of [2000, 1e300, Number.POSITIVE_INFINITY]) {
            (await average(processingInterval, 1000)).length.should.eql(1);
        }
    });
    it("should accept 100000 intervals and refuse one more", async () => {
        (await average(1, 100_000)).length.should.eql(100_000);
        await average(1, 100_001).should.be.rejectedWith(/intervals/);
    });
});

describe("Aggregates - number of intervals of a HistoryRead", () => {
    let engine: ServerEngine;

    before((done) => {
        engine = new ServerEngine({ applicationUri: "application:uri" });
        engine.initialize({ nodeset_filename: [nodesets.standard] }, () => {
            const addressSpace = engine.addressSpace!;
            addressSpace.registerNamespace("PRIVATE-NAMESPACE");
            addAggregateSupport(addressSpace);
            addHistory(addressSpace, "Slow", 10, 100);
            done();
        });
    });
    after(async () => await engine.shutdown());

    async function historyRead(nodeCount: number, processingInterval: number, rangeMs: number): Promise<HistoryReadResult[]> {
        const nodeId = `ns=${engine.addressSpace!.getOwnNamespace().index};s=Slow`;
        return await engine.historyRead(
            SessionContext.defaultContext,
            new HistoryReadRequest({
                historyReadDetails: new ReadProcessedDetails({
                    aggregateConfiguration: { useServerCapabilitiesDefaults: true },
                    aggregateType: new Array(nodeCount).fill(`i=${AggregateFunction.Average}`),
                    endTime: at(rangeMs),
                    processingInterval,
                    startTime: startDate
                }),
                nodesToRead: new Array(nodeCount).fill({ nodeId }),
                timestampsToReturn: TimestampsToReturn.Both
            })
        );
    }
    const statusCodes = (results: HistoryReadResult[]) => results.map((r) => r.statusCode.name);

    it("should read the intervals of several nodes", async () => {
        const results = await historyRead(4, 1, 1000);
        statusCodes(results).should.eql(["Good", "Good", "Good", "Good"]);
        for (const result of results) {
            should((result.historyData as HistoryData).dataValues!.length).eql(1000);
        }
    });
    it("should count the intervals of all the nodes together", async () => {
        statusCodes(await historyRead(4, 1, 25_000)).should.eql(["Good", "Good", "Good", "Good"]);
        const tooMany = StatusCodes.BadTooManyOperations.name;
        statusCodes(await historyRead(4, 1, 25_001)).should.eql([tooMany, tooMany, tooMany, tooMany]);
    });
    it("should use one interval when the processing interval is 0", async () => {
        const results = await historyRead(1, 0, 10_000_000);
        should((results[0].historyData as HistoryData).dataValues!.length).eql(1);
    });
});

/**
 * A range with two parts ("0:1,0:1") on a variable whose value is a matrix with one, two or three dimensions:
 * a Read, a Write with the range, a sampled monitored item and an item with samplingInterval 0.
 */
import {
    AttributeIds,
    ClientMonitoredItem,
    type ClientSession,
    type ClientSubscription,
    OPCUAClient,
    TimestampsToReturn
} from "node-opcua-client";
import type { DataValue } from "node-opcua-data-value";
import { describeWithLeakDetector as describe } from "node-opcua-leak-detector";
import { NumericRange } from "node-opcua-numeric-range";
import { StatusCodes } from "node-opcua-status-code";
import { DataType, VariantArrayType } from "node-opcua-variant";
import should from "should";
import { OPCUAServer } from "../dist/index.js";

const port = 5910;
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function until(predicate: () => boolean, what: string, timeout = 5000): Promise<void> {
    const end = Date.now() + timeout;
    while (!predicate()) {
        if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
        await pause(10);
    }
}

describe("a range with two parts on a matrix with one, two or three dimensions", function (this: Mocha.Suite) {
    this.timeout(60000);
    let server: OPCUAServer;
    let client: OPCUAClient;
    let session: ClientSession;
    let subscription: ClientSubscription;
    let nodeId: string;
    const indexRange = new NumericRange("0:1,0:1");

    const matrix = (dimensions: number[], value: string[]) => ({
        dataType: DataType.String,
        arrayType: VariantArrayType.Matrix,
        dimensions,
        value
    });
    const twoDimensions = () => matrix([2, 3], ["a", "b", "c", "d", "e", "f"]);
    const otherShapes: [string, () => ReturnType<typeof matrix>][] = [
        ["one dimension", () => matrix([1], ["a"])],
        ["three dimensions", () => matrix([2, 2, 2], ["a", "b", "c", "d", "e", "f", "g", "h"])]
    ];

    before(async () => {
        server = new OPCUAServer({ port, serverCapabilities: { minSupportedSampleRate: 0 } });
        await server.initialize();
        const addressSpace = server.engine.addressSpace;
        if (!addressSpace) throw new Error("no address space");
        const ns = addressSpace.getOwnNamespace();
        nodeId = `ns=${ns.index};s=Texts`;
        ns.addVariable({
            organizedBy: addressSpace.rootFolder.objects,
            nodeId,
            browseName: "Texts",
            dataType: "String",
            // OneOrMoreDimensions: the tests write matrices with one, two and three dimensions
            valueRank: 0,
            minimumSamplingInterval: 0,
            value: twoDimensions()
        });
        await server.start();
        client = OPCUAClient.create({ endpointMustExist: false });
        await client.connect(server.getEndpointUrl());
        session = await client.createSession();
        subscription = await session.createSubscription2({
            requestedPublishingInterval: 50,
            requestedLifetimeCount: 1000,
            requestedMaxKeepAliveCount: 20,
            publishingEnabled: true
        });
    });

    after(async () => {
        await subscription.terminate();
        await session.close();
        await client.disconnect();
        await server.shutdown();
    });

    const write = (value: ReturnType<typeof matrix>, range?: NumericRange) =>
        session.write({ nodeId, attributeId: AttributeIds.Value, indexRange: range, value: { value } });
    const read = (range?: NumericRange) => session.read({ nodeId, attributeId: AttributeIds.Value, indexRange: range });

    async function collect(samplingInterval: number) {
        const values: DataValue[] = [];
        const item = ClientMonitoredItem.create(
            subscription,
            { nodeId, attributeId: AttributeIds.Value, indexRange },
            { samplingInterval, discardOldest: true, queueSize: 100 },
            TimestampsToReturn.Both
        );
        item.on("changed", (dataValue: DataValue) => values.push(dataValue));
        await new Promise<void>((resolve, reject) => {
            item.once("initialized", () => resolve());
            item.once("err", (message: string) => reject(new Error(message)));
        });
        return { item, values };
    }

    it("control: two dimensions", async () => {
        (await write(twoDimensions())).should.eql(StatusCodes.Good);
        const part = await read(indexRange);
        part.statusCode.should.eql(StatusCodes.Good);
        should(part.value.dimensions).eql([2, 2]);
        should(part.value.value).eql(["a", "b", "d", "e"]);
        (await write(matrix([2, 2], ["w", "x", "y", "z"]), indexRange)).should.eql(StatusCodes.Good);
        should((await read()).value.value).eql(["w", "x", "c", "y", "z", "f"]);
    });

    for (const [name, shape] of otherShapes) {
        it(`${name}: a Read and a Write with the range give BadIndexRangeNoData`, async () => {
            (await write(shape())).should.eql(StatusCodes.Good);
            (await read(indexRange)).statusCode.should.eql(StatusCodes.BadIndexRangeNoData);
            (await write(matrix([2, 2], ["w", "x", "y", "z"]), indexRange)).should.eql(StatusCodes.BadIndexRangeNoData);
            should((await read()).value.value).eql(shape().value);
        });

        for (const samplingInterval of [100, 0]) {
            it(`${name}: an item with samplingInterval ${samplingInterval} reports BadIndexRangeNoData, then the next value`, async () => {
                (await write(twoDimensions())).should.eql(StatusCodes.Good);
                const { item, values } = await collect(samplingInterval);
                try {
                    await until(() => values.length >= 1, "the first value");
                    values[0].statusCode.should.eql(StatusCodes.Good);

                    (await write(shape())).should.eql(StatusCodes.Good);
                    await until(() => values.length >= 2, "the value with the other shape");
                    values[1].statusCode.should.eql(StatusCodes.BadIndexRangeNoData);

                    // the item and the server continue
                    (await write(matrix([2, 3], ["u", "v", "c", "w", "x", "f"]))).should.eql(StatusCodes.Good);
                    await until(() => values.length >= 3, "the next value");
                    values[2].statusCode.should.eql(StatusCodes.Good);
                    should(values[2].value.value).eql(["u", "v", "w", "x"]);
                } finally {
                    await item.terminate();
                }
            });
        }
    }
});

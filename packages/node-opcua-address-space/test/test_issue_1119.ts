import "should";
import { AttributeIds } from "node-opcua-basic-types";
import { DataValue } from "node-opcua-data-value";
import { resolveNodeId } from "node-opcua-nodeid";
import { nodesets } from "node-opcua-nodesets";
import { type StatusCode, StatusCodes } from "node-opcua-status-code";
import { type HistoryData, type HistoryReadResult, ReadRawModifiedDetails } from "node-opcua-types";
import { DataType, Variant } from "node-opcua-variant";
import {
    AddressSpace,
    type BindVariableOptions,
    type ISessionBase,
    PseudoSession,
    SessionContext,
    type UAVariable
} from "../dist/api/index.js";
import { generateAddressSpace } from "../distNodeJS/index.js";

describe("historization and status code Bad #1119", function () {
    this.timeout(Math.max(300000, this.timeout()));

    let addressSpace: AddressSpace;
    before(async () => {
        addressSpace = AddressSpace.create();
        addressSpace.registerNamespace("OwnNamespace");
        await generateAddressSpace(addressSpace, [nodesets.standard]);
    });
    after(() => {
        addressSpace.dispose();
    });

    let counter = 0;

    const adapt = (historyReadResult: HistoryReadResult) => {
        return (historyReadResult.historyData as HistoryData).dataValues?.map((dataValue) => ({
            value: dataValue.value.value,
            statusCode: dataValue.statusCode,
            toString() {
                return `${this.value} ${(this.statusCode as StatusCode).name.toString()}`;
            }
        }));
    };
    async function test(valueBinding: BindVariableOptions, instrumentRange?: { low: number; high: number }) {
        const namespace = addressSpace.getOwnNamespace();

        const myHistoricalSetPointVar = instrumentRange
            ? namespace.addAnalogDataItem({
                  browseName: `MyHistoricalSetPintVar${counter++}`,
                  organizedBy: resolveNodeId("ObjectsFolder"),
                  dataType: DataType.Double,
                  accessLevel: "CurrentRead | CurrentWrite | StatusWrite | TimestampWrite",
                  userAccessLevel: "CurrentRead | CurrentWrite | StatusWrite | TimestampWrite",
                  minimumSamplingInterval: 100,
                  instrumentRange,
                  engineeringUnitsRange: instrumentRange,
                  value: valueBinding,
                  acceptValueOutOfRange: true
              })
            : namespace.addVariable({
                  browseName: `MyHistoricalSetPintVar${counter++}`,
                  organizedBy: resolveNodeId("ObjectsFolder"),
                  dataType: DataType.Double,
                  accessLevel: "CurrentRead | CurrentWrite | StatusWrite | TimestampWrite",
                  userAccessLevel: "CurrentRead | CurrentWrite | StatusWrite | TimestampWrite",
                  minimumSamplingInterval: 100,
                  value: valueBinding
              });

        addressSpace?.installHistoricalDataNode(myHistoricalSetPointVar, {
            maxOnlineValues: 500
        });

        const nodeId = myHistoricalSetPointVar.nodeId;
        const session = new PseudoSession(addressSpace);

        const pause = async (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

        const write = async (value: number, statusCode: StatusCode) => {
            await pause(100);
            try {
                const retStatusCode = await session.write({
                    nodeId,
                    attributeId: AttributeIds.Value,
                    value: {
                        value: { dataType: DataType.Double, value },
                        statusCode
                    }
                });
                console.log(retStatusCode.toString(), value, statusCode.description.toString());
                return retStatusCode;
            } catch (err) {
                console.log("write failed ", (err as Error).message);
                return StatusCodes.BadInternalError;
            }
        };

        await write(1, StatusCodes.Good);
        await write(100, StatusCodes.Good);
        await write(1000, StatusCodes.Good);
        await write(10, StatusCodes.GoodClamped);

        // ensure all async actions are completed
        // is server side
        await pause(1000);

        const defaultContext = new SessionContext({
            session: session as unknown as ISessionBase
        });
        const r = await myHistoricalSetPointVar.historyRead(
            defaultContext,
            new ReadRawModifiedDetails({
                isReadModified: false,
                startTime: new Date(1970, 1, 1),
                endTime: new Date(),
                // this test is about the written StatusCode/value pairs, not bounds; with
                // returnBounds true, no sample would ever sit exactly on `new Date()` and a
                // Bad_BoundNotFound entry would be appended to every expected array below
                returnBounds: false
            }),
            null,
            null,
            {
                continuationPoint: null
            }
        );
        console.log(adapt(r)!.toString());
        return adapt(r)!.map((x) => x.toString());
    }
    it("should create a historical node with a status code  - form 1", async () => {
        let setPoint = 50;
        const result = await test({
            get: (): Variant =>
                new Variant({
                    value: setPoint,
                    dataType: DataType.Double
                }),
            set: function (this: UAVariable, value: Variant) {
                // Check in the backend, if value is in range
                if (value.value <= 100 && value.value > 0) {
                    setPoint = value.value;
                    return StatusCodes.Good;
                } else {
                    // SetPoint not valid!
                    return StatusCodes.BadOutOfRange;
                }
            }
        });
        // the setter refused the write of 1000: it did not happen, so it is not historized
        // (as when the setter throws, form 2); to historize a Bad sample, the setter answers Good
        // and stamps the Bad status on the value (form 3)
        result.should.eql(["50 Good", "1 Good", "100 Good", "10 GoodClamped"]);
    });

    it("should create a historical node with a status code - form 2", async () => {
        let setPoint = 50;
        const result = await test({
            get: (): Variant =>
                new Variant({
                    value: setPoint,
                    dataType: DataType.Double
                }),
            set: function (this: UAVariable, value: Variant) {
                // Check in the backend, if value is in range
                if (value.value <= 100 && value.value > 0) {
                    setPoint = value.value;
                    return StatusCodes.Good;
                } else {
                    // SetPoint not valid!
                    throw new Error("Bad out of Range");
                }
            }
        });
        result.should.eql([
            "50 Good",
            "1 Good",
            "100 Good",
            // "1000 BadOutOfRange",
            "10 GoodClamped"
        ]);
    });

    it("should create a historical node with a status code - form 3", async () => {
        let _value: DataValue = new DataValue({ value: { dataType: DataType.Double, value: 50 } });
        const result = await test({
            timestamped_get: (): DataValue => _value,
            timestamped_set: async function (this: UAVariable, value: DataValue) {
                // Check in the backend, if value is in range
                if (value.value.value > 100 || value.value.value <= 0) {
                    value.statusCode = StatusCodes.BadOutOfRange;
                }
                _value = value;
                return StatusCodes.Good;
            }
        });
        result.should.eql([
            //  "50 Good",
            "1 Good",
            "100 Good",
            "1000 BadOutOfRange",
            "10 GoodClamped"
        ]);
    });

    it("should create a historical node with a status code - form 4", async () => {
        const setPoint = 50;
        const result = await test({ dataType: DataType.Double, value: setPoint });
        result.should.eql(["50 Good", "1 Good", "100 Good", "1000 Good", "10 GoodClamped"]);
    });

    it("should create a historical node with a status code - form 5", async () => {
        const setPoint = 50;
        const result = await test({ dataType: DataType.Double, value: setPoint }, { low: 0, high: 100 });
        result.should.eql(["50 Good", "1 Good", "100 Good", "1000 BadOutOfRange", "10 GoodClamped"]);
    });
});

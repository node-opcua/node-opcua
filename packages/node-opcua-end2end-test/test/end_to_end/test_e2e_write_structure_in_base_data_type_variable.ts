import {
    AttributeIds,
    DataType,
    DataTypeExtractStrategy,
    type NodeId,
    nodesets,
    OPCUAClient,
    OPCUAServer,
    type StatusCode,
    StatusCodes
} from "node-opcua";
import { describeWithLeakDetector as describe } from "node-opcua-leak-detector";
import should from "should";

const port = 5002;

interface ScanData {
    switchField: number;
    string?: string;
}
interface RfidScanResult {
    codeType: string;
    scanData: ScanData;
    sighting: { antenna: number }[];
}

/**
 * LastScanData of OPC UA for AutoID is a Variable of type BaseDataType that holds a RfidScanResult: a structure
 * that derives from an abstract one, with a union in it.
 */
describe("testing Client writing a structure in a BaseDataType variable", function (this: Mocha.Suite) {
    this.timeout(Math.max(200_000, this.timeout()));

    let server: OPCUAServer;
    let rfidScanResult: NodeId;
    const nodeId = "ns=1;s=LastScanData";

    before(async () => {
        server = new OPCUAServer({ port, nodeset_filename: [nodesets.standard, nodesets.di, nodesets.autoId] });
        await server.initialize();
        const addressSpace = server.engine.addressSpace!;
        const nsAutoId = addressSpace.getNamespaceIndex("http://opcfoundation.org/UA/AutoID/");
        rfidScanResult = addressSpace.findDataType("RfidScanResult", nsAutoId)!.nodeId;
        addressSpace.getOwnNamespace().addVariable({
            nodeId: "s=LastScanData",
            browseName: "LastScanData",
            dataType: "BaseDataType",
            organizedBy: addressSpace.rootFolder.objects,
            value: { dataType: DataType.String, value: "nothing yet" }
        });
        await server.start();
    });
    after(async () => {
        await server.shutdown();
    });

    async function writeAndRead(
        strategy: DataTypeExtractStrategy,
        scanData: Record<string, unknown>
    ): Promise<{ statusCode: StatusCode; value: RfidScanResult }> {
        const client = OPCUAClient.create({ endpointMustExist: false, dataTypeExtractStrategy: strategy });
        return await client.withSessionAsync(server.getEndpointUrl(), async (session) => {
            const value = await session.constructExtensionObject(rfidScanResult, {
                codeType: "RAW:STRING",
                scanData,
                timestamp: new Date(),
                sighting: [{ antenna: 3, strength: -50, timestamp: new Date(), currentPowerLevel: 10 }]
            });
            const statusCode = await session.write({
                nodeId,
                attributeId: AttributeIds.Value,
                value: { value: { dataType: DataType.ExtensionObject, value } }
            });
            const dataValue = await session.read({ nodeId, attributeId: AttributeIds.Value });
            return { statusCode, value: dataValue.value.value as RfidScanResult };
        });
    }

    for (const [name, strategy] of [
        ["Auto", DataTypeExtractStrategy.Auto],
        ["Lazy", DataTypeExtractStrategy.Lazy]
    ] as const) {
        it(`WSB-1 the structure is written and read again (${name})`, async () => {
            const { statusCode, value } = await writeAndRead(strategy, { string: "Hello" });
            statusCode.should.eql(StatusCodes.Good);
            value.codeType.should.eql("RAW:STRING");
            value.scanData.switchField.should.eql(2);
            should(value.scanData.string).eql("Hello");
            value.sighting[0].antenna.should.eql(3);
        });
        it(`WSB-2 the union of the structure may have no selected member (${name})`, async () => {
            const { statusCode, value } = await writeAndRead(strategy, { switchField: 0 });
            statusCode.should.eql(StatusCodes.Good);
            value.scanData.switchField.should.eql(0);
            value.sighting[0].antenna.should.eql(3);
        });
    }
});

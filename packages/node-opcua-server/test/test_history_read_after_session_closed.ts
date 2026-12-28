/**
 * issue #1241: a historian that answers after the Session of the request is closed must not
 * throw. The historian calls back from its own timer or database driver, where nothing catches
 * the error, so the throw stopped the whole server.
 */
import type { UAVariable } from "node-opcua-address-space";
import { type ClientSession, OPCUAClient } from "node-opcua-client";
import type { DataValue } from "node-opcua-data-value";
import { describeWithLeakDetector as describe } from "node-opcua-leak-detector";
import { HistoryReadRequest, ReadRawModifiedDetails } from "node-opcua-service-history";
import { TimestampsToReturn } from "node-opcua-service-read";
import { StatusCodes } from "node-opcua-status-code";
import should from "should";
import { OPCUAServer } from "../dist/index.js";

const port = 26893;

type HistorianCallback = (err: Error | null, dataValues?: DataValue[]) => void;

describe("HistoryRead: the historian answers after the Session is closed (issue #1241)", function (this: Mocha.Suite) {
    this.timeout(60_000);

    let server: OPCUAServer;
    let variable: UAVariable;
    // called with the callback of each read, so that a test chooses when the historian answers
    let onExtract: (callback: HistorianCallback) => void;

    before(async () => {
        server = new OPCUAServer({ port });
        await server.initialize();

        const addressSpace = server.engine.addressSpace;
        if (!addressSpace) throw new Error("addressSpace is null");

        variable = addressSpace.getOwnNamespace().addVariable({
            organizedBy: addressSpace.rootFolder.objects,
            browseName: "SlowHistory",
            dataType: "Double"
        });
        addressSpace.installHistoricalDataNode(variable, {
            historian: {
                push: async () => undefined,
                extractDataValues: (_details, _maxNumberToExtract, _isReversed, _reverseDataValue, callback) => onExtract(callback)
            }
        });
        await server.start();
    });

    after(async () => {
        await server.shutdown();
    });

    function historyRead(session: ClientSession) {
        return session.historyRead(
            new HistoryReadRequest({
                nodesToRead: [{ nodeId: variable.nodeId }],
                timestampsToReturn: TimestampsToReturn.Both,
                historyReadDetails: new ReadRawModifiedDetails({
                    isReadModified: false,
                    numValuesPerNode: 0,
                    // with bounds, a promise catches the error: only a read without bounds shows the defect
                    returnBounds: false,
                    startTime: new Date(Date.now() - 60_000),
                    endTime: new Date()
                })
            })
        );
    }

    it("does not throw into the historian, and the server continues to answer", async () => {
        const client = OPCUAClient.create({ endpointMustExist: false });
        await client.connect(server.getEndpointUrl());
        try {
            const session = await client.createSession();
            const extracting = new Promise<HistorianCallback>((resolve) => {
                onExtract = resolve;
            });
            // the outcome of this read is not the subject of the test: only settle the promise
            const pendingRead = historyRead(session).catch(() => undefined);
            const answer = await extracting;

            await session.close();
            should(server.engine.currentSessionCount).eql(0);

            should.doesNotThrow(() => answer(null, []));
            await pendingRead;

            onExtract = (callback) => callback(null, []);
            const session2 = await client.createSession();
            try {
                const response = await historyRead(session2);
                should(response.results?.[0].statusCode).eql(StatusCodes.Good);
            } finally {
                await session2.close();
            }
        } finally {
            await client.disconnect();
        }
    });
});

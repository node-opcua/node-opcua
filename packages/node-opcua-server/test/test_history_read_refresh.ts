/**
 * HistoryRead asks the asynchronous getters for a fresh value before it reads the history. A getter
 * can report an error, for example when its device is offline: the history is read all the same, as
 * the Read service does for the value.
 */
import { type ISessionContext, type UAVariable, WellKnownRoles } from "node-opcua-address-space";
import { type ClientSession, OPCUAClient } from "node-opcua-client";
import { allPermissions, makePermissionFlag } from "node-opcua-data-model";
import { DataValue } from "node-opcua-data-value";
import { describeWithLeakDetector as describe } from "node-opcua-leak-detector";
import { type HistoryData, HistoryReadRequest, ReadRawModifiedDetails } from "node-opcua-service-history";
import { TimestampsToReturn } from "node-opcua-service-read";
import { StatusCodes } from "node-opcua-status-code";
import { DataType, Variant } from "node-opcua-variant";
import should from "should";
import { OPCUAServer } from "../dist/index.js";

const port = 26917;

type RefreshCallback = (err: Error | null, dataValue?: DataValue) => void;

describe("HistoryRead of Variables with an asynchronous getter that reports an error", function (this: Mocha.Suite) {
    this.timeout(60_000);

    let server: OPCUAServer;
    let client: OPCUAClient;
    let session: ClientSession;
    let online = true;

    const makeDataValue = (value: number) =>
        new DataValue({
            value: new Variant({ dataType: DataType.Double, value }),
            statusCode: StatusCodes.Good,
            sourceTimestamp: new Date()
        });
    const readDevice = async (): Promise<DataValue> => {
        await new Promise((resolve) => setTimeout(resolve, 10));
        if (!online) throw new Error("device offline");
        return makeDataValue(1);
    };
    const refreshFunc = (callback: RefreshCallback) => {
        readDevice().then(
            (dataValue) => callback(null, dataValue),
            (err) => callback(err)
        );
    };

    /** a Variable with a history of one value, 42 */
    function addVariable(browseName: string, value: unknown, more: Record<string, unknown> = {}): UAVariable {
        const addressSpace = server.engine.addressSpace;
        if (!addressSpace) throw new Error("addressSpace is null");
        const variable = addressSpace.getOwnNamespace().addVariable({
            organizedBy: addressSpace.rootFolder.objects,
            browseName,
            nodeId: `s=${browseName}`,
            dataType: "Double",
            minimumSamplingInterval: 1000,
            value,
            ...more
        } as never) as UAVariable;
        addressSpace.installHistoricalDataNode(variable, {
            historian: {
                push: async () => undefined,
                extractDataValues: (_details, _maxNumberToExtract, _isReversed, _reverseDataValue, callback) =>
                    callback(null, [makeDataValue(42)])
            }
        });
        return variable;
    }

    before(async () => {
        server = new OPCUAServer({ port });
        await server.initialize();

        addVariable("Healthy", {
            refreshFunc: (callback: RefreshCallback) => setTimeout(() => callback(null, makeDataValue(1)), 10)
        });
        addVariable("RefreshFunc", { refreshFunc });
        addVariable("PromiseGetter", { timestamped_get: () => readDevice() });
        addVariable("ContextGetter", { timestamped_get_ctx: () => readDevice() });
        addVariable("OneUserOnly", {
            timestamped_get_ctx: async ({ context }: { context?: ISessionContext }) => {
                if (context?.session) throw new Error("this value is not for this user");
                return makeDataValue(1);
            }
        });
        addVariable("ErrorAtOnce", {
            refreshFunc: (callback: RefreshCallback) => callback(online ? null : new Error("device offline"), makeDataValue(1))
        });
        addVariable(
            "AdminOnly",
            { refreshFunc },
            {
                rolePermissions: [
                    { roleId: WellKnownRoles.SecurityAdmin, permissions: allPermissions },
                    { roleId: WellKnownRoles.Anonymous, permissions: makePermissionFlag("Browse") }
                ]
            }
        );
        await server.start();
        // a Promise getter is called once when it is bound: let this first call end
        await new Promise((resolve) => setTimeout(resolve, 50));
        online = false;

        client = OPCUAClient.create({ endpointMustExist: false });
        await client.connect(server.getEndpointUrl());
        session = await client.createSession();
    });

    after(async () => {
        await session?.close();
        await client?.disconnect();
        await server.shutdown();
    });

    async function historyRead(...names: string[]) {
        const response = await session.historyRead(
            new HistoryReadRequest({
                nodesToRead: names.map((name) => ({ nodeId: `ns=1;s=${name}` })),
                timestampsToReturn: TimestampsToReturn.Both,
                historyReadDetails: new ReadRawModifiedDetails({
                    isReadModified: false,
                    numValuesPerNode: 0,
                    returnBounds: false,
                    startTime: new Date(Date.now() - 60_000),
                    endTime: new Date(Date.now() + 60_000)
                })
            })
        );
        return (response.results ?? []).map((result) => ({
            statusCode: result.statusCode,
            values: ((result.historyData as HistoryData | null)?.dataValues ?? []).map((dataValue) => dataValue.value.value)
        }));
    }

    const history = { statusCode: StatusCodes.Good, values: [42] };

    for (const name of ["RefreshFunc", "PromiseGetter", "ContextGetter", "OneUserOnly", "ErrorAtOnce"]) {
        it(`gives the history when the getter reports an error (${name})`, async () => {
            should(await historyRead(name)).eql([history]);
            // the value itself is Bad, as before
            const dataValue = await session.read({ nodeId: `ns=1;s=${name}` });
            should(dataValue.statusCode).eql(StatusCodes.BadNoDataAvailable);
        });
    }

    it("gives one result for each node when only one getter reports an error", async () => {
        should(await historyRead("Healthy", "RefreshFunc", "Healthy")).eql([history, history, history]);
    });

    it("gives BadUserAccessDenied for a node that the user cannot read", async () => {
        const [result] = await historyRead("AdminOnly");
        should(result.statusCode).eql(StatusCodes.BadUserAccessDenied);
    });
});

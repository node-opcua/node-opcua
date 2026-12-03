import { Worker } from "node:worker_threads";
import { OPCUAClient } from "node-opcua-client";
import { StatusCodes } from "node-opcua-status-code";
import { DataType } from "node-opcua-variant";
import should from "should";
import { FrontThreadEngine } from "../dist/index.js";

const port = 5867;

type ThreadMessage = { kind?: string; requests?: { kind: string }[] };

describe("FrontThreadEngine: a subscription a session worker created is known to the engine when the client hears of it", function () {
    this.timeout(120000);
    let engine: FrontThreadEngine;
    let client: OPCUAClient;
    // the session workers' reports of their subscriptions reach the engine late, as from a thread the
    // system paused: a report the worker does not wait for is held until the test lets it through, one
    // it waits for is answered 300 ms late
    const emit = Worker.prototype.emit;
    const held: (() => void)[] = [];
    const release = () => {
        for (const deliver of held.splice(0)) deliver();
    };

    before(async () => {
        Worker.prototype.emit = function (this: Worker, event: string | symbol, ...args: unknown[]): boolean {
            const message = args[0] as ThreadMessage | undefined;
            if (event === "message" && message?.kind === "subscriptionChanges") {
                held.push(() => emit.call(this, event, ...args));
                return true;
            }
            if (event === "message" && message?.requests?.some((request) => request.kind === "subscriptionChanges")) {
                setTimeout(() => emit.call(this, event, ...args), 300);
                return true;
            }
            return emit.call(this, event, ...args);
        };
        engine = await FrontThreadEngine.create({ applicationUri: "urn:test:subscription-reports" });
        engine.registerNamespace("urn:test:subscription-reports:plant");
        // ConditionRefresh, which the engine runs
        engine.serverEngine.addressSpace?.installAlarmsAndConditionsService();
        await engine.start({
            fronts: 1,
            ownPorts: true,
            serverModule: new URL("./fixtures/front_threads_server_options.mjs", import.meta.url),
            serverModuleData: { port }
        });
        client = OPCUAClient.create({ endpointMustExist: false, connectionStrategy: { maxRetry: 0 } });
        await client.connect(`opc.tcp://localhost:${port}`);
    });
    after(async () => {
        Worker.prototype.emit = emit;
        release();
        await client?.disconnect();
        await engine?.shutdown();
    });

    it("runs SetSubscriptionDurable and ConditionRefresh, which the engine checks, on a subscription just created", async () => {
        const session = await client.createSession();
        const subscription = await session.createSubscription2({
            requestedPublishingInterval: 100,
            requestedLifetimeCount: 600,
            requestedMaxKeepAliveCount: 10,
            publishingEnabled: true
        });
        const subscriptionId = { dataType: DataType.UInt32, value: subscription.subscriptionId };
        const [durable, refresh] = await session.call([
            // Server.SetSubscriptionDurable (i=12749)
            {
                objectId: "ns=0;i=2253",
                methodId: "ns=0;i=12749",
                inputArguments: [subscriptionId, { dataType: DataType.UInt32, value: 5 }]
            },
            // ConditionType.ConditionRefresh (i=3875)
            { objectId: "ns=0;i=2782", methodId: "ns=0;i=3875", inputArguments: [subscriptionId] }
        ]);
        release();
        should(durable.statusCode).eql(StatusCodes.Good, "SetSubscriptionDurable");
        should(refresh.statusCode).eql(StatusCodes.Good, "ConditionRefresh");
        await subscription.terminate();
        await session.close();
    });
});

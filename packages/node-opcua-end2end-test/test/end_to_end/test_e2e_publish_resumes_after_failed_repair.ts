// A session repair that fails after the new session is active, then succeeds, must resume the publishing:
// if not, "session_restored" is emitted, the items have a Good status, and no notification arrives.
// The next attempt starts again at the hook beforeSubscriptionRecreate, and leaves one subscription on the server.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
    AttributeIds,
    type ClientMonitoredItem,
    type ClientSession,
    type ClientSubscription,
    DataType,
    type DataValue,
    type Message,
    OPCUACertificateManager,
    OPCUAClient,
    type OPCUAServer,
    type Request,
    type ServerSecureChannelLayer,
    ServiceFault,
    StatusCodes,
    setNextSubscriptionId,
    TimestampsToReturn,
    type UAVariable
} from "node-opcua";
import { describeWithLeakDetector as describe } from "node-opcua-leak-detector";
import should from "should";
import { build_server_with_temperature_device } from "../../test_helpers/build_server_with_temperature_device.js";

const port = 5923;

type Hook = (session: ClientSession) => Promise<Error | undefined>;
type WithHook = { beforeSubscriptionRecreate?: Hook };
type WithOrphans = { _orphanPublishEngine?: { subscriptions: { terminate(): void }[] } };
type WithEngine = { getPublishEngine(): { isSuspended: boolean } };

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function waitFor(what: string, test: () => boolean, timeout = 15_000) {
    const end = Date.now() + timeout;
    while (!test()) {
        if (Date.now() > end) throw new Error(`this did not occur in ${timeout} ms: ${what}`);
        await pause(20);
    }
}

describe("PRFR - publishing resumes after a session repair that fails first", function (this: Mocha.Suite) {
    this.timeout(60_000);

    let server: OPCUAServer;
    let variable: UAVariable;
    let pkiFolder: string;
    let clientCertificateManager: OPCUACertificateManager;

    let client: OPCUAClient;
    let session: ClientSession;
    let subscription: ClientSubscription;
    let item: ClientMonitoredItem;
    let value = 0;
    let received: number[] = [];
    let restored = 0;
    let failedRepairs = 0;
    let hookCalls = 0;
    /** the requests that the client sends after the cut, and the end of each repair */
    let trace: string[] = [];
    let suspendedWhenRestored: boolean | null = null;
    /** the subscriptions that a previous attempt, with a hook that succeeded, created already */
    let createdBeforeLastHook = 0;

    before(async () => {
        pkiFolder = fs.mkdtempSync(path.join(os.tmpdir(), "node-opcua-prfr-"));
        clientCertificateManager = new OPCUACertificateManager({
            rootFolder: path.join(pkiFolder, "client"),
            automaticallyAcceptUnknownCertificate: true
        });
        await clientCertificateManager.initialize();
        const serverCertificateManager = new OPCUACertificateManager({
            rootFolder: path.join(pkiFolder, "server"),
            automaticallyAcceptUnknownCertificate: true
        });
        await serverCertificateManager.initialize();
        server = await build_server_with_temperature_device({
            port,
            allowAnonymous: true,
            allowAnonymousSubscriptionTransferOnUnsecuredChannel: true,
            serverCertificateManager
        });
        const addressSpace = server.engine.addressSpace!;
        variable = addressSpace.getOwnNamespace().addVariable({
            organizedBy: addressSpace.rootFolder.objects,
            browseName: "PRFR",
            dataType: "Double",
            value: { dataType: DataType.Double, value }
        });
    });

    after(async () => {
        await server.shutdown();
        await clientCertificateManager.dispose();
        fs.rmSync(pkiFolder, { recursive: true, force: true });
    });

    const connect = async ({ withSubscription = true } = {}) => {
        received = [];
        trace = [];
        restored = failedRepairs = hookCalls = 0;
        suspendedWhenRestored = null;
        client = OPCUAClient.create({
            endpointMustExist: false,
            requestedSessionTimeout: 60_000,
            connectionStrategy: { maxRetry: -1, initialDelay: 100, maxDelay: 200 },
            clientCertificateManager
        });
        await client.connect(`opc.tcp://localhost:${port}`);
        session = await client.createSession();
        session.on("session_restored", () => {
            restored++;
            suspendedWhenRestored = isSuspended();
        });
        session.on("session_repaired", () => trace.push("repaired"));
        session.on("session_repaired_failed", () => {
            failedRepairs++;
            trace.push("failed");
        });
        if (!withSubscription) return;
        subscription = await session.createSubscription2({
            requestedPublishingInterval: 100,
            requestedLifetimeCount: 1000,
            requestedMaxKeepAliveCount: 10,
            publishingEnabled: true
        });
        item = (await subscription.monitor(
            { nodeId: variable.nodeId, attributeId: AttributeIds.Value },
            { samplingInterval: 50, queueSize: 10, discardOldest: true },
            TimestampsToReturn.Both
        )) as ClientMonitoredItem;
        item.on("changed", (dataValue: DataValue) => received.push(dataValue.value.value));
        await receivesNewValue();
    };

    afterEach(async () => {
        await client.disconnect();
        // a session closed before the end of its repair leaves its subscription alone on the server
        const { _orphanPublishEngine: orphans } = server.engine as unknown as WithOrphans;
        for (const orphan of [...(orphans?.subscriptions ?? [])]) orphan.terminate();
        should(server.engine.currentSubscriptionCount).eql(0);
    });

    const isSuspended = () => (session as unknown as WithEngine).getPublishEngine().isSuspended;
    const setHook = (hook: (call: number) => Promise<Error | undefined>) => {
        (client as unknown as WithHook).beforeSubscriptionRecreate = () => {
            trace.push("hook");
            return hook(++hookCalls);
        };
    };
    const breakConnection = () => {
        for (const endpoint of server.endpoints) endpoint.abruptlyInterruptChannels();
    };
    /** the connection breaks, and the server can forget the session, and its subscription with it */
    const cut = async (forget: "keepSession" | "forgetSession" | "forgetAll") => {
        await pause(200);
        client.on("send_request", (request: Request) => trace.push(request.constructor.name));
        if (forget !== "keepSession") {
            for (const s of server.engine.getSessions()) {
                server.engine.closeSession(s.authenticationToken, forget === "forgetAll", "Timeout");
            }
        }
        breakConnection();
        await waitFor("the client sees the loss", () => client.isReconnecting);
    };
    /** the connection breaks when the server receives this request: the client never gets the reply */
    const breakAt = (requestName: string, times = 1) => {
        const onRequest = (request: Request) => {
            if (request.constructor.name !== requestName) return;
            if (--times <= 0) server.removeListener("request", onRequest);
            breakConnection();
        };
        server.on("request", onRequest);
    };
    const receivesNewValue = async () => {
        const expected = ++value;
        variable.setValueFromSource({ dataType: DataType.Double, value: expected });
        await waitFor(`the notification of the value ${expected}`, () => received.includes(expected), 5000);
    };
    const isRestored = async (expectedHookCalls: number) => {
        await waitFor("the session is restored", () => restored >= 1, 30_000);
        should(suspendedWhenRestored).eql(false, "the engine must not be suspended when the session is restored");
        // the repair starts with ActivateSession: a PublishRequest before it was sent on the connection that broke
        const repair = trace.slice(trace.indexOf("ActivateSessionRequest"), trace.lastIndexOf("repaired"));
        should(repair).not.containEql("PublishRequest");
        await receivesNewValue();
        await receivesNewValue();
        should(hookCalls).eql(expectedHookCalls);
        should(server.engine.currentSubscriptionCount).eql(1, "no other subscription stays on the server");
        if (expectedHookCalls > 0) {
            // nothing touches the subscriptions before the hook is satisfied
            const beforeLastHook = trace.slice(0, trace.lastIndexOf("hook"));
            should(beforeLastHook.filter((t) => t === "CreateSubscriptionRequest").length).eql(createdBeforeLastHook);
        }
        createdBeforeLastHook = 0;
    };

    it("PRFR-0a control: the session is kept", async () => {
        await connect();
        setHook(async () => undefined);
        await cut("keepSession");
        await isRestored(0);
        should(failedRepairs).eql(0);
    });

    for (const forget of ["forgetSession", "forgetAll"] as const) {
        /** the server keeps the subscription, or not: in the first case the client must not create another one */
        const createdSubscriptions = forget === "forgetAll" ? 1 : 0;
        const creates = () => trace.filter((t) => t === "CreateSubscriptionRequest").length;

        it(`PRFR-0b control: a full repair that succeeds at the first attempt (${forget})`, async () => {
            await connect();
            setHook(async () => undefined);
            await cut(forget);
            await isRestored(1);
            should(failedRepairs).eql(0);
            should(creates()).eql(createdSubscriptions);
        });

        it(`PRFR-1 the hook returns an Error, several times (${forget})`, async () => {
            await connect();
            setHook(async (call) => (call <= 3 ? new Error("not yet") : undefined));
            await cut(forget);
            await isRestored(4);
            should(failedRepairs).eql(3);
            should(creates()).eql(createdSubscriptions);
        });

        it(`PRFR-2 the hook throws at the first call (${forget})`, async () => {
            await connect();
            setHook(async (call) => {
                if (call === 1) throw new Error("hook failure");
                return undefined;
            });
            await cut(forget);
            await isRestored(2);
            should(failedRepairs).eql(1);
            should(creates()).eql(createdSubscriptions);
        });

        it(`PRFR-3 the connection breaks while the hook runs (${forget})`, async () => {
            await connect();
            setHook(async (call) => {
                if (call === 1) {
                    breakConnection();
                    await pause(500);
                }
                return undefined;
            });
            await cut(forget);
            await isRestored(2);
            should(creates()).eql(createdSubscriptions);
        });

        for (const request of ["TransferSubscriptionsRequest", "RepublishRequest"]) {
            it(`PRFR-4 the connection breaks at ${request}, several times (${forget})`, async () => {
                await connect();
                setHook(async () => undefined);
                breakAt(request, 3);
                await cut(forget);
                if (request === "RepublishRequest") createdBeforeLastHook = createdSubscriptions;
                await isRestored(4);
                should(creates()).eql(createdSubscriptions);
            });
        }
    }

    it("PRFR-5 the server loses the session again before the next attempt", async () => {
        await connect();
        setHook(async (call) => (call === 1 ? new Error("not yet") : undefined));
        await cut("forgetSession");
        await waitFor("the first repair fails", () => failedRepairs === 1);
        for (const s of server.engine.getSessions()) server.engine.closeSession(s.authenticationToken, true, "Timeout");
        await isRestored(2);
        should(trace.filter((t) => t === "CreateSessionRequest").length).eql(2);
    });

    it("PRFR-6 the session is closed while its repair waits for the next attempt", async () => {
        await connect();
        setHook(async () => new Error("not yet"));
        await cut("forgetSession");
        await waitFor("the first repair fails", () => failedRepairs === 1);
        const count = trace.length;
        await session.close();
        await pause(2500);
        should(restored).eql(0);
        should(hookCalls).eql(1);
        should(trace.slice(count)).not.containEql("PublishRequest");
    });

    it("PRFR-6b the hook closes the session", async () => {
        await connect();
        setHook(async () => {
            await session.close();
            return undefined;
        });
        await cut("forgetSession");
        await waitFor("the hook is called", () => hookCalls === 1);
        await pause(2500);
        should(restored).eql(0);
        should(hookCalls).eql(1);
        should(trace.slice(trace.indexOf("hook"))).not.containEql("PublishRequest");
    });

    it("PRFR-9 the server has no TransferSubscriptions, and the connection breaks at RepublishRequest", async () => {
        const handlers = server as unknown as Record<string, (message: Message, channel: ServerSecureChannelLayer) => void>;
        const transferSubscriptions = handlers._on_TransferSubscriptionsRequest;
        handlers._on_TransferSubscriptionsRequest = (message, channel) => {
            const response = new ServiceFault({ responseHeader: { serviceResult: StatusCodes.BadServiceUnsupported } });
            channel.send_response("MSG", response, message);
        };
        try {
            await connect();
            setHook(async () => undefined);
            breakAt("RepublishRequest", 2);
            await cut("forgetAll");
            createdBeforeLastHook = 1;
            await isRestored(3);
            should(trace.filter((t) => t === "CreateSubscriptionRequest").length).eql(1);
        } finally {
            handlers._on_TransferSubscriptionsRequest = transferSubscriptions;
        }
    });

    it("PRFR-10 two subscriptions, and the connection breaks when the second one is created again", async () => {
        await connect();
        const other = await session.createSubscription2({
            requestedPublishingInterval: 100,
            requestedLifetimeCount: 1000,
            requestedMaxKeepAliveCount: 10,
            publishingEnabled: true
        });
        const otherItem = (await other.monitor(
            { nodeId: variable.nodeId, attributeId: AttributeIds.Value },
            { samplingInterval: 50, queueSize: 10, discardOldest: true },
            TimestampsToReturn.Both
        )) as ClientMonitoredItem;
        const otherReceived: number[] = [];
        otherItem.on("changed", (dataValue: DataValue) => otherReceived.push(dataValue.value.value));
        setHook(async () => undefined);
        let creations = 0;
        const onRequest = (request: Request) => {
            if (request.constructor.name === "CreateSubscriptionRequest" && ++creations === 2) breakConnection();
        };
        server.on("request", onRequest);
        try {
            await cut("forgetAll");
            await waitFor("the session is restored", () => restored === 1, 30_000);
        } finally {
            server.removeListener("request", onRequest);
        }
        should(hookCalls).eql(2);
        await receivesNewValue();
        await waitFor("the other item receives the value", () => otherReceived.includes(value), 5000);
        should(Object.keys(subscription.monitoredItems).length + Object.keys(other.monitoredItems).length).eql(2);
    });

    it("PRFR-8 the next outage is a short cut: the repair that finished is not resumed", async () => {
        await connect();
        setHook(async (call) => (call === 1 ? new Error("not yet") : undefined));
        await cut("forgetSession");
        await isRestored(2);
        restored = 0;
        breakConnection();
        await waitFor("the session is restored", () => restored === 1);
        await receivesNewValue();
        should(hookCalls).eql(2);
    });

    for (const { how, hookResult } of [
        { how: "succeeds at the first attempt", hookResult: () => undefined },
        { how: "fails first", hookResult: (call: number) => (call === 1 ? new Error("not yet") : undefined) }
    ]) {
        it(`PRFR-7 a session without a subscription sends no PublishRequest: a repair that ${how}`, async () => {
            await connect({ withSubscription: false });
            setHook(async (call) => hookResult(call));
            await cut("forgetSession");
            await waitFor("the session is restored", () => restored === 1);
            await pause(500);
            should(isSuspended()).eql(false);
            should(trace).not.containEql("PublishRequest");
        });
    }

    /** run `action` while the hook fails: the repair waits for its next attempt */
    const whileHookFails = async (forget: "forgetSession" | "forgetAll", action: () => Promise<void>) => {
        let hookSucceeds = false;
        setHook(async () => (hookSucceeds ? undefined : new Error("not yet")));
        await cut(forget);
        await waitFor("the hook fails", () => failedRepairs >= 1);
        await action();
        should(restored).eql(0);
        hookSucceeds = true;
        await waitFor("the session is restored", () => restored === 1, 30_000);
    };
    const settles = async <T>(what: string, promise: Promise<T>, timeout = 8000): Promise<T> => {
        let timer: NodeJS.Timeout | undefined;
        const late = new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error(`this did not settle in ${timeout} ms: ${what}`)), timeout);
        });
        try {
            return await Promise.race([promise, late]);
        } finally {
            clearTimeout(timer);
        }
    };
    const serverTime = { nodeId: "i=2258", attributeId: AttributeIds.Value };
    const withoutTransferSubscriptions = async (action: () => Promise<void>) => {
        const handlers = server as unknown as Record<string, (message: Message, channel: ServerSecureChannelLayer) => void>;
        const transferSubscriptions = handlers._on_TransferSubscriptionsRequest;
        handlers._on_TransferSubscriptionsRequest = (message, channel) => {
            const response = new ServiceFault({ responseHeader: { serviceResult: StatusCodes.BadServiceUnsupported } });
            channel.send_response("MSG", response, message);
        };
        try {
            await action();
        } finally {
            handlers._on_TransferSubscriptionsRequest = transferSubscriptions;
        }
    };

    it("PRFR-11 the connection breaks while the hook runs, then the hook reads with the session", async () => {
        await connect();
        const errors: string[] = [];
        setHook(async (call) => {
            if (call === 1) {
                breakConnection();
                await pause(300);
            }
            try {
                await session.read(serverTime);
            } catch (err) {
                errors.push((err as Error).message);
                throw err;
            }
            return undefined;
        });
        await cut("forgetSession");
        await isRestored(2);
        should(errors.length).eql(1);
    });

    for (const event of ["session_repaired", "session_restored"]) {
        it(`PRFR-12 a listener of ${event} throws after a repair that failed first`, async () => {
            await connect();
            session.on(event, () => {
                throw new Error("this listener fails");
            });
            let reestablished = 0;
            client.on("connection_reestablished", () => reestablished++);
            setHook(async (call) => (call === 1 ? new Error("not yet") : undefined));
            await cut("forgetSession");
            await waitFor("the session is restored", () => restored === 1);
            await waitFor("the repair ends", () => !session.isReconnecting && reestablished === 1, 5000);
            await receivesNewValue();
            should(hookCalls).eql(2);
            should(restored).eql(1);
        });
    }

    it("PRFR-13 the server gives the identifier of the lost subscription to another one", async () => {
        await connect();
        await whileHookFails("forgetAll", async () => {
            setNextSubscriptionId(subscription.subscriptionId);
            await session.createSubscription2({ requestedPublishingInterval: 100 }).then(
                () => {
                    throw new Error("the client must refuse a second subscription with the same identifier");
                },
                () => undefined
            );
        });
        await receivesNewValue();
        should(server.engine.currentSubscriptionCount).eql(1);
    });

    it("PRFR-14 no TransferSubscriptions, the same identifiers again, and the connection breaks at the second one", async () => {
        await withoutTransferSubscriptions(async () => {
            await connect();
            const other = await session.createSubscription2({
                requestedPublishingInterval: 100,
                requestedLifetimeCount: 1000,
                requestedMaxKeepAliveCount: 10,
                publishingEnabled: true
            });
            should(other.subscriptionId).eql(subscription.subscriptionId + 1);
            setHook(async () => undefined);
            let creations = 0;
            const onRequest = (request: Request) => {
                if (request.constructor.name === "CreateSubscriptionRequest" && ++creations === 2) breakConnection();
            };
            server.on("request", onRequest);
            try {
                const firstId = subscription.subscriptionId;
                await pause(200);
                setNextSubscriptionId(firstId);
                await cut("forgetAll");
                await waitFor("the session is restored", () => restored === 1, 30_000);
            } finally {
                server.removeListener("request", onRequest);
            }
            await receivesNewValue();
            should(creations).eql(3, "the first subscription is created one time, the second one two times");
            should(server.engine.currentSubscriptionCount).eql(2);
        });
    });

    it("PRFR-15 the hook rejects with no reason: this is a failure", async () => {
        await connect();
        setHook((call) => (call <= 2 ? Promise.reject() : Promise.resolve(undefined)));
        await cut("forgetSession");
        await isRestored(3);
        should(failedRepairs).eql(2);
    });

    it("PRFR-16 the hook fails for one session: the client and its other session work again", async () => {
        await connect();
        const first = session;
        const second = await client.createSession();
        const secondSubscription = await second.createSubscription2({
            requestedPublishingInterval: 100,
            requestedLifetimeCount: 1000,
            requestedMaxKeepAliveCount: 10,
            publishingEnabled: true
        });
        const secondItem = (await secondSubscription.monitor(
            { nodeId: variable.nodeId, attributeId: AttributeIds.Value },
            { samplingInterval: 50, queueSize: 10, discardOldest: true },
            TimestampsToReturn.Both
        )) as ClientMonitoredItem;
        const secondReceived: number[] = [];
        secondItem.on("changed", (dataValue: DataValue) => secondReceived.push(dataValue.value.value));
        let reestablished = 0;
        client.on("connection_reestablished", () => reestablished++);

        let hookSucceeds = false;
        (client as unknown as WithHook).beforeSubscriptionRecreate = async (s) =>
            s === first && !hookSucceeds ? new Error("not yet") : undefined;
        const secondReceives = async () => {
            const expected = ++value;
            variable.setValueFromSource({ dataType: DataType.Double, value: expected });
            await waitFor("the second session receives the value", () => secondReceived.includes(expected), 10_000);
        };
        await cut("forgetSession");
        await waitFor("the connection is established again", () => reestablished === 1);
        await secondReceives();
        should(restored).eql(0);

        // another outage, while the repair of the first session still waits
        breakConnection();
        await waitFor("the client sees the loss", () => client.isReconnecting);
        await waitFor("the connection is established again", () => reestablished === 2);
        await secondReceives();
        should(restored).eql(0);

        hookSucceeds = true;
        await waitFor("the first session is restored", () => restored === 1);
        await receivesNewValue();
        should(server.engine.currentSubscriptionCount).eql(2);
    });

    it("PRFR-17 a request made in the outage gets its answer while the hook fails", async () => {
        await connect();
        setHook(async () => new Error("not yet"));
        await cut("forgetSession");
        const dataValue = await settles("the read", session.read(serverTime));
        should(dataValue.statusCode).eql(StatusCodes.Good);
        should(restored).eql(0);
    });

    it("PRFR-17b a request that finds its session lost gets its answer while the hook fails", async () => {
        await connect({ withSubscription: false });
        setHook(async () => new Error("not yet"));
        for (const s of server.engine.getSessions()) server.engine.closeSession(s.authenticationToken, false, "Timeout");
        const dataValue = await settles("the read", session.read(serverTime));
        should(dataValue.statusCode).eql(StatusCodes.Good);
        should(restored).eql(0);
    });

    for (const forget of ["forgetSession", "forgetAll"] as const) {
        it(`PRFR-18 an item is added while the hook fails (${forget})`, async () => {
            await connect();
            const addedReceived: number[] = [];
            let added: Promise<unknown> | undefined;
            await whileHookFails(forget, async () => {
                added = subscription
                    .monitor(
                        { nodeId: variable.nodeId, attributeId: AttributeIds.Value },
                        { samplingInterval: 50, queueSize: 10, discardOldest: true },
                        TimestampsToReturn.Both
                    )
                    .then((i) => (i as ClientMonitoredItem).on("changed", (d: DataValue) => addedReceived.push(d.value.value)));
                added.catch(() => undefined);
                await pause(300);
            });
            await settles("monitor", added as Promise<unknown>);
            await receivesNewValue();
            await waitFor("the new item receives the value", () => addedReceived.includes(value), 5000);
            should(Object.keys(subscription.monitoredItems).length).eql(2);
        });

        it(`PRFR-19 a subscription is terminated while the hook fails (${forget})`, async () => {
            await connect();
            await whileHookFails(forget, async () => {
                await settles("terminate", subscription.terminate(), 1000);
            });
            await pause(300);
            const { _orphanPublishEngine: orphans } = server.engine as unknown as WithOrphans;
            should(orphans?.subscriptions.length ?? 0).eql(0, "no subscription stays alone on the server");
            should(server.engine.currentSubscriptionCount).eql(0);
        });
    }

    it("PRFR-20 the hook itself uses a subscription that is not repaired yet: it gets an error", async () => {
        await connect();
        let message = "";
        setHook(async (call) => {
            if (call === 1) {
                try {
                    await subscription.monitor(
                        { nodeId: variable.nodeId, attributeId: AttributeIds.Value },
                        { samplingInterval: 50, queueSize: 10, discardOldest: true },
                        TimestampsToReturn.Both
                    );
                } catch (err) {
                    message = (err as Error).message;
                }
            }
            return undefined;
        });
        await cut("forgetSession");
        await isRestored(1);
        should(message).match(/not repaired yet/);
    });
});

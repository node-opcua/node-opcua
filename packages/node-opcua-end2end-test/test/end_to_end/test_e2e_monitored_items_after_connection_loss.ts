// A connection loss must not leave on the server a monitored item that the client does not know.
// Such an item makes the client log "Receiving a notification for a unknown monitoredItem" at each
// publishing cycle, and nobody deletes it.
import net from "node:net";
import {
    AttributeIds,
    type ClientMonitoredItem,
    type ClientSubscription,
    DataType,
    type NotificationMessage,
    OPCUAClient,
    type OPCUAServer,
    type ReadValueIdOptions,
    type Request,
    setNextSubscriptionId,
    TimestampsToReturn,
    type UAVariable
} from "node-opcua";
import { describeWithLeakDetector as describe } from "node-opcua-leak-detector";
import should from "should";
import { build_server_with_temperature_device } from "../../test_helpers/build_server_with_temperature_device.js";

const port = 5903;
const relayPort = 5904;

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function waitFor(what: string, test: () => boolean, timeout = 15_000) {
    const end = Date.now() + timeout;
    while (!test()) {
        if (Date.now() > end) throw new Error(`this did not occur in ${timeout} ms: ${what}`);
        await pause(20);
    }
}

/** a network between the client and the server, that can lose or hold what one side sends, or break */
class Network {
    public loseRequests = false;
    public loseReplies = false;
    #down = false;
    #held: (() => void)[] | null = null;
    readonly #sockets = new Set<net.Socket>();
    readonly #relay: net.Server;

    constructor(serverPort: number) {
        this.#relay = net.createServer((client) => {
            if (this.#down) {
                client.destroy();
                return;
            }
            const server = net.connect(serverPort, "localhost");
            client.on("data", (data) => {
                if (!this.loseRequests) server.write(data);
            });
            server.on("data", (data) => {
                if (this.loseReplies) return;
                if (this.#held) this.#held.push(() => client.write(data));
                else client.write(data);
            });
            const close = () => {
                for (const socket of [client, server]) {
                    socket.destroy();
                    this.#sockets.delete(socket);
                }
            };
            for (const socket of [client, server]) {
                this.#sockets.add(socket);
                socket.on("error", close).on("close", close);
            }
        });
    }
    public async listen(port: number) {
        await new Promise<void>((resolve) => this.#relay.listen(port, "localhost", resolve));
    }
    public break() {
        this.#down = true;
        for (const socket of [...this.#sockets]) socket.destroy();
    }
    public repair() {
        this.#down = this.loseRequests = this.loseReplies = false;
    }
    public holdReplies() {
        this.#held = [];
    }
    public releaseReplies() {
        const held = this.#held ?? [];
        this.#held = null;
        for (const send of held) send();
    }
    public async close() {
        this.break();
        await new Promise<void>((resolve) => this.#relay.close(() => resolve()));
    }
}

describe("MIACL - monitored items after a connection loss", function (this: Mocha.Suite) {
    this.timeout(60_000);

    let server: OPCUAServer;
    let network: Network;
    let timer: NodeJS.Timeout;
    const variables: UAVariable[] = [];

    let client: OPCUAClient;
    let subscription: ClientSubscription;
    let restored = 0;
    let unknownNotifications = 0;

    before(async () => {
        // the transfer to a new session is accepted: a test that needs a new subscription deletes it
        server = await build_server_with_temperature_device({
            port,
            allowAnonymous: true,
            allowAnonymousSubscriptionTransferOnUnsecuredChannel: true
        });
        const addressSpace = server.engine.addressSpace!;
        for (const browseName of ["MIACL_A", "MIACL_B", "MIACL_C"]) {
            variables.push(
                addressSpace.getOwnNamespace().addVariable({
                    organizedBy: addressSpace.rootFolder.objects,
                    browseName,
                    dataType: "Double",
                    value: { dataType: DataType.Double, value: 0 }
                })
            );
        }
        let n = 0;
        timer = setInterval(() => {
            n++;
            for (const variable of variables) variable.setValueFromSource({ dataType: DataType.Double, value: n });
        }, 50);
        network = new Network(port);
        await network.listen(relayPort);
    });

    after(async () => {
        clearInterval(timer);
        await network.close();
        await server.shutdown();
    });

    const connect = async (options?: { defaultTransactionTimeout?: number }) => {
        restored = 0;
        unknownNotifications = 0;
        client = OPCUAClient.create({
            endpointMustExist: false,
            requestedSessionTimeout: 60_000,
            connectionStrategy: { maxRetry: -1, initialDelay: 100, maxDelay: 200 },
            ...options
        });
        await client.connect(`opc.tcp://localhost:${relayPort}`);
        const session = await client.createSession();
        session.on("session_restored", () => restored++);
        subscription = await session.createSubscription2({
            requestedPublishingInterval: 100,
            requestedLifetimeCount: 1000,
            requestedMaxKeepAliveCount: 10,
            publishingEnabled: true
        });
        subscription.on("raw_notification", (message: NotificationMessage) => {
            for (const data of (message.notificationData ?? []) as { monitoredItems?: { clientHandle: number }[] }[]) {
                for (const { clientHandle } of data?.monitoredItems ?? []) {
                    if (!subscription.monitoredItems[clientHandle]) unknownNotifications++;
                }
            }
        });
    };

    afterEach(async () => {
        network.releaseReplies();
        network.repair();
        await client.disconnect();
    });

    const parameters = { samplingInterval: 50, queueSize: 10, discardOldest: true };
    const target = (i: number): ReadValueIdOptions => ({ nodeId: variables[i].nodeId, attributeId: AttributeIds.Value });
    const monitor = async (i: number) =>
        (await subscription.monitor(target(i), parameters, TimestampsToReturn.Both)) as ClientMonitoredItem;

    const serverSubscription = () => server.engine.findSubscription(subscription.subscriptionId);
    /** the items of the server, with those that the client does not know */
    const onServer = () => serverSubscription()?.monitoredItemCount ?? -1;
    const onClient = () => Object.keys(subscription.monitoredItems).length;

    const outage = async () => {
        await pause(200);
        network.break();
        await waitFor("the client sees the loss", () => client.isReconnecting);
    };
    /** the server forgets the session, and its subscription with it */
    const forgetSessions = (deleteSubscriptions: boolean) => {
        for (const session of server.engine.getSessions()) {
            server.engine.closeSession(session.authenticationToken, deleteSubscriptions, "Timeout");
        }
    };
    const repair = async () => {
        network.repair();
        await waitFor("the session is restored", () => restored === 1);
    };
    const receives = async (item: ClientMonitoredItem) => {
        let count = 0;
        item.on("changed", () => count++);
        await waitFor("the item receives new values", () => count >= 3);
    };
    /** the connection breaks a second time, in the repair: when the client sends this request */
    const breakAgainAt = (requestName: string, lost: "loseRequests" | "loseReplies", occurrence = 1) =>
        new Promise<void>((resolve) => {
            const onRequest = (request: Request) => {
                if (request.constructor.name !== requestName || --occurrence > 0) return;
                client.removeListener("send_request", onRequest);
                network[lost] = true;
                setTimeout(() => {
                    network.break();
                    resolve();
                }, 100);
            };
            client.on("send_request", onRequest);
        });
    /** the two sides agree on `count` items, and stay so */
    const agreeOn = async (count: number) => {
        await waitFor(`${count} item(s) on the server, there are ${onServer()}`, () => onServer() === count, 5000);
        await pause(300);
        unknownNotifications = 0;
        await pause(500);
        should(onServer()).eql(count);
        should(onClient()).eql(count);
        should(unknownNotifications).eql(0, "no notification for an unknown item");
    };

    it("MIACL-0 keeps the items when none is added or removed", async () => {
        await connect();
        const a = await monitor(0);
        const b = await monitor(1);
        await outage();
        await repair();
        await agreeOn(2);
        await Promise.all([receives(a), receives(b)]);
    });

    it("MIACL-1 monitor() during the loss, and the subscription is created again", async () => {
        await connect();
        await monitor(0);
        await outage();
        forgetSessions(true);
        const pending = monitor(1);
        await pause(100);
        await repair();
        const b = await pending;
        await agreeOn(2);
        await receives(b);
        // the item is fully usable: it has the identifier that the new subscription gave
        await b.terminate();
        await agreeOn(1);
    });

    it("MIACL-1b monitorItems() during the loss, and the subscription is created again", async () => {
        await connect();
        await monitor(0);
        await outage();
        forgetSessions(true);
        const pending = subscription.monitorItems([target(1), target(2)], parameters, TimestampsToReturn.Both);
        await pause(100);
        await repair();
        const group = await pending;
        await agreeOn(3);
        await group.terminate();
        await agreeOn(1);
    });

    it("MIACL-1c monitor() during the loss, and the new subscription has the identifier of the previous one", async () => {
        await connect();
        await monitor(0);
        await outage();
        const { subscriptionId } = subscription;
        forgetSessions(true);
        setNextSubscriptionId(subscriptionId); // as a server that counts from 1 after a restart
        const pending = monitor(1);
        await pause(100);
        await repair();
        const b = await pending;
        should(subscription.subscriptionId).eql(subscriptionId);
        await agreeOn(2); // the held request does not create the item a second time
        await receives(b);
    });

    it("MIACL-1d monitor() then terminate() during the loss, and the subscription is kept", async () => {
        await connect();
        await monitor(0);
        await outage();
        const pending = monitor(1);
        await waitFor("the second item", () => onClient() === 2);
        const b = Object.values(subscription.monitoredItems)[1];
        const terminated = b.terminate();
        await repair();
        await Promise.all([pending, terminated]);
        await agreeOn(1);
    });

    // the event comes before the client lists the items to create; one turn later the list is made
    for (const { when, defer } of [
        { when: "before", defer: (action: () => void) => action() },
        { when: "after", defer: (action: () => void) => setImmediate(action) }
    ]) {
        it(`MIACL-2 terminate() while the subscription is created again, ${when} the items are requested`, async () => {
            await connect();
            const a = await monitor(0);
            const b = await monitor(1);
            await outage();
            forgetSessions(true);
            const terminated = new Promise<void>((resolve, reject) => {
                subscription.once("subscriptionId_changed", () => defer(() => b.terminate().then(resolve, reject)));
            });
            await repair();
            await terminated;
            await agreeOn(1);
            await receives(a);
        });
    }

    for (const { how, prepare } of [
        { how: "the session is kept", prepare: () => {} },
        { how: "the subscription is transferred", prepare: () => forgetSessions(false) }
    ]) {
        it(`MIACL-3 the reply of CreateMonitoredItems is lost, ${how}`, async () => {
            await connect();
            const a = await monitor(0);
            network.loseReplies = true;
            const failure = monitor(1).then(
                () => null,
                (err: Error) => err
            );
            await waitFor("the server creates the item", () => onServer() === 2);
            await outage();
            should(await failure).be.instanceOf(Error);
            prepare();
            await repair();
            await agreeOn(1);
            await receives(a);
        });

        it(`MIACL-4 the request DeleteMonitoredItems is lost, ${how}`, async () => {
            await connect();
            const a = await monitor(0);
            const b = await monitor(1);
            network.loseRequests = true;
            const failure = b.terminate().then(
                () => null,
                (err: Error) => err
            );
            await outage();
            should(await failure).be.instanceOf(Error);
            should(onServer()).eql(2);
            prepare();
            await repair();
            await agreeOn(1);
            await receives(a);
        });
    }

    it("MIACL-3b the reply of CreateMonitoredItems is lost for a group", async () => {
        await connect();
        await monitor(0);
        network.loseReplies = true;
        const failure = subscription.monitorItems([target(1), target(2)], parameters, TimestampsToReturn.Both).then(
            () => null,
            (err: Error) => err
        );
        await waitFor("the server creates the items", () => onServer() === 3);
        await outage();
        should(await failure).be.instanceOf(Error);
        await repair();
        await agreeOn(1);
    });

    it("MIACL-3c the reply of CreateMonitoredItems comes after the timeout, on the same connection", async () => {
        await connect({ defaultTransactionTimeout: 5000 });
        await monitor(0);
        network.holdReplies();
        const failure = monitor(1).then(
            () => null,
            (err: Error) => err
        );
        should((await failure)?.message).match(/timed out/);
        network.releaseReplies();
        await agreeOn(1);
        should(restored).eql(0, "the connection did not break");
    });

    for (const { request, lost } of [
        { request: "CreateSubscriptionRequest", lost: "loseRequests" },
        { request: "ReadRequest", lost: "loseRequests" }, // the operation limits, before the items
        { request: "CreateMonitoredItemsRequest", lost: "loseRequests" },
        { request: "CreateMonitoredItemsRequest", lost: "loseReplies" }
    ] as const) {
        for (const { how, prepare } of [
            { how: "the session is kept", prepare: () => {} },
            { how: "the subscription is transferred", prepare: () => forgetSessions(false) },
            { how: "the session is lost again", prepare: () => forgetSessions(true) }
        ]) {
            const what = `${request}, ${lost === "loseRequests" ? "request" : "reply"} lost`;
            it(`MIACL-5 a second loss while the subscription is created again (${what}), ${how}`, async () => {
                await connect();
                const a = await monitor(0);
                const b = await monitor(1);
                await outage();
                forgetSessions(true);
                const secondLoss = breakAgainAt(request, lost);
                network.repair();
                await secondLoss;
                should(restored).eql(0);
                prepare();
                await repair();
                await agreeOn(2);
                await Promise.all([receives(a), receives(b)]);
                // the items have the identifiers that the server gave last
                await b.terminate();
                await agreeOn(1);
            });
        }
    }

    it("MIACL-5b a second loss when a part of the items is created again", async () => {
        const { operationLimits } = server.engine.serverCapabilities;
        const { maxMonitoredItemsPerCall } = operationLimits;
        operationLimits.maxMonitoredItemsPerCall = 2;
        try {
            await connect();
            const items = [await monitor(0), await monitor(1), await monitor(2)];
            await outage();
            forgetSessions(true);
            const secondLoss = breakAgainAt("CreateMonitoredItemsRequest", "loseRequests", 2);
            network.repair();
            await secondLoss;
            should(onServer()).eql(2);
            await repair();
            await agreeOn(3);
            await Promise.all(items.map(receives));
        } finally {
            operationLimits.maxMonitoredItemsPerCall = maxMonitoredItemsPerCall;
        }
    });

    it("MIACL-5c monitor() and terminate() after the second loss", async () => {
        await connect();
        const a = await monitor(0);
        const b = await monitor(1);
        await outage();
        forgetSessions(true);
        const secondLoss = breakAgainAt("CreateMonitoredItemsRequest", "loseReplies");
        network.repair();
        await secondLoss;
        const pending = monitor(2);
        const terminated = b.terminate();
        await repair();
        const c = await pending;
        await terminated;
        await agreeOn(2);
        await Promise.all([receives(a), receives(c)]);
    });

    it("MIACL-5e a subscription that the server refuses to create again does not stop the repair of the others", async () => {
        await connect();
        await monitor(0);
        const other = await subscription.session.createSubscription2({
            requestedPublishingInterval: 100,
            requestedLifetimeCount: 1000,
            requestedMaxKeepAliveCount: 10,
            publishingEnabled: true
        });
        const b = (await other.monitor(target(1), parameters, TimestampsToReturn.Both)) as ClientMonitoredItem;
        await outage();
        // the session stays, its subscriptions do not
        for (const session of server.engine.getSessions()) {
            for (const { id } of [...session.publishEngine.subscriptions]) session.deleteSubscription(id);
        }
        const { serverCapabilities } = server.engine;
        const { maxSubscriptionsPerSession } = serverCapabilities;
        let requests = 0;
        client.on("send_request", (request: Request) => {
            if (request.constructor.name !== "CreateSubscriptionRequest") return;
            serverCapabilities.maxSubscriptionsPerSession = ++requests === 1 ? 0 : maxSubscriptionsPerSession;
        });
        try {
            await repair();
            await receives(b);
        } finally {
            serverCapabilities.maxSubscriptionsPerSession = maxSubscriptionsPerSession;
        }
    });

    it("MIACL-5d a third loss while the unfinished subscription is replaced", async () => {
        await connect();
        const a = await monitor(0);
        await outage();
        forgetSessions(true);
        for (const request of ["CreateMonitoredItemsRequest", "DeleteSubscriptionsRequest"]) {
            const nextLoss = breakAgainAt(request, "loseReplies");
            network.repair();
            await nextLoss;
        }
        await repair();
        await agreeOn(1);
        await receives(a);
        should(server.engine.currentSubscriptionCount).eql(1, "no unfinished subscription stays on the server");
    });
});

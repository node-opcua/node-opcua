import type { CompactAddressSpace } from "node-opcua-address-space";
import type { StoreAddressSpace, StoreVariableView } from "node-opcua-address-space-store";
import { type ClientSession, OPCUAClient } from "node-opcua-client";
import { AttributeIds } from "node-opcua-data-model";
import { DataValue } from "node-opcua-data-value";
import { resolveNodeId } from "node-opcua-nodeid";
import { nodesets } from "node-opcua-nodesets";
import { TimestampsToReturn } from "node-opcua-service-read";
import { DataType, Variant } from "node-opcua-variant";
import should from "should";
import { FrontThreadEngine } from "../dist/index.js";

// the fronts of this engine listen on consecutive ports, from the one it is given
const port = 5901;

/**
 * Every namespace an application registers on a FrontThreadEngine is compact: create() initializes
 * the engine with `compactAddressSpace: { shared: true }`, and registerNamespace() is
 * registerCompactNamespace(). A Variable of such a namespace that an application BINDS to a device
 * cannot be answered by a front: SharedReader#canServe gives false as soon as the BOUND flag is
 * set ("a getter computes the value: the owner answers it"), so RemoteEngine#prepareRead sends the
 * item to the owner as a `read` service call, and the owner's own prepareRead - and so its
 * refreshValues - runs the binding. These tests drive that path from a client through a front, and
 * count in the owner thread what each binding was asked, which is where the bindings run.
 */
describe("FrontThreadEngine: a Read through a front of a bound compact Variable", function (this: Mocha.Suite) {
    this.timeout(120000);
    let engine: FrontThreadEngine;
    let client: OPCUAClient;
    let session: ClientSession;
    let compact: CompactAddressSpace;
    let ns = 0;
    // what each binding was asked, counted here, in the thread that owns the store
    const calls = new Map<string, number>();

    // answers at once, after the clock has moved on, so that a clock a refresh reads is later than
    // the timestamps the other Variables of the same Read hold
    const spin = () => {
        const until = Date.now() + 30;
        while (Date.now() < until) {
            /* the clock moves on */
        }
    };
    const until = async (condition: () => boolean, what: string) => {
        const deadline = Date.now() + 20000;
        while (!condition()) {
            if (Date.now() > deadline) throw new Error(`timeout waiting for ${what}`);
            await new Promise((resolve) => setTimeout(resolve, 10));
        }
    };
    const bind = (name: string, value: number) => {
        const node = compact.addVariable({
            nodeId: `ns=${ns};s=${name}`,
            browseName: name,
            organizedBy: compact.findNode("ns=0;i=85") as never,
            dataType: "Double"
        }) as unknown as StoreVariableView;
        node.bindVariable({
            refreshFunc: (cb) => {
                calls.set(name, (calls.get(name) ?? 0) + 1);
                spin();
                cb(null, new DataValue({ value: new Variant({ dataType: DataType.Double, value }) }));
            }
        });
    };
    const store = () => (compact as unknown as { store: StoreAddressSpace["store"] }).store;
    // the ServerTimestamp a Variable holds before the Read, as the device had left it
    const stored = (name: string, serverTimestamp: number) => {
        const index = store().find(resolveNodeId(`ns=${ns};s=${name}`));
        store().values.setScalar(index, DataType.Double, 1, 0, serverTimestamp, serverTimestamp);
    };
    const read = (names: string[], maxAge: number) =>
        session.read(
            names.map((name) => ({ nodeId: `ns=${ns};s=${name}`, attributeId: AttributeIds.Value })),
            maxAge
        );

    before(async () => {
        engine = await FrontThreadEngine.create({ nodesets: [nodesets.standard] });
        ns = engine.registerNamespace("urn:test:front-compact-bound");
        compact = engine.serverEngine.compactAddressSpace as CompactAddressSpace;
        for (const [i, name] of ["Stale", "Fresh1", "Fresh2", "Device"].entries()) bind(name, i + 1);
        await engine.start({
            fronts: 1,
            ownPorts: true,
            serverModule: new URL("./fixtures/front_threads_server_options.mjs", import.meta.url),
            serverModuleData: { port }
        });
        client = OPCUAClient.create({ endpointMustExist: false, connectionStrategy: { maxRetry: 0 } });
        await client.connect(`opc.tcp://localhost:${port}`);
        session = await client.createSession();
    });

    after(async () => {
        try {
            try {
                await session?.close();
            } finally {
                await client?.disconnect();
            }
        } finally {
            await engine?.shutdown();
        }
    });

    beforeEach(() => calls.clear());

    it("FCB-1 answers a client through a front with the value the binding gave", async () => {
        const values = await read(["Device"], 0);
        should(values.length).eql(1);
        should(values[0]).be.instanceOf(DataValue);
        should(values[0].statusCode.isGood()).eql(true);
        should(values[0].value.value).eql(4);
        // the front cannot serve a bound Variable: the binding ran here, in the owner
        should(calls.get("Device")).eql(1);
    });

    it("FCB-2 keeps the maxAge of the Read for every Variable, not only the first", async () => {
        // the stale one is first and its binding takes the clock past the others' timestamps
        stored("Stale", Date.now() - 3600_000);
        stored("Fresh1", Date.now() - 20);
        stored("Fresh2", Date.now() - 20);
        const values = await read(["Stale", "Fresh1", "Fresh2"], 5000);
        should(values.length).eql(3);
        should({ stale: calls.get("Stale") ?? 0, fresh1: calls.get("Fresh1") ?? 0, fresh2: calls.get("Fresh2") ?? 0 }).eql({
            stale: 1,
            fresh1: 0,
            fresh2: 0
        });
    });

    it("FCB-3 reads the device again for a maxAge of 0", async () => {
        await read(["Device"], 0);
        await read(["Device"], 0);
        should(calls.get("Device")).eql(2);
    });

    it("FCB-4 samples a bound compact Variable by asking the owner, which answers from the store", async () => {
        // a front samples an unbound Variable from the shared columns; a bound one it cannot, so each
        // sample is a `value` request to the owner. The owner answers it with view.readValue()
        // (front_thread_engine.ts, case "value"), the plain read of the columns, NOT readValueAsync:
        // so the binding of a bound Variable is not called for a sample, and a Variable whose value
        // only a getter knows is sampled as whatever the store last held. Measured: with a binding
        // counting its calls, a sampled item got its value and the count stayed where the Read left
        // it. In-process sampling does drive the binding (test_server_engine_compact_subscription).
        // The assertion below pins this current behaviour: if the owner ever starts calling the binding
        // for a sample, this test must be revisited on purpose.
        // The Read drives the binding once and so puts the value in the columns the samples are answered from.
        await read(["Device"], 0);
        const afterRead = calls.get("Device") ?? 0;
        const asked = engine.requests.value;
        const subscription = await session.createSubscription2({
            requestedPublishingInterval: 20,
            requestedMaxKeepAliveCount: 10,
            requestedLifetimeCount: 100,
            publishingEnabled: true
        });
        const values: DataValue[] = [];
        const item = await subscription.monitor(
            { nodeId: `ns=${ns};s=Device`, attributeId: AttributeIds.Value },
            { samplingInterval: 20, queueSize: 10, discardOldest: true },
            TimestampsToReturn.Both
        );
        item.on("changed", (dataValue: DataValue) => values.push(dataValue));
        await until(() => values.length >= 1, "the first sample");
        await until(() => engine.requests.value >= asked + 3, "a few more samples asked of the owner");
        should(values[0]).be.instanceOf(DataValue);
        should(values[0].value.value).eql(4);
        // the front could not serve it in place: it asked the owner
        should(engine.requests.value).be.greaterThan(asked);
        should(calls.get("Device") ?? 0).eql(afterRead, "sampling a bound Variable through a front does not call its binding");
        await item.terminate();
        await subscription.terminate();
    });
});

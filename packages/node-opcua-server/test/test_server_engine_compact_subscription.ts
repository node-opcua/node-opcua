import { type CompactAddressSpace, SessionContext } from "node-opcua-address-space";
import { AttributeIds, NodeClass } from "node-opcua-data-model";
import { DataValue } from "node-opcua-data-value";
import type { NodeId } from "node-opcua-nodeid";
import { nodesets } from "node-opcua-nodesets";
import { constructEventFilter } from "node-opcua-service-filter";
import { TimestampsToReturn } from "node-opcua-service-read";
import {
    DataChangeFilter,
    DataChangeTrigger,
    DeadbandType,
    MonitoredItemCreateRequest,
    MonitoringMode,
    MonitoringParameters
} from "node-opcua-service-subscription";
import { StatusCodes } from "node-opcua-status-code";
import { DataType, Variant } from "node-opcua-variant";
import should from "should";
import type { MonitoredItem } from "../dist/monitored_item.js";
import { prepareMonitoredItem } from "../dist/opcua_server.js";
import { ServerEngine } from "../dist/server_engine.js";
import type { ServerSession } from "../dist/server_session.js";
import type { Subscription } from "../dist/server_subscription.js";

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
type CompactVariable = ReturnType<CompactAddressSpace["addVariable"]>;

describe("ServerEngine with a compact address space: monitored items on compact nodes", function () {
    this.timeout(60000);
    let engine: ServerEngine;
    let compact: CompactAddressSpace;
    let ns: number;
    let session: ServerSession;
    let subscription: Subscription;
    let plantNodeId: NodeId;
    let speed: CompactVariable;
    let onChange: CompactVariable;

    before((done) => {
        engine = new ServerEngine({ applicationUri: "urn:test:compact:sub" });
        engine.initialize({ nodeset_filename: nodesets.standard, compactAddressSpace: true }, () => {
            compact = engine.compactAddressSpace as CompactAddressSpace;
            ns = engine.registerCompactNamespace("urn:test:compact:plant");
            const plant = compact.addFolder(compact.findNode("ns=0;i=85") as never, "Plant");
            plantNodeId = plant.nodeId;
            speed = compact.addVariable({
                nodeId: `ns=${ns};s=Speed`,
                browseName: "Speed",
                organizedBy: plant,
                dataType: "Double",
                minimumSamplingInterval: 50,
                value: { dataType: DataType.Double, value: 1 }
            });
            onChange = compact.addVariable({
                nodeId: `ns=${ns};s=OnChange`,
                browseName: "OnChange",
                organizedBy: plant,
                dataType: "Int32",
                minimumSamplingInterval: 0,
                value: { dataType: DataType.Int32, value: 0 }
            });
            // the tests of this file run longer than a default session timeout, which would close
            // the session under them and log the closure
            session = engine.createSession({ sessionTimeout: 60000 });
            subscription = session.createSubscription({
                requestedPublishingInterval: 100,
                requestedLifetimeCount: 100,
                requestedMaxKeepAliveCount: 10,
                maxNotificationsPerPublish: 100,
                publishingEnabled: true,
                priority: 0
            });
            subscription.on("monitoredItem", (monitoredItem: MonitoredItem) =>
                prepareMonitoredItem(session.sessionContext, engine.nodeFinder, monitoredItem)
            );
            done();
        });
    });
    after(async () => {
        await engine.shutdown();
    });

    const monitor = async (nodeId: string, samplingInterval: number, filter?: DataChangeFilter) => {
        const request = new MonitoredItemCreateRequest({
            itemToMonitor: { nodeId, attributeId: AttributeIds.Value },
            monitoringMode: MonitoringMode.Reporting,
            requestedParameters: { clientHandle: 1, samplingInterval, queueSize: 10, discardOldest: true, filter }
        });
        const result = await subscription.createMonitoredItem(engine.nodeFinder, TimestampsToReturn.Both, request);
        return { result, monitoredItem: subscription.getMonitoredItem(result.monitoredItemId) };
    };

    it("samples a compact Variable and queues its changes", async () => {
        const { result, monitoredItem } = await monitor(`ns=${ns};s=Speed`, 50);
        should(result.statusCode).eql(StatusCodes.Good);
        should(result.revisedSamplingInterval).eql(50);
        should(monitoredItem?.node?.nodeClass).eql(NodeClass.Variable);
        await pause(150);
        const initial = monitoredItem?.queue.length ?? 0;
        should(initial).be.aboveOrEqual(1, "the initial value");
        speed.setValueFromSource(new Variant({ dataType: DataType.Double, value: 2 }));
        await pause(150);
        should(monitoredItem?.queue.length).be.above(initial);
        const last = monitoredItem?.queue[monitoredItem.queue.length - 1];
        should((last as { value: { value: { value: number } } }).value.value.value).eql(2);
        await pause(150);
        should(monitoredItem?.queue.length).eql(initial + 1, "an unchanged value is not queued again");
    });

    it("delivers a change-based item on each write, through the view the writer reaches", async () => {
        const { result, monitoredItem } = await monitor(`ns=${ns};s=OnChange`, 0);
        should(result.statusCode).eql(StatusCodes.Good);
        should(monitoredItem?.isExceptionBased).eql(true);
        // the initial value lands first
        await pause((result.revisedSamplingInterval || 0) + 50);
        const before = monitoredItem?.queue.length ?? 0;
        should(before).be.aboveOrEqual(1);
        // written through another path than the view the item holds: the engine's Write service
        const { WriteValue } = await import("node-opcua-service-write");
        const { DataValue } = await import("node-opcua-data-value");
        const statuses = await engine.write(SessionContext.defaultContext, [
            new WriteValue({
                nodeId: `ns=${ns};s=OnChange`,
                attributeId: AttributeIds.Value,
                value: new DataValue({ value: new Variant({ dataType: DataType.Int32, value: 7 }) })
            })
        ]);
        should(statuses[0]).eql(StatusCodes.Good);
        // the revised sampling interval is the coalescing window of a change-based item
        await pause((result.revisedSamplingInterval || 0) + 50);
        should(monitoredItem?.queue.length).eql(before + 1, "no sampling timer: the write itself notified the item");
        onChange.setValueFromSource(new Variant({ dataType: DataType.Int32, value: 8 }));
        await pause((result.revisedSamplingInterval || 0) + 50);
        should(monitoredItem?.queue.length).eql(before + 2);
    });

    it("samples an asynchronously bound compact Variable through its binding", async () => {
        // the point of the binding: the device is read on the item's own tick, and what it reports
        // is what the client is told. Before the store called the binding, the item sampled the
        // stored value and the refreshFunc was never asked.
        let reads = 0;
        const polled = compact.addVariable({
            nodeId: `ns=${ns};s=Polled`,
            browseName: "Polled",
            organizedBy: compact.findNode(`ns=${ns};i=1000`) as never,
            dataType: "Double",
            minimumSamplingInterval: 50
        });
        polled.bindVariable({
            refreshFunc: (cb) => {
                reads += 1;
                setImmediate(() => cb(null, new DataValue({ value: new Variant({ dataType: DataType.Double, value: reads }) })));
            }
        });
        const { result, monitoredItem } = await monitor(`ns=${ns};s=Polled`, 50);
        should(result.statusCode).eql(StatusCodes.Good);
        await pause(300);
        should(reads).be.above(1, "the binding is asked on each tick");
        const queue = monitoredItem?.queue ?? [];
        should(queue.length).be.above(1, "each answer of the binding is queued");
        const values = queue.map((n) => (n as { value: { value: { value: number } } }).value.value.value);
        should(values[0]).eql(1, "the first sample is the first answer of the binding");
        should(values[values.length - 1]).be.above(values[0], "the value moves as the binding answers");
    });

    it("queues nothing more while a bound Variable gives the same value on every tick", async () => {
        // the stamps of an unchanged value move on every refresh, which bumps the store's version.
        // A sampled item must not take that for a change: with the default trigger it reports a
        // change of the value or of the status, and neither moved.
        let reads = 0;
        const steady = compact.addVariable({
            nodeId: `ns=${ns};s=Steady`,
            browseName: "Steady",
            organizedBy: compact.findNode(`ns=${ns};i=1000`) as never,
            dataType: "Double",
            minimumSamplingInterval: 50
        });
        steady.bindVariable({
            refreshFunc: (cb) => {
                reads += 1;
                cb(null, new DataValue({ value: new Variant({ dataType: DataType.Double, value: 3 }) }));
            }
        });
        const { result, monitoredItem } = await monitor(`ns=${ns};s=Steady`, 50);
        should(result.statusCode).eql(StatusCodes.Good);
        await pause(150);
        const settled = monitoredItem?.queue.length ?? 0;
        should(settled).be.aboveOrEqual(1, "the initial value");
        await pause(400);
        should(reads).be.above(4, "the binding is asked on every tick");
        should(monitoredItem?.queue.length).eql(settled, "and not one of those ticks is a change");
    });

    it("gives a change-based item the binding's value, and then waits for a change", async () => {
        // minimumSamplingInterval 0 means the node tells the item when it changes, so there is no
        // tick to read on. The binding gives the initial value; after that the item waits, as it
        // does for any node whose value is pushed to it. How many notifications the initial value
        // makes is not pinned here: the refresh both answers the read and changes the stored value,
        // and the node objects behave the same way (asyncRefresh calls _internal_set_dataValue and
        // then the callback). What is pinned is that they all carry the binding's value, that
        // nothing polls after them, and that a pushed value still arrives.
        let reads = 0;
        const pushed = compact.addVariable({
            nodeId: `ns=${ns};s=Pushed`,
            browseName: "Pushed",
            organizedBy: compact.findNode(`ns=${ns};i=1000`) as never,
            dataType: "Double",
            minimumSamplingInterval: 0
        });
        pushed.bindVariable({
            refreshFunc: (cb) => {
                reads += 1;
                setImmediate(() =>
                    cb(null, new DataValue({ value: new Variant({ dataType: DataType.Double, value: 100 + reads }) }))
                );
            }
        });
        const { result, monitoredItem } = await monitor(`ns=${ns};s=Pushed`, 0);
        should(result.statusCode).eql(StatusCodes.Good);
        should(monitoredItem?.isExceptionBased).eql(true);
        await pause((result.revisedSamplingInterval || 0) + 100);
        const queue = monitoredItem?.queue ?? [];
        should(reads).eql(1, "asked once, for the initial value");
        const settled = queue.length;
        should(settled).be.aboveOrEqual(1, "the initial value reached the client");
        const values = queue.map((n) => (n as { value: { value: { value: number } } }).value.value.value);
        should(values.every((v) => v === 101)).eql(true, "every notification is the value the binding gave");
        await pause(200);
        should(monitoredItem?.queue.length).eql(settled, "nothing polls the binding for a change-based item");
        pushed.setValueFromSource(new Variant({ dataType: DataType.Double, value: 7 }));
        await pause((result.revisedSamplingInterval || 0) + 100);
        should(monitoredItem?.queue.length).eql(settled + 1, "a pushed value reaches the client");
    });

    it("keeps the monitored view as the node's view while the ring churns", () => {
        for (let i = 0; i < 30000; i++) compact.viewOf(i % compact.nodeCount);
        should(compact.findNode(`ns=${ns};s=OnChange`)).equal(onChange, "the view with listeners stays");
    });

    it("accepts a deadband filter on a numeric compact Variable and refuses it on a string", async () => {
        const text = compact.addVariable({
            nodeId: `ns=${ns};s=Text`,
            browseName: "Text",
            organizedBy: compact.findNode(`ns=${ns};i=1000`) as never,
            dataType: "String"
        });
        should(text.nodeClass).eql(NodeClass.Variable);
        const filter = new DataChangeFilter({
            trigger: DataChangeTrigger.StatusValue,
            deadbandType: DeadbandType.Absolute,
            deadbandValue: 0.5
        });
        should((await monitor(`ns=${ns};s=Speed`, 100, filter)).result.statusCode).eql(StatusCodes.Good);
        should((await monitor(`ns=${ns};s=Text`, 100, filter)).result.statusCode).eql(StatusCodes.BadFilterNotAllowed);
    });

    it("accepts an EventFilter on a compact Object, for a creation and a modification", async () => {
        const filter = constructEventFilter(["Message"]);
        const request = new MonitoredItemCreateRequest({
            itemToMonitor: { nodeId: plantNodeId, attributeId: AttributeIds.EventNotifier },
            monitoringMode: MonitoringMode.Reporting,
            requestedParameters: { clientHandle: 1, samplingInterval: 0, queueSize: 10, discardOldest: true, filter }
        });
        const created = await subscription.createMonitoredItem(engine.nodeFinder, TimestampsToReturn.Both, request);
        should(created.statusCode).eql(StatusCodes.Good);
        const parameters = new MonitoringParameters({ clientHandle: 1, samplingInterval: 0, queueSize: 10, filter });
        const modified = subscription.getMonitoredItem(created.monitoredItemId)?.modify(TimestampsToReturn.Both, parameters);
        should(modified?.statusCode).eql(StatusCodes.Good);
    });

    it("answers BadNodeIdUnknown for a node that is in neither space", async () => {
        should((await monitor(`ns=${ns};s=Nope`, 100)).result.statusCode).eql(StatusCodes.BadNodeIdUnknown);
    });

    it("tells the item when its node is deleted", async () => {
        const doomed = compact.addVariable({
            nodeId: `ns=${ns};s=Doomed`,
            browseName: "Doomed",
            organizedBy: compact.findNode(`ns=${ns};i=1000`) as never,
            dataType: "Double"
        });
        const { monitoredItem } = await monitor(`ns=${ns};s=Doomed`, 50);
        let disposed = false;
        doomed.on("dispose", () => {
            disposed = true;
        });
        compact.deleteNode(doomed);
        should(disposed).eql(true);
        should(monitoredItem?.isSampling).eql(false, "the item stopped sampling");
        const last = monitoredItem?.queue[monitoredItem.queue.length - 1] as { value: { statusCode: unknown } } | undefined;
        should(last?.value.statusCode).eql(StatusCodes.BadNodeIdInvalid, "the client is told the node is gone");
    });
});

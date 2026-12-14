import { AddressSpace, type UAObject } from "node-opcua-address-space";
import { generateAddressSpace } from "node-opcua-address-space/nodeJS.js";
import { AttributeIds } from "node-opcua-data-model";
import { DataValue } from "node-opcua-data-value";
import { describeWithLeakDetector as describe } from "node-opcua-leak-detector";
import { coerceNodeId, resolveNodeId } from "node-opcua-nodeid";
import { nodesets } from "node-opcua-nodesets";
import { EventFilter } from "node-opcua-service-filter";
import { TimestampsToReturn } from "node-opcua-service-read";
import { MonitoringMode } from "node-opcua-service-subscription";
import {
    ContentFilter,
    EventFieldList,
    FilterOperator,
    LiteralOperand,
    type SimpleAttributeOperand,
    SimpleAttributeOperand as SimpleAttributeOperandClass,
    type SubscriptionDiagnosticsDataType
} from "node-opcua-types";
import { DataType, Variant } from "node-opcua-variant";
import should from "should";

import { MonitoredItem, type MonitoredItemOptions } from "../source/index.js";

// OPC 10000-4 5.13.1.5: "If Events are lost, an Event of the type EventQueueOverflowEventType is placed in the queue.
// This Event is generated when the first Event is discarded on a MonitoredItem subscribing for Events. It is put into
// the Queue of the MonitoredItem in addition to the size of the Queue defined for this MonitoredItem without
// discarding any other Event. If discardOldest is set to TRUE it is put at the beginning of the queue and is never
// discarded, otherwise at the end."
describe("MonitoredItem: EventQueueOverflowEventType", function (this: Mocha.Suite) {
    this.timeout(Math.max(this.timeout(), 20000));

    const queueSize = 100; // the smallest event queue of this server (see FEAT-65)
    const baseEventType = resolveNodeId("BaseEventType");
    const overflowEventType = resolveNodeId("EventQueueOverflowEventType");

    let addressSpace: AddressSpace;
    let serverObject: UAObject;
    let nextId = 1;
    const monitoredItems: MonitoredItem[] = [];

    before(async () => {
        addressSpace = AddressSpace.create();
        addressSpace.registerNamespace("PRIVATE_NAMESPACE");
        await generateAddressSpace(addressSpace, nodesets.standard);
        serverObject = addressSpace.rootFolder.objects.server;
    });
    after(() => {
        addressSpace.dispose();
    });
    afterEach(() => {
        for (const monitoredItem of monitoredItems) {
            monitoredItem.terminate();
            monitoredItem.dispose();
        }
        monitoredItems.length = 0;
    });

    const select = (...browsePath: string[]): SimpleAttributeOperand =>
        new SimpleAttributeOperandClass({
            attributeId: AttributeIds.Value,
            browsePath,
            typeDefinitionId: baseEventType
        });

    // field 0 .. 8
    const selectClauses = [
        select("Message"),
        select("EventType"),
        select("SourceNode"),
        select("SourceName"),
        select("Severity"),
        select("EventId"),
        select("Time"),
        select("ReceiveTime"),
        select("NoSuchField") // a field that the overflow Event does not have
    ];

    function makeDiagnostics() {
        return { monitoringQueueOverflowCount: 0, eventQueueOverflowCount: 0 } as unknown as SubscriptionDiagnosticsDataType;
    }

    async function makeEventItem(options: { discardOldest: boolean; filter?: EventFilter }) {
        const id = nextId++;
        const diagnostics = makeDiagnostics();
        const monitoredItem = new MonitoredItem({
            clientHandle: id,
            discardOldest: options.discardOldest,
            filter: options.filter ?? new EventFilter({ selectClauses }),
            itemToMonitor: { nodeId: serverObject.nodeId, attributeId: AttributeIds.EventNotifier },
            monitoredItemId: id,
            queueSize,
            samplingInterval: 0,
            timestampsToReturn: TimestampsToReturn.Neither
        } as unknown as MonitoredItemOptions);
        monitoredItems.push(monitoredItem);
        monitoredItem.$subscription = { id, subscriptionDiagnostics: diagnostics } as unknown as MonitoredItem["$subscription"];
        monitoredItem.setNode(serverObject);
        monitoredItem.setMonitoringMode(MonitoringMode.Reporting);
        // the "event" listener is installed on the next tick (see MonitoredItem#_start_sampling)
        await new Promise<void>((resolve) => setImmediate(resolve));
        monitoredItem.queue.length = 0;
        return { monitoredItem, diagnostics };
    }

    function raise(count: number, from = 1) {
        for (let i = from; i < from + count; i++) {
            serverObject.raiseEvent("BaseEventType", {
                message: { dataType: DataType.LocalizedText, value: { text: `event ${i}` } }
            });
        }
    }

    const messageOf = (n: unknown) => (n as EventFieldList).eventFields?.[0].value.text as string;
    const typeOf = (n: unknown) => (n as EventFieldList).eventFields?.[1].value.toString() as string;
    const messages = (m: MonitoredItem) => m.queue.map(messageOf);
    const overflowIndexes = (m: MonitoredItem) =>
        m.queue.map((n, i) => (typeOf(n) === overflowEventType.toString() ? i : -1)).filter((i) => i >= 0);

    it("EQO-1 no overflow Event while the queue is not full", async () => {
        const { monitoredItem, diagnostics } = await makeEventItem({ discardOldest: true });
        raise(queueSize);
        should(monitoredItem.queue.length).eql(queueSize);
        should(overflowIndexes(monitoredItem)).eql([]);
        should(diagnostics.eventQueueOverflowCount).eql(0);
    });

    it("EQO-2 discardOldest true: the overflow Event is first, in addition to queueSize, and the oldest Event is dropped", async () => {
        const { monitoredItem, diagnostics } = await makeEventItem({ discardOldest: true });
        raise(queueSize + 1);
        should(monitoredItem.queue.length).eql(queueSize + 1);
        should(overflowIndexes(monitoredItem)).eql([0]);
        // "event 1" was discarded, no other Event was
        should(messageOf(monitoredItem.queue[1])).eql("event 2");
        should(messageOf(monitoredItem.queue[queueSize])).eql(`event ${queueSize + 1}`);
        should(diagnostics.eventQueueOverflowCount).eql(1);
    });

    it("EQO-3 discardOldest true: the overflow Event is never discarded, and no second one is added", async () => {
        const { monitoredItem, diagnostics } = await makeEventItem({ discardOldest: true });
        raise(queueSize + 5);
        should(monitoredItem.queue.length).eql(queueSize + 1);
        should(overflowIndexes(monitoredItem)).eql([0]);
        should(messageOf(monitoredItem.queue[1])).eql("event 6");
        should(messageOf(monitoredItem.queue[queueSize])).eql(`event ${queueSize + 5}`);
        // each discarded Event is counted, one overflow Event is queued
        should(diagnostics.eventQueueOverflowCount).eql(5);
    });

    it("EQO-4 discardOldest false: the overflow Event is last, the last Event is replaced", async () => {
        const { monitoredItem, diagnostics } = await makeEventItem({ discardOldest: false });
        raise(queueSize + 1);
        should(monitoredItem.queue.length).eql(queueSize + 1);
        should(overflowIndexes(monitoredItem)).eql([queueSize]);
        should(messageOf(monitoredItem.queue[0])).eql("event 1");
        should(messageOf(monitoredItem.queue[queueSize - 1])).eql(`event ${queueSize + 1}`);
        should(diagnostics.eventQueueOverflowCount).eql(1);

        raise(3, queueSize + 2);
        should(monitoredItem.queue.length).eql(queueSize + 1);
        should(overflowIndexes(monitoredItem)).eql([queueSize]);
        should(messageOf(monitoredItem.queue[queueSize - 1])).eql(`event ${queueSize + 4}`);
        should(diagnostics.eventQueueOverflowCount).eql(4);
    });

    it("EQO-5 the overflow Event carries the fields of the select clauses", async () => {
        const { monitoredItem } = await makeEventItem({ discardOldest: true });
        const before = Date.now();
        raise(queueSize + 1);
        const fields = (monitoredItem.queue[0] as EventFieldList).eventFields as Variant[];
        should(fields.length).eql(selectClauses.length);
        should(fields[0].value.text).eql("Event queue overflow");
        should(fields[1].value.toString()).eql(overflowEventType.toString());
        // SourceNode is the Server Object, SourceName is "Internal/EventQueueOverflow" (OPC 10000-5 6.4.34)
        should(fields[2].value.toString()).eql(coerceNodeId("ns=0;i=2253").toString());
        should(fields[3].value).eql("Internal/EventQueueOverflow");
        should(fields[4].dataType).eql(DataType.UInt16);
        should(fields[5].dataType).eql(DataType.ByteString);
        should(fields[5].value.length > 0).eql(true);
        should(fields[6].dataType).eql(DataType.DateTime);
        should(fields[6].value.getTime() >= before - 1000).eql(true);
        should(fields[7].dataType).eql(DataType.DateTime);
        // a field that the Event does not have is a Null Variant
        should(fields[8].dataType).eql(DataType.Null);
    });

    it("EQO-6 the where clause does not hide the overflow Event", async () => {
        // only the Events of a type that the overflow Event is not of
        const whereClause = new ContentFilter({
            elements: [
                {
                    filterOperator: FilterOperator.OfType,
                    filterOperands: [
                        new LiteralOperand({ value: new Variant({ dataType: DataType.NodeId, value: baseEventType }) })
                    ]
                }
            ]
        });
        const { monitoredItem } = await makeEventItem({
            discardOldest: true,
            filter: new EventFilter({ selectClauses, whereClause })
        });
        raise(queueSize + 1);
        should(overflowIndexes(monitoredItem)).eql([0]);
    });

    it("EQO-7 a new overflow Event is generated once the previous one has been taken", async () => {
        const { monitoredItem, diagnostics } = await makeEventItem({ discardOldest: true });
        raise(queueSize + 1);
        monitoredItem.extractMonitoredItemNotifications();
        should(monitoredItem.queue.length).eql(0);
        raise(queueSize + 1, 1000);
        should(overflowIndexes(monitoredItem)).eql([0]);
        should(monitoredItem.queue.length).eql(queueSize + 1);
        should(diagnostics.eventQueueOverflowCount).eql(2);
    });

    it("EQO-9 a node without an address space (front threads) still gets the overflow Event, made from the select clauses", async () => {
        const id = nextId++;
        const diagnostics = makeDiagnostics();
        const monitoredItem = new MonitoredItem({
            clientHandle: id,
            discardOldest: true,
            filter: new EventFilter({ selectClauses }),
            itemToMonitor: { nodeId: serverObject.nodeId, attributeId: AttributeIds.EventNotifier },
            monitoredItemId: id,
            queueSize,
            samplingInterval: 0,
            timestampsToReturn: TimestampsToReturn.Neither
        } as unknown as MonitoredItemOptions);
        monitoredItems.push(monitoredItem);
        monitoredItem.$subscription = { id, subscriptionDiagnostics: diagnostics } as unknown as MonitoredItem["$subscription"];
        // a node that filters its events where they are raised, and has no address space here
        let push: (fields: Variant[]) => void = () => {};
        const remoteNode = {
            nodeId: serverObject.nodeId,
            nodeClass: serverObject.nodeClass,
            browseName: serverObject.browseName,
            on: () => remoteNode,
            removeListener: () => remoteNode,
            subscribeEvents: (_filter: EventFilter, _context: unknown, onFields: (fields: Variant[]) => void) => {
                push = onFields;
                return () => {};
            }
        };
        monitoredItem.setNode(remoteNode as unknown as UAObject);
        monitoredItem.setMonitoringMode(MonitoringMode.Reporting);
        await new Promise<void>((resolve) => setImmediate(resolve));
        for (let i = 1; i <= queueSize + 1; i++) {
            push(
                selectClauses.map(
                    (_c, k) => new Variant(k === 0 ? { dataType: DataType.LocalizedText, value: { text: `event ${i}` } } : {})
                )
            );
        }
        should(monitoredItem.queue.length).eql(queueSize + 1);
        const fields = (monitoredItem.queue[0] as EventFieldList).eventFields as Variant[];
        should(fields[0].value.text).eql("Event queue overflow");
        should(fields[1].value.toString()).eql(overflowEventType.toString());
        should(fields[2].value.toString()).eql(coerceNodeId("ns=0;i=2253").toString());
        should(fields[3].value).eql("Internal/EventQueueOverflow");
        should(fields[8].dataType).eql(DataType.Null);
        should(messageOf(monitoredItem.queue[1])).eql("event 2");
        should(diagnostics.eventQueueOverflowCount).eql(1);
    });

    it("EQO-8 a data change item is unchanged: overflow bit, no overflow Event, no event counter", async () => {
        const variable = addressSpace.getOwnNamespace().addVariable({
            browseName: "V",
            dataType: "UInt32",
            organizedBy: addressSpace.rootFolder.objects,
            value: { dataType: DataType.UInt32, value: 0 }
        });
        const diagnostics = makeDiagnostics();
        const monitoredItem = new MonitoredItem({
            clientHandle: 99,
            discardOldest: true,
            itemToMonitor: { nodeId: variable.nodeId, attributeId: AttributeIds.Value },
            monitoredItemId: 99,
            queueSize: 2,
            samplingInterval: 1000,
            timestampsToReturn: TimestampsToReturn.Neither
        } as unknown as MonitoredItemOptions);
        monitoredItems.push(monitoredItem);
        monitoredItem.$subscription = { id: 99, subscriptionDiagnostics: diagnostics } as unknown as MonitoredItem["$subscription"];
        monitoredItem.setNode(variable);
        for (const value of [1, 2, 3]) {
            monitoredItem._enqueue_value(new DataValue({ value: { dataType: DataType.UInt32, value } }));
        }
        should(monitoredItem.queue.length).eql(2);
        should(monitoredItem.queue.some((n) => n instanceof EventFieldList)).eql(false);
        should(diagnostics.monitoringQueueOverflowCount).eql(1);
        should(diagnostics.eventQueueOverflowCount).eql(0);
        should((monitoredItem.queue[0] as unknown as { value: DataValue }).value.statusCode.hasOverflowBit).eql(true);
    });
});

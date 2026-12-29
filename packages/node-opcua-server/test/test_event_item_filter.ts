import { EventEmitter } from "node:events";
import type { Worker } from "node:worker_threads";
import { AddressSpace, type UAObject } from "node-opcua-address-space";
import { generateAddressSpace } from "node-opcua-address-space/nodeJS.js";
import { AttributeIds } from "node-opcua-data-model";
import { describeWithLeakDetector as describe } from "node-opcua-leak-detector";
import { resolveNodeId } from "node-opcua-nodeid";
import { nodesets } from "node-opcua-nodesets";
import { EventFilter } from "node-opcua-service-filter";
import { TimestampsToReturn } from "node-opcua-service-read";
import { MonitoringMode } from "node-opcua-service-subscription";
import { StatusCodes } from "node-opcua-status-code";
import {
    AggregateFilter,
    ContentFilter,
    ElementOperand,
    type EventFieldList,
    type EventFilterResult,
    FilterOperator,
    LiteralOperand,
    MonitoringParameters,
    SimpleAttributeOperand
} from "node-opcua-types";
import { DataType, Variant, type VariantOptions } from "node-opcua-variant";
import should from "should";

import { EventWatches } from "../source/front_threads/event_watches.js";
import { encodeStructure } from "../source/front_threads/protocol.js";
import { MonitoredItem, type MonitoredItemOptions } from "../source/index.js";

const select = (name: string) =>
    new SimpleAttributeOperand({
        attributeId: AttributeIds.Value,
        browsePath: [name],
        typeDefinitionId: resolveNodeId("BaseEventType")
    });

describe("The EventFilter of an event item", function (this: Mocha.Suite) {
    this.timeout(Math.max(this.timeout(), 20000));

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
    after(() => addressSpace.dispose());
    afterEach(() => {
        for (const monitoredItem of monitoredItems) {
            monitoredItem.terminate();
            monitoredItem.dispose();
        }
        monitoredItems.length = 0;
    });

    async function makeItem(filter: EventFilter | AggregateFilter | null): Promise<MonitoredItem> {
        const id = nextId++;
        const item = new MonitoredItem({
            clientHandle: id,
            discardOldest: true,
            filter,
            itemToMonitor: { nodeId: serverObject.nodeId, attributeId: AttributeIds.EventNotifier },
            monitoredItemId: id,
            queueSize: 100,
            samplingInterval: 0,
            timestampsToReturn: TimestampsToReturn.Neither
        } as unknown as MonitoredItemOptions);
        monitoredItems.push(item);
        item.$subscription = { id } as unknown as MonitoredItem["$subscription"];
        item.setNode(serverObject);
        item.setMonitoringMode(MonitoringMode.Reporting);
        await new Promise<void>((resolve) => setImmediate(resolve)); // the item listens on the next tick
        item.queue.length = 0;
        return item;
    }
    const raise = (text: string) =>
        serverObject.raiseEvent("BaseEventType", { message: { dataType: DataType.LocalizedText, value: { text } } });
    const received = (item: MonitoredItem) =>
        item.queue.map((n) => (n as unknown as EventFieldList).eventFields?.[0].value.text as string);
    const modify = (item: MonitoredItem, filter: EventFilter | AggregateFilter | null) =>
        item.modify(
            null,
            new MonitoringParameters({
                clientHandle: item.clientHandle,
                samplingInterval: 0,
                queueSize: 200,
                discardOldest: true,
                filter
            })
        );

    it("EIF01 - a modification that gives no filter keeps the current one", async () => {
        const filter = new EventFilter({ selectClauses: [select("Message")] });
        const item = await makeItem(filter);
        const result = modify(item, null);
        should(result.statusCode).eql(StatusCodes.Good);
        should(result.revisedQueueSize).eql(200);
        should(item.filter).equal(filter);
        raise("event 1");
        should(received(item)).eql(["event 1"]);
    });

    it("EIF02 - a modification that gives another EventFilter replaces the current one", async () => {
        const item = await makeItem(new EventFilter({ selectClauses: [select("Severity")] }));
        should(modify(item, new EventFilter({ selectClauses: [select("Message")] })).statusCode).eql(StatusCodes.Good);
        raise("event 1");
        should(received(item)).eql(["event 1"]);
    });

    it("EIF03 - a modification that gives a filter of another type changes nothing", async () => {
        const filter = new EventFilter({ selectClauses: [select("Message")] });
        const item = await makeItem(filter);
        should(modify(item, new AggregateFilter({ processingInterval: 1000 })).statusCode).eql(StatusCodes.BadFilterNotAllowed);
        should(item.filter).equal(filter);
        should(item.queueSize).eql(100);
    });

    it("EIF07 - a modification that gives an EventFilter with no select clause changes nothing", async () => {
        const filter = new EventFilter({ selectClauses: [select("Message")] });
        const item = await makeItem(filter);
        should(modify(item, new EventFilter({ selectClauses: [] })).statusCode).eql(StatusCodes.BadMonitoredItemFilterInvalid);
        should(item.filter).equal(filter);
        should(item.queueSize).eql(100);
    });

    it("EIF09 - a modification needs one valid select clause, and gives the result of each clause", async () => {
        const filter = new EventFilter({ selectClauses: [select("Message")] });
        const item = await makeItem(filter);
        const refused = modify(item, new EventFilter({ selectClauses: [select("NoSuchField")] }));
        should(refused.statusCode).eql(StatusCodes.BadMonitoredItemFilterInvalid);
        should((refused.filterResult as EventFilterResult).selectClauseResults?.map((s) => s.isGood())).eql([false]);
        should(item.filter).equal(filter);
        should(item.queueSize).eql(100);

        const accepted = modify(item, new EventFilter({ selectClauses: [select("Message"), select("NoSuchField")] }));
        should(accepted.statusCode).eql(StatusCodes.Good);
        should((accepted.filterResult as EventFilterResult).selectClauseResults?.map((s) => s.isGood())).eql([true, false]);
        should(modify(item, null).filterResult).eql(null); // no new filter, so no result
        raise("event 1");
        should(received(item)).eql(["event 1"]);
    });

    it("EIF04 - an item that cannot process an event does not keep it from the next item", async () => {
        await makeItem(new AggregateFilter({ processingInterval: 1000 })); // CreateMonitoredItems refuses this filter
        const next = await makeItem(new EventFilter({ selectClauses: [select("Message")] }));
        raise("event 1");
        raise("event 2");
        should(received(next)).eql(["event 1", "event 2"]);
    });

    it("EIF06 - an item created with no filter delivers events once a modification gives its EventFilter", async () => {
        const item = await makeItem(null);
        const next = await makeItem(new EventFilter({ selectClauses: [select("Message")] }));
        raise("event 1");
        should(received(item)).eql([]);
        should(modify(item, null).statusCode).eql(StatusCodes.Good); // still no filter
        raise("event 2");
        should(modify(item, new EventFilter({ selectClauses: [select("Message")] })).statusCode).eql(StatusCodes.Good);
        raise("event 3");
        should(received(item)).eql(["event 3"]);
        should(received(next)).eql(["event 1", "event 2", "event 3"]);
    });

    it("EIF08 - a where clause converts a field to a subtype of a built-in data type", async () => {
        const literal = (dataType: DataType, value: unknown) =>
            new LiteralOperand({ value: new Variant({ dataType, value } as VariantOptions) });
        const whereSeverity = (dataTypeName: string, expected: LiteralOperand) =>
            new EventFilter({
                selectClauses: [select("Message")],
                whereClause: new ContentFilter({
                    elements: [
                        { filterOperator: FilterOperator.Equals, filterOperands: [new ElementOperand({ index: 1 }), expected] },
                        {
                            filterOperator: FilterOperator.Cast,
                            filterOperands: [select("Severity"), literal(DataType.NodeId, resolveNodeId(dataTypeName))]
                        }
                    ]
                })
            });
        const asDuration = await makeItem(whereSeverity("Duration", literal(DataType.Double, 7)));
        const asEnumeration = await makeItem(whereSeverity("ServerState", literal(DataType.Int32, 7)));
        const asNumber = await makeItem(whereSeverity("Number", literal(DataType.Int32, 7))); // abstract: NULL
        serverObject.raiseEvent("BaseEventType", {
            message: { dataType: DataType.LocalizedText, value: { text: "event 1" } },
            severity: { dataType: DataType.UInt16, value: 7 }
        });
        should(received(asDuration)).eql(["event 1"]);
        should(received(asEnumeration)).eql(["event 1"]);
        should(received(asNumber)).eql([]);
    });

    it("EIF05 - the same for an item of a session worker", () => {
        const node = new EventEmitter();
        const watches = new EventWatches(
            { addressSpace: { findNode: () => node } } as unknown as ConstructorParameters<typeof EventWatches>[0],
            { contextOf: () => null } as unknown as ConstructorParameters<typeof EventWatches>[1]
        );
        watches.watchEvents(
            {} as Worker,
            {
                kind: "watchEvents",
                id: 1,
                nodeId: "i=2253",
                context: { session: true, securityMode: 1, roles: [] },
                token: null,
                filter: encodeStructure(new EventFilter({ selectClauses: [select("Message")] })),
                subscriptionId: 1,
                monitoredItemId: 1
            } as unknown as Parameters<EventWatches["watchEvents"]>[1]
        );
        let next = 0;
        node.on("event", () => next++);
        node.emit("event", {}); // not an event: it has no source and no field
        should(next).eql(1);
        watches.stopAll();
        should(node.listenerCount("event")).eql(1);
    });
});

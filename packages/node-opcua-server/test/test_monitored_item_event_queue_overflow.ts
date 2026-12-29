/**
 * Feature: an event monitored item tells its client that events were lost
 * ======================================================================
 *
 * Source: OPC 10000-4 5.13.1.5 and OPC 10000-5 6.4.34.
 *
 *   "If Events are lost, an Event of the type EventQueueOverflowEventType is placed in the queue.
 *    This Event is generated when the first Event is discarded on a MonitoredItem subscribing for Events.
 *    It is put into the Queue of the MonitoredItem in addition to the size of the Queue defined for this
 *    MonitoredItem without discarding any other Event. If discardOldest is set to TRUE it is put at the
 *    beginning of the queue and is never discarded, otherwise at the end."
 *
 * How to read this file
 * ---------------------
 * Each scenario is written Given / When / Then. The drawings use these symbols:
 *
 *      e1 e2 ...   an event that the client wants (here: "event 1", "event 2", ...)
 *      OV          the EventQueueOverflowEventType event that the server adds
 *      [ ]         one slot of the queue
 *      N           the queue size of the item (queueSize). A server queue holds 100 events at least.
 *
 * The path of one event through the item (the code is MonitoredItem#_on_opcua_event):
 *
 *      event raised on the node
 *             |
 *             v
 *      +----------------+   no    +------------------------+
 *      | where clause   |-------->| dropped, never counted |
 *      | accepts it?    |         +------------------------+
 *      +-------+--------+
 *              | yes
 *              v
 *      +----------------+   no    +------------------------+
 *      | queue full?    |-------->| appended               |
 *      +-------+--------+         +------------------------+
 *              | yes
 *              v
 *      +----------------------------+
 *      | discard one event          |   counter eventQueueOverflowCount + 1  (every time)
 *      | (oldest, or replace last)  |
 *      +-------+--------------------+
 *              v
 *      +----------------------------+   yes   +--------------------------------+
 *      | an OV is already queued?   |-------->| add nothing: one OV at a time  |
 *      +-------+--------------------+         +--------------------------------+
 *              | no
 *              v
 *      +----------------------------+   no    +--------------------------------+
 *      | where clause accepts OV?   |-------->| add nothing (counter counted)  |
 *      +-------+--------------------+         +--------------------------------+
 *              | yes
 *              v
 *      add the OV, in addition to the N slots
 *
 * The where clause is the one the client gave. The OV has the type EventQueueOverflowEventType, a subtype of
 * BaseEventType. A client that wants it writes OfType(BaseEventType), OfType(EventQueueOverflowEventType),
 * or has no where clause. A client that filters on its own type (OfType(PumpEventType)) does not receive it.
 */
import { AddressSpace, type UAEventType, type UAObject } from "node-opcua-address-space";
import { generateAddressSpace } from "node-opcua-address-space/nodeJS.js";
import { AttributeIds } from "node-opcua-data-model";
import { DataValue } from "node-opcua-data-value";
import { describeWithLeakDetector as describe } from "node-opcua-leak-detector";
import { coerceNodeId, resolveNodeId } from "node-opcua-nodeid";
import { nodesets } from "node-opcua-nodesets";
import { EventFilter, ofType } from "node-opcua-service-filter";
import { TimestampsToReturn } from "node-opcua-service-read";
import { MonitoringMode } from "node-opcua-service-subscription";
import {
    ContentFilter,
    ContentFilterElement,
    ElementOperand,
    EventFieldList,
    FilterOperator,
    LiteralOperand,
    MonitoringParameters,
    type SimpleAttributeOperand,
    SimpleAttributeOperand as SimpleAttributeOperandClass,
    type SubscriptionDiagnosticsDataType
} from "node-opcua-types";
import { DataType, Variant } from "node-opcua-variant";
import should from "should";

import { whereClauseAcceptsOverflowEvent } from "../source/filter/overflow_event_filter_context.js";
import { MonitoredItem, type MonitoredItemOptions } from "../source/index.js";

describe("Feature: an event monitored item tells its client that events were lost", function (this: Mocha.Suite) {
    this.timeout(Math.max(this.timeout(), 20000));

    const N = 100; // queueSize: the smallest event queue of this server
    const baseEventType = resolveNodeId("BaseEventType");
    const overflowEventType = resolveNodeId("EventQueueOverflowEventType");
    const serverObjectNodeId = coerceNodeId("ns=0;i=2253");

    let addressSpace: AddressSpace;
    let serverObject: UAObject;
    let pumpEventType: UAEventType;
    let nextId = 1;
    const monitoredItems: MonitoredItem[] = [];

    // the where clauses that a client can give (built in before(), when PumpEventType exists)
    const noWhereClause = new ContentFilter({ elements: [] });
    let onlyPumpEvents: ContentFilter;
    let anyEvent: ContentFilter;
    let pumpEventsOrOverflow: ContentFilter;

    before(async () => {
        addressSpace = AddressSpace.create();
        const namespace = addressSpace.registerNamespace("PRIVATE_NAMESPACE");
        await generateAddressSpace(addressSpace, nodesets.standard);
        serverObject = addressSpace.rootFolder.objects.server;
        // the type of the events that the client of these scenarios wants
        pumpEventType = namespace.addEventType({ browseName: "PumpEventType", subtypeOf: "BaseEventType" });

        onlyPumpEvents = new ContentFilter({ elements: [ofType(pumpEventType.nodeId)] });
        anyEvent = new ContentFilter({ elements: [ofType(baseEventType)] });
        pumpEventsOrOverflow = new ContentFilter({
            elements: [
                new ContentFilterElement({
                    filterOperator: FilterOperator.Or,
                    filterOperands: [new ElementOperand({ index: 1 }), new ElementOperand({ index: 2 })]
                }),
                ofType(pumpEventType.nodeId),
                ofType(overflowEventType)
            ]
        });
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

    // ---------------------------------------------------------------------------------------------------------
    // The vocabulary of the scenarios
    // ---------------------------------------------------------------------------------------------------------

    const select = (...browsePath: string[]): SimpleAttributeOperand =>
        new SimpleAttributeOperandClass({ attributeId: AttributeIds.Value, browsePath, typeDefinitionId: baseEventType });

    /** the fields that the client selects: field 0 is Message, field 1 is EventType, and so on */
    const selectClauses = [
        select("Message"),
        select("EventType"),
        select("SourceNode"),
        select("SourceName"),
        select("Severity"),
        select("EventId"),
        select("Time"),
        select("ReceiveTime"),
        select("NoSuchField") // a field that no event has
    ];

    interface Client {
        item: MonitoredItem;
        diagnostics: SubscriptionDiagnosticsDataType;
    }

    async function makeClient(discardOldest: boolean, filter: EventFilter, node: unknown): Promise<Client> {
        const id = nextId++;
        const diagnostics = {
            monitoringQueueOverflowCount: 0,
            eventQueueOverflowCount: 0
        } as unknown as SubscriptionDiagnosticsDataType;
        const item = new MonitoredItem({
            clientHandle: id,
            discardOldest,
            filter,
            itemToMonitor: { nodeId: serverObject.nodeId, attributeId: AttributeIds.EventNotifier },
            monitoredItemId: id,
            queueSize: N,
            samplingInterval: 0,
            timestampsToReturn: TimestampsToReturn.Neither
        } as unknown as MonitoredItemOptions);
        monitoredItems.push(item);
        item.$subscription = { id, subscriptionDiagnostics: diagnostics } as unknown as MonitoredItem["$subscription"];
        item.setNode(node as UAObject);
        item.setMonitoringMode(MonitoringMode.Reporting);
        // the item listens to the node on the next tick (see MonitoredItem#_start_sampling)
        await new Promise<void>((resolve) => setImmediate(resolve));
        item.queue.length = 0;
        return { item, diagnostics };
    }

    /** GIVEN a client that monitors the Server object for events, with a queue of N and this where clause */
    function givenAClient(options: { discardOldest: boolean; whereClause?: ContentFilter }): Promise<Client> {
        const filter = new EventFilter({ selectClauses, whereClause: options.whereClause ?? noWhereClause });
        return makeClient(options.discardOldest, filter, serverObject);
    }

    /** WHEN the pump raises the events "event from" .. "event to" (all of the type PumpEventType) */
    function whenThePumpRaises(from: number, to: number) {
        for (let i = from; i <= to; i++) {
            serverObject.raiseEvent(pumpEventType, {
                message: { dataType: DataType.LocalizedText, value: { text: `event ${i}` } }
            });
        }
    }

    /** WHEN the publish cycle takes the notifications of the item */
    function whenTheClientPublishes(client: Client) {
        return client.item.extractMonitoredItemNotifications();
    }

    // --- how the queue is shown: "OV e2..e101" ---------------------------------------------------------------

    const textOf = (n: unknown) => (n as EventFieldList).eventFields?.[0].value.text as string;
    const isOverflow = (n: unknown) => (n as EventFieldList).eventFields?.[1].value.toString() === overflowEventType.toString();

    /** THEN: the queue as a person reads it: "OV e2..e101" (a run of events is shortened) */
    function queueOf(client: Client): string {
        const parts: string[] = [];
        let run: number[] = [];
        const flush = () => {
            if (run.length === 1) parts.push(`e${run[0]}`);
            if (run.length > 1) parts.push(`e${run[0]}..e${run[run.length - 1]}`);
            run = [];
        };
        for (const notification of client.item.queue) {
            if (isOverflow(notification)) {
                flush();
                parts.push("OV");
                continue;
            }
            const n = Number(textOf(notification).replace("event ", ""));
            if (run.length > 0 && run[run.length - 1] + 1 !== n) flush();
            run.push(n);
        }
        flush();
        return parts.join(" ");
    }

    const countOfOverflowEvents = (client: Client) => client.item.queue.filter(isOverflow).length;

    // ---------------------------------------------------------------------------------------------------------
    // Scenarios
    // ---------------------------------------------------------------------------------------------------------

    describe("Rule 1 - nothing is lost, nothing is reported", () => {
        /**
         *   queue [e1 e2 e3 ................ e100]     N = 100, full but not over
         *
         *   no event is discarded, so no OV and the counter stays at 0
         */
        it("a queue that is exactly full has no overflow event", async () => {
            const client = await givenAClient({ discardOldest: true });

            whenThePumpRaises(1, N);

            should(queueOf(client)).eql(`e1..e${N}`);
            should(client.diagnostics.eventQueueOverflowCount).eql(0);
        });
    });

    describe("Rule 2 - discardOldest = true: the OV goes first, in addition to the N slots", () => {
        /**
         *   before        [e1  e2  e3  ........  e100]   (full, N = 100)
         *
         *   e101 arrives  e1 is the oldest: it is discarded
         *
         *   after     [OV][e2  e3  ........  e100 e101]
         *              ^   \_______ N = 100 _______/
         *              |
         *              the extra slot: the OV does not take the place of a client event
         */
        it("the oldest event is discarded and the OV is put at the front", async () => {
            const client = await givenAClient({ discardOldest: true });

            whenThePumpRaises(1, N + 1);

            should(queueOf(client)).eql(`OV e2..e${N + 1}`);
            should(client.item.queue.length).eql(N + 1); // N events + the OV
            should(client.diagnostics.eventQueueOverflowCount).eql(1);
        });

        /**
         *   after e101    [OV][e2  ........  e101]
         *   e102 arrives  e2 is discarded, but the OV is not: "never discarded"
         *   e103 arrives  e3 is discarded
         *
         *   after     [OV][e4  ........  e103]           one OV, never two
         *
         *   The counter counts each discarded event (3), the queue holds one OV.
         */
        it("the OV is never discarded, and a second one is not added", async () => {
            const client = await givenAClient({ discardOldest: true });

            whenThePumpRaises(1, N + 3);

            should(queueOf(client)).eql(`OV e4..e${N + 3}`);
            should(countOfOverflowEvents(client)).eql(1);
            should(client.diagnostics.eventQueueOverflowCount).eql(3);
        });
    });

    describe("Rule 3 - discardOldest = false: the OV goes last, in addition to the N slots", () => {
        /**
         *   before        [e1  e2  ........  e99  e100]   (full, N = 100)
         *
         *   e101 arrives  the queue keeps its oldest events and replaces the LAST one:
         *                 e100 is discarded, e101 takes its place
         *
         *   after         [e1  e2  ........  e99  e101][OV]
         *                  \_________ N = 100 ________/  ^
         *                                                |
         *                                                the extra slot, at the end
         */
        it("the last event is replaced and the OV is put at the end", async () => {
            const client = await givenAClient({ discardOldest: false });

            whenThePumpRaises(1, N + 1);

            should(queueOf(client)).eql(`e1..e${N - 1} e${N + 1} OV`);
            should(client.item.queue.length).eql(N + 1);
            should(client.diagnostics.eventQueueOverflowCount).eql(1);
        });

        /**
         *   e102, e103 arrive: each one replaces the last client event, in front of the OV
         *
         *   after         [e1  ........  e99  e103][OV]    the OV stays last, never replaced
         */
        it("the OV is never replaced, and a second one is not added", async () => {
            const client = await givenAClient({ discardOldest: false });

            whenThePumpRaises(1, N + 3);

            should(queueOf(client)).eql(`e1..e${N - 1} e${N + 3} OV`);
            should(countOfOverflowEvents(client)).eql(1);
            should(client.diagnostics.eventQueueOverflowCount).eql(3);
        });
    });

    describe("Rule 4 - the OV has the fields that the client selected", () => {
        /**
         *   The client selects 9 fields:   Message  EventType  SourceNode  SourceName  Severity
         *                                  EventId  Time  ReceiveTime  NoSuchField
         *
         *   The OV answers each one (OPC 10000-5 6.4.34):
         *      EventType   = EventQueueOverflowEventType
         *      SourceNode  = the Server object            SourceName = "Internal/EventQueueOverflow"
         *   and Null for a field that it does not have (NoSuchField).
         */
        it("the select clauses give the fields, and a field that the event lacks is Null", async () => {
            const client = await givenAClient({ discardOldest: true });
            const before = Date.now();

            whenThePumpRaises(1, N + 1);

            const fields = (client.item.queue[0] as EventFieldList).eventFields as Variant[];
            should(fields.length).eql(selectClauses.length);
            should(fields[0].value.text).eql("Event queue overflow");
            should(fields[1].value.toString()).eql(overflowEventType.toString());
            should(fields[2].value.toString()).eql(serverObjectNodeId.toString());
            should(fields[3].value).eql("Internal/EventQueueOverflow");
            should(fields[4].dataType).eql(DataType.UInt16);
            should(fields[5].dataType).eql(DataType.ByteString);
            should(fields[5].value.length > 0).eql(true);
            should(fields[6].dataType).eql(DataType.DateTime);
            should(fields[6].value.getTime() >= before - 1000).eql(true);
            should(fields[7].dataType).eql(DataType.DateTime);
            should(fields[8].dataType).eql(DataType.Null);
        });
    });

    describe("Rule 5 - the where clause of the client applies to the OV, as to any event", () => {
        /**
         *   The client wants pump events only:   where  OfType(PumpEventType)
         *
         *   an OV is not a PumpEventType   ==>  the client does not receive it
         *
         *      before        [e1 ........ e100]
         *      e101 arrives  e1 is discarded            counter + 1  (the loss is still counted)
         *      after         [e2 ........ e101]         no OV: this client did not ask for it
         *
         *   So a client that filters on its own type never gets an event type that it does not know.
         */
        it("a client that filters on its own type does not receive the OV", async () => {
            const client = await givenAClient({ discardOldest: true, whereClause: onlyPumpEvents });

            whenThePumpRaises(1, N + 1);

            should(queueOf(client)).eql(`e2..e${N + 1}`);
            should(countOfOverflowEvents(client)).eql(0);
            should(client.diagnostics.eventQueueOverflowCount).eql(1);
        });

        /**
         *   The client wants any event:   where  OfType(BaseEventType)
         *   An OV is a subtype of BaseEventType   ==>  the client receives it
         *
         *      after         [OV][e2 ........ e101]
         */
        it("a client that filters on BaseEventType receives the OV", async () => {
            const client = await givenAClient({ discardOldest: true, whereClause: anyEvent });

            whenThePumpRaises(1, N + 1);

            should(queueOf(client)).eql(`OV e2..e${N + 1}`);
        });

        /**
         *   The client names the OV on purpose:   where  OfType(PumpEventType) OR OfType(EventQueueOverflowEventType)
         *   This is how a client opts in. It always has room for it: the OV is in addition to the N slots.
         *
         *      after         [OV][e2 ........ e101]
         */
        it("a client that names the overflow type in its where clause receives it", async () => {
            const client = await givenAClient({ discardOldest: true, whereClause: pumpEventsOrOverflow });

            whenThePumpRaises(1, N + 1);

            should(queueOf(client)).eql(`OV e2..e${N + 1}`);
        });

        /**
         *   The client excludes some events by a field that the OV does not have:   where  NOT (AckedState/Id = true)
         *   The OV is not one of the events that it excludes   ==>  the client receives it
         *
         *   The opposite clause:   where  AckedState/Id = true   selects events by this field   ==>  no OV
         */
        it("a field that the OV does not have excludes the OV, unless the client negates the test", () => {
            const isAcked = new ContentFilterElement({
                filterOperator: FilterOperator.Equals,
                filterOperands: [
                    select("AckedState", "Id"),
                    new LiteralOperand({ value: new Variant({ dataType: DataType.Boolean, value: true }) })
                ]
            });
            const not = new ContentFilterElement({
                filterOperator: FilterOperator.Not,
                filterOperands: [new ElementOperand({ index: 1 })]
            });
            should(whereClauseAcceptsOverflowEvent(new ContentFilter({ elements: [not, isAcked] }))).eql(true);
            should(whereClauseAcceptsOverflowEvent(new ContentFilter({ elements: [isAcked] }))).eql(false);
        });

        /**
         *   A client with no where clause asked for every event, so it receives the OV
         *   (the Rule 2 scenario, repeated here for the contrast with the clients above).
         */
        it("a client with no where clause receives the OV", async () => {
            const client = await givenAClient({ discardOldest: true, whereClause: noWhereClause });

            whenThePumpRaises(1, N + 1);

            should(queueOf(client)).eql(`OV e2..e${N + 1}`);
        });

        /**
         *   The client changes its filter while it is connected (ModifyMonitoredItems):
         *
         *      1. filter OfType(PumpEventType)   overflow      -->  no OV   (the answer is kept for this filter)
         *      2. the client publishes, the queue is empty
         *      3. filter OfType(BaseEventType)   overflow      -->  an OV   (a new filter: the answer is computed again)
         */
        it("a new filter gets a new answer", async () => {
            const client = await givenAClient({ discardOldest: true, whereClause: onlyPumpEvents });
            whenThePumpRaises(1, N + 1);
            should(countOfOverflowEvents(client)).eql(0);
            whenTheClientPublishes(client);

            client.item.modify(
                TimestampsToReturn.Neither,
                new MonitoringParameters({
                    clientHandle: client.item.clientHandle,
                    samplingInterval: 0,
                    queueSize: N,
                    discardOldest: true,
                    filter: new EventFilter({ selectClauses, whereClause: anyEvent })
                })
            );
            whenThePumpRaises(1000, 1000 + N);

            should(queueOf(client)).eql(`OV e1001..e${1000 + N}`);
        });
    });

    describe("Rule 6 - one OV for each loss, not one for each discarded event", () => {
        /**
         *   1. e1..e101 raised          [OV][e2 ... e101]       the OV is queued
         *   2. the client publishes     [ ]                     the client took the OV and the events
         *   3. e1000..e1100 raised      [OV][e1001 ... e1100]   a new loss: a new OV
         *
         *   Between 1 and 2 the OV waited in the queue, so no other one was added (Rule 2).
         *   After 2 nothing waits, so the next loss makes a new OV.
         */
        it("after the client has taken the OV, the next loss makes a new one", async () => {
            const client = await givenAClient({ discardOldest: true });
            whenThePumpRaises(1, N + 1);

            const published = whenTheClientPublishes(client);

            should(published.length).eql(N + 1);
            should(client.item.queue.length).eql(0);

            whenThePumpRaises(1000, 1000 + N);

            should(queueOf(client)).eql(`OV e1001..e${1000 + N}`);
            should(client.diagnostics.eventQueueOverflowCount).eql(2);
        });
    });

    describe("Rule 7 - a node that filters its events in another thread (front threads)", () => {
        /**
         *   Normal node                          Node of the front threads
         *   -----------                          -------------------------
         *   node --event--> item filters         other thread filters --fields--> item queues
         *                   the where clause     (the item sees finished field lists)
         *
         *   The item has no address space for such a node, but it still knows the OV: it builds
         *   the fields of the select clauses itself, and applies the where clause with the same rules.
         */
        function aRemoteNode() {
            let push: (fields: Variant[]) => void = () => {};
            const node = {
                nodeId: serverObject.nodeId,
                nodeClass: serverObject.nodeClass,
                browseName: serverObject.browseName,
                on: () => node,
                removeListener: () => node,
                subscribeEvents: (_filter: EventFilter, _context: unknown, onFields: (fields: Variant[]) => void) => {
                    push = onFields;
                    return () => {};
                }
            };
            // a field list as the other thread sends it: the message and the EventType (a PumpEventType), the rest is empty
            const raise = (i: number) =>
                push(
                    selectClauses.map((_clause, k) => {
                        if (k === 0) return new Variant({ dataType: DataType.LocalizedText, value: { text: `event ${i}` } });
                        if (k === 1) return new Variant({ dataType: DataType.NodeId, value: pumpEventType.nodeId });
                        return new Variant();
                    })
                );
            return { node, raise };
        }

        it("the OV is made from the select clauses, when the where clause accepts it", async () => {
            const remote = aRemoteNode();
            const client = await makeClient(true, new EventFilter({ selectClauses, whereClause: anyEvent }), remote.node);

            for (let i = 1; i <= N + 1; i++) remote.raise(i);

            should(queueOf(client)).eql(`OV e2..e${N + 1}`);
            const fields = (client.item.queue[0] as EventFieldList).eventFields as Variant[];
            should(fields[0].value.text).eql("Event queue overflow");
            should(fields[1].value.toString()).eql(overflowEventType.toString());
            should(fields[2].value.toString()).eql(serverObjectNodeId.toString());
            should(fields[3].value).eql("Internal/EventQueueOverflow");
            should(fields[8].dataType).eql(DataType.Null);
        });

        it("the OV is not made when the where clause rejects it", async () => {
            const remote = aRemoteNode();
            const client = await makeClient(true, new EventFilter({ selectClauses, whereClause: onlyPumpEvents }), remote.node);

            for (let i = 1; i <= N + 1; i++) remote.raise(i);

            should(queueOf(client)).eql(`e2..e${N + 1}`);
            should(client.diagnostics.eventQueueOverflowCount).eql(1);
        });
    });

    describe("Rule 8 - a data change monitored item is not changed", () => {
        /**
         *   Data change item, queueSize = 2, discardOldest = true:
         *
         *      v1 arrives   [v1]
         *      v2 arrives   [v1 v2]
         *      v3 arrives   [v2 v3]     v1 is discarded, the next value (v2) gets the Overflow bit
         *
         *   No OV (that is for events), only the data counter monitoringQueueOverflowCount grows.
         */
        it("a data change item keeps the overflow bit and gets no OV", () => {
            const variable = addressSpace.getOwnNamespace().addVariable({
                browseName: "V",
                dataType: "UInt32",
                organizedBy: addressSpace.rootFolder.objects,
                value: { dataType: DataType.UInt32, value: 0 }
            });
            const diagnostics = {
                monitoringQueueOverflowCount: 0,
                eventQueueOverflowCount: 0
            } as unknown as SubscriptionDiagnosticsDataType;
            const item = new MonitoredItem({
                clientHandle: 99,
                discardOldest: true,
                itemToMonitor: { nodeId: variable.nodeId, attributeId: AttributeIds.Value },
                monitoredItemId: 99,
                queueSize: 2,
                samplingInterval: 1000,
                timestampsToReturn: TimestampsToReturn.Neither
            } as unknown as MonitoredItemOptions);
            monitoredItems.push(item);
            item.$subscription = { id: 99, subscriptionDiagnostics: diagnostics } as unknown as MonitoredItem["$subscription"];
            item.setNode(variable);

            for (const value of [1, 2, 3]) {
                item._enqueue_value(new DataValue({ value: { dataType: DataType.UInt32, value } }));
            }

            should(item.queue.length).eql(2);
            should(item.queue.some((n) => n instanceof EventFieldList)).eql(false);
            should((item.queue[0] as unknown as { value: DataValue }).value.statusCode.hasOverflowBit).eql(true);
            should(diagnostics.monitoringQueueOverflowCount).eql(1);
            should(diagnostics.eventQueueOverflowCount).eql(0);
        });
    });
});

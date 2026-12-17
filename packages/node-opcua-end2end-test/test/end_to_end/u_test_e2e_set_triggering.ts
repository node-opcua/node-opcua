import {
    type AddressSpace,
    AttributeIds,
    type ClientMonitoredItem,
    type ClientSession,
    type ClientSessionRawSubscriptionService,
    type ClientSidePublishEngine,
    ClientSubscription,
    coerceNodeId,
    DataChangeFilter,
    type DataChangeNotification,
    DataChangeTrigger,
    DataType,
    DeadbandType,
    type ExtensionObject,
    type MonitoredItemNotification,
    MonitoringMode,
    type MonitoringParametersOptions,
    type Namespace,
    type NodeIdLike,
    type NotificationMessage,
    OPCUAClient,
    ServiceFault,
    type SetTriggeringRequestOptions,
    type StatusCode,
    StatusCodes,
    TimestampsToReturn,
    type UAVariable
} from "node-opcua";
import { checkDebugFlag, make_debugLog } from "node-opcua-debug";
import { describeWithLeakDetector as describe } from "node-opcua-leak-detector";
import should from "should";
import sinon from "sinon";
import type { UmbrellaTestContext } from "./_helper_umbrella.js";

const debugLog = make_debugLog("TEST");
const doDebug = checkDebugFlag("TEST");

async function pause(delay: number): Promise<void> {
    await new Promise((resolve) => setTimeout(resolve, delay));
}

interface ClientSidePublishEnginePrivate extends ClientSidePublishEngine {
    internalSendPublishRequest(): void;
    suspend(suspend: boolean): void;
}
interface SessionWithPublishEngine extends ClientSession {
    getPublishEngine(): ClientSidePublishEnginePrivate;
}
function getInternalPublishEngine(session: ClientSession): ClientSidePublishEnginePrivate {
    const s: ClientSidePublishEnginePrivate = (session as SessionWithPublishEngine).getPublishEngine();
    return s;
}

interface ErrorWithServiceFaultResponse extends Error {
    response?: ServiceFault;
}

export function t(test: UmbrellaTestContext) {
    async function createSession() {
        const client = OPCUAClient.create({
            keepSessionAlive: true,
            keepAliveInterval: 1000
        });
        const endpointUrl = test.endpointUrl!;
        await client.connect(endpointUrl);
        const session = await client.createSession();

        const publishEngine = getInternalPublishEngine(session);
        publishEngine.timeoutHint = 100000000; // for debugging with ease !
        // make sure we control how PublishRequest are send
        publishEngine.suspend(true);

        // create a subscriptions
        const subscription = ClientSubscription.create(session, {
            publishingEnabled: true,
            requestedLifetimeCount: 20,
            requestedMaxKeepAliveCount: 3,
            requestedPublishingInterval: 100
        });

        return { client, session, subscription, publishEngine };
    }
    interface Connection {
        client: OPCUAClient;
        session: ClientSession;
        subscription: ClientSubscription;
        publishEngine: ClientSidePublishEnginePrivate;
    }
    let s: Connection;
    async function waitForRawNotifications(): Promise<(ExtensionObject | null)[]> {
        const { publishEngine, subscription } = s;
        publishEngine.internalSendPublishRequest();
        return await new Promise((resolve: (result: (ExtensionObject | null)[]) => void) => {
            // wait for fist notification
            subscription.once("raw_notification", (notificationMessage: NotificationMessage) => {
                debugLog("got notification message ", notificationMessage.toString());
                resolve(notificationMessage.notificationData ?? []);
            });
        });
    }
    async function _waitForNotificationsValues(): Promise<{ value: number; statusCode: StatusCode }[]> {
        while (true) {
            const notificationData1 = await waitForRawNotifications();
            if (notificationData1.length > 0) {
                const dcn = notificationData1[0] as DataChangeNotification;
                const r =
                    dcn.monitoredItems?.map((item: MonitoredItemNotification) => ({
                        statusCode: item.value.statusCode,
                        value: item.value.value.value
                    })) ?? [];
                return r;
            }
            debugLog(" ------- skipping empty publish response");
            return [];
        }
    }
    async function incrementValue(nodeId: NodeIdLike) {
        const { session } = s;
        const dataValue = await session.read({ nodeId, attributeId: AttributeIds.Value });

        dataValue.value.value += 1;

        {
            const statusCode = await session.write({
                attributeId: AttributeIds.Value,
                nodeId,
                value: dataValue
            });
            statusCode.should.eql(StatusCodes.Good);
        }
    }
    async function waitUntilKeepAlive(publishEngine: ClientSidePublishEngine, subscription: ClientSubscription) {
        publishEngine.internalSendPublishRequest();
        publishEngine.internalSendPublishRequest();
        publishEngine.internalSendPublishRequest();
        // wait until next keep alive
        await new Promise<void>((resolve) => {
            subscription.once("keepalive", () => resolve());
        });
    }

    /**
     * The client handles reported across every notification the spy has seen, in order.
     *
     * A burst of writes is not guaranteed to land in a single publishing cycle: the
     * server may report it as one DataChangeNotification or as several, and an extra
     * keep-alive may sit between them. What the triggering rules say is *which* items
     * get reported, so that is what these tests assert on, rather than on how many
     * messages carried them.
     */
    function reportedClientHandles(spy: sinon.SinonSpy): number[] {
        const handles: number[] = [];
        for (const call of spy.getCalls()) {
            const notification = call.args[0] as NotificationMessage;
            doDebug && console.log(notification.toString());
            const dataChange = notification.notificationData?.[0] as DataChangeNotification | undefined;
            for (const item of dataChange?.monitoredItems ?? []) {
                handles.push(item.clientHandle);
            }
        }
        return handles;
    }

    const valueTriggeringNodeId = "ns=1;s=ValueTriggering";
    const linkedValue1NodeId = "ns=1;s=LinkedValue1";
    const linkedValue2NodeId = "ns=1;s=LinkedValue2";

    describe("SetTriggering", function (this: Mocha.Suite) {
        this.timeout(Math.max(200000, this.timeout()));

        before(() => {
            const addressSpace = test.server!.engine.addressSpace as AddressSpace;
            const namespace = test.server!.engine.addressSpace!.getOwnNamespace() as Namespace;

            const n = namespace.addAnalogDataItem({
                browseName: "ValueTriggering",
                componentOf: addressSpace.rootFolder.objects.server,
                dataType: "Double",
                engineeringUnitsRange: { low: -100, high: 200 },
                nodeId: "s=ValueTriggering",
                // incrementValue writes the read-back DataValue, SourceTimestamp included (OPC 10000-3)
                accessLevel: "CurrentRead | CurrentWrite | StatusWrite | TimestampWrite",
                userAccessLevel: "CurrentRead | CurrentWrite | StatusWrite | TimestampWrite"
            });
            valueTriggeringNodeId.should.eql(n.nodeId.toString());

            const n2 = namespace.addVariable({
                browseName: "LinkedValue1",
                componentOf: addressSpace.rootFolder.objects.server,
                dataType: "Double",
                nodeId: "s=LinkedValue1",
                accessLevel: "CurrentRead | CurrentWrite | StatusWrite | TimestampWrite",
                userAccessLevel: "CurrentRead | CurrentWrite | StatusWrite | TimestampWrite"
            });
            linkedValue1NodeId.should.eql(n2.nodeId.toString());

            const n3 = namespace.addVariable({
                browseName: "LinkedValue2",
                componentOf: addressSpace.rootFolder.objects.server,
                dataType: "Double",
                nodeId: "s=LinkedValue2",
                accessLevel: "CurrentRead | CurrentWrite | StatusWrite | TimestampWrite",
                userAccessLevel: "CurrentRead | CurrentWrite | StatusWrite | TimestampWrite"
            });
            linkedValue2NodeId.should.eql(n3.nodeId.toString());
        });
        beforeEach(async () => {
            const addressSpace = test.server!.engine.addressSpace as AddressSpace;
            const n = addressSpace.findNode(valueTriggeringNodeId)! as UAVariable;
            n.setValueFromSource({ dataType: DataType.Double, value: 1 }, StatusCodes.Good);

            const n2 = addressSpace.findNode(linkedValue1NodeId)! as UAVariable;
            n2.setValueFromSource({ dataType: DataType.Double, value: 1000 }, StatusCodes.Good);

            const n3 = addressSpace.findNode(linkedValue2NodeId)! as UAVariable;
            n3.setValueFromSource({ dataType: DataType.Double, value: 2000 }, StatusCodes.Good);

            s = await createSession();
        });
        afterEach(async () => {
            await s.subscription.terminate();
            await s.session.close();
            await s.client.disconnect();
        });

        const changeSpy = sinon.spy();
        async function createMonitoredItem(nodeId: NodeIdLike, monitoringMode: MonitoringMode): Promise<ClientMonitoredItem> {
            const { subscription } = s as Connection;

            const readValue = {
                attributeId: AttributeIds.Value,
                nodeId
            };
            const requestedParameters: MonitoringParametersOptions = {
                discardOldest: true,
                queueSize: 1,
                samplingInterval: 10
            };
            const monitoredItem = await subscription.monitor(
                readValue,
                requestedParameters,
                TimestampsToReturn.Both,
                monitoringMode
            );

            if (monitoringMode === MonitoringMode.Reporting) {
                await new Promise<void>((resolve) => {
                    // wait for fist notification
                    monitoredItem.once("changed", (dataValue) => {
                        debugLog("got initial value !!! ", dataValue.value.value);
                        resolve();
                    });
                    s.publishEngine.internalSendPublishRequest();
                });
            } else {
                s.publishEngine.internalSendPublishRequest();
            }
            monitoredItem.on("changed", changeSpy);
            return monitoredItem;
        }

        it("SetTriggering-1 it should return BadNothingToDo if both linksToAdd and linksToRemove are empty", async () => {
            const { subscription } = s;
            const t = await createMonitoredItem(valueTriggeringNodeId, MonitoringMode.Reporting);
            const _l1 = await createMonitoredItem(linkedValue1NodeId, MonitoringMode.Sampling);
            const _l2 = await createMonitoredItem(linkedValue2NodeId, MonitoringMode.Sampling);

            let _err!: Error;

            try {
                const result = await subscription.setTriggering(t, [], []);
                console.log(result.toString());
            } catch (err) {
                _err = err as Error;
            }
            should.exist(_err, "expecting a ServiceFault exception");
            const response = (_err as ErrorWithServiceFaultResponse).response!;
            response.should.be.instanceOf(ServiceFault);
            response.responseHeader.serviceResult.should.eql(StatusCodes.BadNothingToDo);

            /*
             */
        });
        it("SetTriggering-2 it should return BadNothingToDo if both linksToAdd and linksToRemove are empty", async () => {
            const { session, subscription } = s;
            const t = await createMonitoredItem(valueTriggeringNodeId, MonitoringMode.Reporting);

            let _err!: Error;

            try {
                const request: SetTriggeringRequestOptions = {
                    linksToAdd: [0xdeadbeef],
                    linksToRemove: [0xc0cac01a],
                    subscriptionId: subscription.subscriptionId,
                    triggeringItemId: t.monitoredItemId
                };
                const session2 = session as unknown as ClientSessionRawSubscriptionService;
                const result = await session2.setTriggering(request);
                should(result.removeResults?.length).eql(1);
                should(result.addResults?.length).eql(1);
                should(result.removeResults?.[0]).eql(StatusCodes.BadMonitoredItemIdInvalid);
                should(result.addResults?.[0]).eql(StatusCodes.BadMonitoredItemIdInvalid);
                result.responseHeader.serviceResult.should.eql(StatusCodes.Good);
                // console.log(result.toString());
            } catch (err) {
                console.log(err);
                _err = err as Error;
            }
            should.not.exist(_err, "not expecting any an exception");
        });

        it("SetTriggering-3 it should return BadNothingToDo if both linksToAdd and linksToRemove are empty", async () => {
            const { subscription, publishEngine } = s;
            const t = await createMonitoredItem(valueTriggeringNodeId, MonitoringMode.Reporting);
            const l1 = await createMonitoredItem(linkedValue1NodeId, MonitoringMode.Sampling);
            const l2 = await createMonitoredItem(linkedValue2NodeId, MonitoringMode.Sampling);

            const raw_notification_spy = sinon.spy();
            subscription.on("raw_notification", raw_notification_spy);
            raw_notification_spy.resetHistory();
            await incrementValue(valueTriggeringNodeId);

            await waitUntilKeepAlive(publishEngine, subscription);

            reportedClientHandles(raw_notification_spy).should.eql(
                [t.monitoringParameters.clientHandle],
                "the reporting item is reported on its own"
            );

            raw_notification_spy.resetHistory();
            await incrementValue(linkedValue1NodeId);
            await incrementValue(linkedValue2NodeId);
            await incrementValue(valueTriggeringNodeId);

            await pause(100);

            // wait until next keep alive
            await waitUntilKeepAlive(publishEngine, subscription);

            reportedClientHandles(raw_notification_spy).should.eql(
                [t.monitoringParameters.clientHandle],
                "without triggering, only the reporting item is reported"
            );
            // ------------------------------ Now create triggering

            await subscription.setTriggering(t, [l1, l2], null);

            // ------------------------------ verify that triggers now happen
            raw_notification_spy.resetHistory();
            await incrementValue(linkedValue1NodeId);
            await incrementValue(linkedValue2NodeId);
            await incrementValue(valueTriggeringNodeId);

            await pause(50);
            // wait until next keep alive
            await waitUntilKeepAlive(publishEngine, subscription);

            reportedClientHandles(raw_notification_spy).should.eql(
                [t.monitoringParameters.clientHandle, l1.monitoringParameters.clientHandle, l2.monitoringParameters.clientHandle],
                "the triggering item and both linked items are reported"
            );

            /// ------------------------- Do it again
            raw_notification_spy.resetHistory();
            await incrementValue(linkedValue1NodeId);
            await incrementValue(linkedValue2NodeId);
            await incrementValue(valueTriggeringNodeId);

            await pause(50);
            // wait until next keep alive
            await waitUntilKeepAlive(publishEngine, subscription);

            reportedClientHandles(raw_notification_spy).should.eql(
                [t.monitoringParameters.clientHandle, l1.monitoringParameters.clientHandle, l2.monitoringParameters.clientHandle],
                "the triggering item and both linked items are reported"
            );

            // --------------------------- Now remove one element
            await subscription.setTriggering(t, [], [l1]);
            // ------------------------------ verify that triggers now happen
            raw_notification_spy.resetHistory();
            await incrementValue(linkedValue1NodeId);
            await incrementValue(linkedValue2NodeId);
            await incrementValue(valueTriggeringNodeId);

            await pause(50);
            // wait until next keep alive
            await waitUntilKeepAlive(publishEngine, subscription);

            reportedClientHandles(raw_notification_spy).should.eql(
                [t.monitoringParameters.clientHandle, l2.monitoringParameters.clientHandle],
                "the unlinked item is no longer triggered"
            );
        });
        it("SetTriggering-4: Deadband testing of Linked items.", async () => {
            // note: based on 020.js in CTT ( set)
            const { session, subscription, publishEngine } = s;

            const raw_notification_spy = sinon.spy();
            subscription.on("raw_notification", raw_notification_spy);

            const namespaceArray = await session.readNamespaceArray();
            const simulationNamespaceIndex = namespaceArray.indexOf("urn://node-opcua-simulator");
            console.log("simulationNamespaceIndex = ", simulationNamespaceIndex);

            const triggerNodeId = coerceNodeId(`ns=${simulationNamespaceIndex};s=Static_Scalar_UInt16`);
            const linkedNodeId1 = coerceNodeId(`ns=${simulationNamespaceIndex};s=Static_Scalar_Byte`);
            const linkedNodeId2 = coerceNodeId(`ns=${simulationNamespaceIndex};s=Static_Scalar_Float`);

            // create monitored items
            let m1: ClientMonitoredItem;
            let l1: ClientMonitoredItem;
            let l2: ClientMonitoredItem;
            m1 = await subscription.monitor(
                {
                    nodeId: triggerNodeId,
                    attributeId: 13
                },
                {
                    discardOldest: true,
                    queueSize: 1,
                    samplingInterval: 0,
                    filter: null
                },
                TimestampsToReturn.Both,
                MonitoringMode.Reporting
            );
            l1 = await subscription.monitor(
                {
                    nodeId: linkedNodeId1,
                    attributeId: 13
                },
                {
                    discardOldest: true,
                    queueSize: 1,
                    samplingInterval: 0,
                    filter: new DataChangeFilter({
                        deadbandType: DeadbandType.Absolute,
                        deadbandValue: 5,
                        trigger: DataChangeTrigger.StatusValue
                    })
                },
                TimestampsToReturn.Both,
                MonitoringMode.Sampling
            );
            l2 = await subscription.monitor(
                {
                    nodeId: linkedNodeId2,
                    attributeId: 13
                },
                {
                    discardOldest: true,
                    queueSize: 1,
                    samplingInterval: 0,
                    filter: new DataChangeFilter({
                        deadbandType: DeadbandType.Absolute,
                        deadbandValue: 0.5,
                        trigger: DataChangeTrigger.StatusValue
                    })
                },
                TimestampsToReturn.Both,
                MonitoringMode.Sampling
            );

            let m1Value = 100;
            let l1Value = 100;
            let l2Value = 100;
            // write initial values
            {
                const statusCodes = await session.write([
                    {
                        nodeId: triggerNodeId,
                        attributeId: AttributeIds.Value,
                        value: { value: { dataType: DataType.UInt16, value: m1Value } }
                    },
                    {
                        nodeId: linkedNodeId1,
                        attributeId: AttributeIds.Value,
                        value: { value: { dataType: DataType.Byte, value: l1Value } }
                    },
                    {
                        nodeId: linkedNodeId2,
                        attributeId: AttributeIds.Value,
                        value: { value: { dataType: DataType.Float, value: l2Value } }
                    }
                ]);
                statusCodes.should.eql([StatusCodes.Good, StatusCodes.Good, StatusCodes.Good]);
            }

            // setLinks
            const result = await subscription.setTriggering(m1, [l1, l2], []);
            should(result.addResults).eql([StatusCodes.Good, StatusCodes.Good]);

            await waitUntilKeepAlive(publishEngine, subscription);
            raw_notification_spy.resetHistory();

            m1Value += 1;
            {
                const _statusCodes = await session.write([
                    {
                        nodeId: triggerNodeId,
                        attributeId: AttributeIds.Value,
                        value: { value: { dataType: DataType.UInt16, value: m1Value } }
                    }
                ]);
            }

            await waitUntilKeepAlive(publishEngine, subscription);
            raw_notification_spy.callCount.should.eql(2, "must  have received a changed notification and one empty notif");
            {
                const notification = raw_notification_spy.getCall(0).args[0] as NotificationMessage;
                doDebug && console.log(notification.toString());

                const notificationData0 = notification.notificationData?.[0] as DataChangeNotification | undefined;
                if (!notificationData0?.monitoredItems) {
                    throw new Error("expecting monitoredItems in notification");
                }
                const monitoredItems = notificationData0.monitoredItems;

                monitoredItems.length.should.eql(3);

                monitoredItems[0].clientHandle.should.eql(m1.monitoringParameters.clientHandle);
                monitoredItems[1].clientHandle.should.eql(l1.monitoringParameters.clientHandle);
                monitoredItems[2].clientHandle.should.eql(l2.monitoringParameters.clientHandle);
            }

            const deadbandValuesInt = [0, 6, 7, 6, 20];
            const deadbandValuesFloat = [0.0, 0.6, 0.5, 0.6, 1.5];
            const successes = [true, true, false, false, true];

            for (let i = 0; i < deadbandValuesInt.length; i++) {
                // console.log("############################################### =>", i);
                raw_notification_spy.resetHistory();

                m1Value += 1;
                l1Value = deadbandValuesInt[i];
                l2Value = deadbandValuesFloat[i];
                await session.write([
                    {
                        nodeId: triggerNodeId,
                        attributeId: AttributeIds.Value,
                        value: { value: { dataType: DataType.UInt16, value: m1Value } }
                    },
                    {
                        nodeId: linkedNodeId1,
                        attributeId: AttributeIds.Value,
                        value: { value: { dataType: DataType.Byte, value: l1Value } }
                    },
                    {
                        nodeId: linkedNodeId2,
                        attributeId: AttributeIds.Value,
                        value: { value: { dataType: DataType.Float, value: l2Value } }
                    }
                ]);
                const dataValuesVerif = await session.read([
                    {
                        nodeId: triggerNodeId,
                        attributeId: AttributeIds.Value
                    },
                    {
                        nodeId: linkedNodeId1,
                        attributeId: AttributeIds.Value
                    },
                    {
                        nodeId: linkedNodeId2,
                        attributeId: AttributeIds.Value
                    }
                ]);
                dataValuesVerif[0].value.value.should.eql(m1Value);
                dataValuesVerif[1].value.value.should.eql(l1Value);
                Math.abs(dataValuesVerif[2].value.value - l2Value).should.be.lessThan(1e-6);

                await pause(10);
                await waitUntilKeepAlive(publishEngine, subscription);

                const notification = raw_notification_spy.getCall(0).args[0] as NotificationMessage;
                doDebug && console.log(notification.toString());

                const notificationData0 = notification.notificationData?.[0] as DataChangeNotification | undefined;
                if (!notificationData0?.monitoredItems) {
                    throw new Error("expecting monitoredItems in notification");
                }
                const monitoredItems = notificationData0.monitoredItems;

                if (successes[i]) {
                    monitoredItems.length.should.eql(3);

                    monitoredItems[0].clientHandle.should.eql(m1.monitoringParameters.clientHandle);
                    monitoredItems[1].clientHandle.should.eql(l1.monitoringParameters.clientHandle);
                    monitoredItems[2].clientHandle.should.eql(l2.monitoringParameters.clientHandle);
                } else {
                    monitoredItems.length.should.eql(1);
                    monitoredItems[0].clientHandle.should.eql(m1.monitoringParameters.clientHandle);
                }
            }
        });
    });
}

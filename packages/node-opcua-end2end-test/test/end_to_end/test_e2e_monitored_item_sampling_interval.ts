import {
    AttributeIds,
    type ClientSessionRawSubscriptionService,
    CreateMonitoredItemsRequest,
    MessageSecurityMode,
    ModifyMonitoredItemsRequest,
    type ModifyMonitoredItemsResponse,
    MonitoringMode,
    nodesets,
    OPCUACertificateManager,
    OPCUAClient,
    OPCUAServer,
    SecurityPolicy,
    TimestampsToReturn
} from "node-opcua";
import { describeWithLeakDetector as describe } from "node-opcua-leak-detector";
import should from "should";
import "mocha";
import fs from "node:fs";
import { scratch } from "../../test_helpers/paths.js";

const port = 2662;

// A client-supplied samplingInterval is a Double, so NaN and +Infinity reach the
// server. OPC 10000-4 5.12.1.2 asks the server to revise an illegal value of a
// revisable parameter, not to reject it. Before the fix a non-finite value reached
// an assert; the throw escaped an un-awaited call and stopped the whole process.
describe("monitored item with a non-finite samplingInterval", function (this: Mocha.Suite) {
    this.timeout(60 * 1000);

    const tmpFolder = scratch("tmp_mi_sampling_interval");
    let server: OPCUAServer;
    let serverCertificateManager: OPCUACertificateManager;
    let clientCertificateManager: OPCUACertificateManager;

    before(async () => {
        fs.rmSync(tmpFolder, { recursive: true, force: true });
        fs.mkdirSync(tmpFolder, { recursive: true });
        serverCertificateManager = new OPCUACertificateManager({
            rootFolder: `${tmpFolder}/server-pki`,
            automaticallyAcceptUnknownCertificate: true
        });
        clientCertificateManager = new OPCUACertificateManager({
            rootFolder: `${tmpFolder}/client-pki`,
            automaticallyAcceptUnknownCertificate: true
        });
        server = new OPCUAServer({
            port,
            nodeset_filename: [nodesets.standard],
            serverCertificateManager
        });
        await server.initialize();
        await server.start();
    });
    after(async () => {
        await server.shutdown();
        serverCertificateManager.dispose();
        clientCertificateManager.dispose();
    });

    function makeClient() {
        return OPCUAClient.create({
            clientCertificateManager,
            connectionStrategy: { maxRetry: 0 },
            endpointMustExist: false,
            securityMode: MessageSecurityMode.None,
            securityPolicy: SecurityPolicy.None
        });
    }

    const nodeId = "i=2258"; // Server_ServerStatus_CurrentTime, a Value node on every server

    it("SI-1 CreateMonitoredItems with samplingInterval NaN is revised to a finite value, and the server stays up", async () => {
        const client = makeClient();
        await client.connect(`opc.tcp://localhost:${port}`);
        try {
            const session = await client.createSession();
            const raw = session as unknown as ClientSessionRawSubscriptionService;
            const sub = await session.createSubscription2({
                requestedPublishingInterval: 200,
                requestedLifetimeCount: 60,
                requestedMaxKeepAliveCount: 10,
                maxNotificationsPerPublish: 10,
                publishingEnabled: true,
                priority: 1
            });
            const resp = await raw.createMonitoredItems(
                new CreateMonitoredItemsRequest({
                    subscriptionId: sub.subscriptionId,
                    timestampsToReturn: TimestampsToReturn.Both,
                    itemsToCreate: [
                        {
                            itemToMonitor: { nodeId, attributeId: AttributeIds.Value },
                            monitoringMode: MonitoringMode.Reporting,
                            requestedParameters: { clientHandle: 1, samplingInterval: -1, queueSize: 10, discardOldest: true }
                        },
                        {
                            itemToMonitor: { nodeId, attributeId: AttributeIds.Value },
                            monitoringMode: MonitoringMode.Reporting,
                            requestedParameters: { clientHandle: 2, samplingInterval: NaN, queueSize: 10, discardOldest: true }
                        }
                    ]
                })
            );
            should(resp.results?.[0]?.statusCode.isGood()).eql(true);
            should(resp.results?.[1]?.statusCode.isGood()).eql(true);
            // NaN is revised exactly as -1 (the subscription's publishing interval)
            should(Number.isFinite(resp.results?.[0]?.revisedSamplingInterval)).eql(true);
            should(resp.results?.[1]?.revisedSamplingInterval).eql(resp.results?.[0]?.revisedSamplingInterval);

            // the server still answers afterwards
            const dataValue = await session.read({ nodeId, attributeId: AttributeIds.Value });
            should(dataValue.statusCode.isGood()).eql(true);
            await session.close();
        } finally {
            await client.disconnect();
        }
    });

    it("SI-2 ModifyMonitoredItems with samplingInterval NaN is revised to a finite value, and the server stays up", async () => {
        const client = makeClient();
        await client.connect(`opc.tcp://localhost:${port}`);
        try {
            const session = await client.createSession();
            const raw = session as unknown as ClientSessionRawSubscriptionService;
            const sub = await session.createSubscription2({
                requestedPublishingInterval: 200,
                requestedLifetimeCount: 60,
                requestedMaxKeepAliveCount: 10,
                maxNotificationsPerPublish: 10,
                publishingEnabled: true,
                priority: 1
            });
            const created = await raw.createMonitoredItems(
                new CreateMonitoredItemsRequest({
                    subscriptionId: sub.subscriptionId,
                    timestampsToReturn: TimestampsToReturn.Both,
                    itemsToCreate: [1, 2].map((clientHandle) => ({
                        itemToMonitor: { nodeId, attributeId: AttributeIds.Value },
                        monitoringMode: MonitoringMode.Reporting,
                        requestedParameters: { clientHandle, samplingInterval: 500, queueSize: 10, discardOldest: true }
                    }))
                })
            );
            should(created.results?.[0]?.statusCode.isGood()).eql(true);
            should(created.results?.[1]?.statusCode.isGood()).eql(true);
            const id1 = created.results?.[0]?.monitoredItemId ?? 0;
            const id2 = created.results?.[1]?.monitoredItemId ?? 0;

            // modifyMonitoredItems has a callback overload returning void, so the one-argument
            // Promise form is selected explicitly.
            const resp = (await (raw.modifyMonitoredItems(
                new ModifyMonitoredItemsRequest({
                    subscriptionId: sub.subscriptionId,
                    timestampsToReturn: TimestampsToReturn.Both,
                    itemsToModify: [
                        {
                            monitoredItemId: id1,
                            requestedParameters: { clientHandle: 1, samplingInterval: -1, queueSize: 10, discardOldest: true }
                        },
                        {
                            monitoredItemId: id2,
                            requestedParameters: { clientHandle: 2, samplingInterval: NaN, queueSize: 10, discardOldest: true }
                        }
                    ]
                })
            ) as unknown as Promise<ModifyMonitoredItemsResponse>)) as ModifyMonitoredItemsResponse;
            should(resp.results?.[0]?.statusCode.isGood()).eql(true);
            should(resp.results?.[1]?.statusCode.isGood()).eql(true);
            // NaN is revised exactly as -1 (the subscription's publishing interval)
            should(Number.isFinite(resp.results?.[0]?.revisedSamplingInterval)).eql(true);
            should(resp.results?.[1]?.revisedSamplingInterval).eql(resp.results?.[0]?.revisedSamplingInterval);

            const dataValue = await session.read({ nodeId, attributeId: AttributeIds.Value });
            should(dataValue.statusCode.isGood()).eql(true);
            await session.close();
        } finally {
            await client.disconnect();
        }
    });

    it("SI-3 an error thrown inside a session-scoped service answers a ServiceFault, and does not stop the server", async () => {
        // Force an internal failure on the CreateMonitoredItems path: the service answers
        // BadInternalError to that client, and the other services go on.
        const engine = server.engine as { prepareMonitoredItems: (...args: unknown[]) => unknown };
        const original = engine.prepareMonitoredItems.bind(engine);
        engine.prepareMonitoredItems = () => {
            throw new Error("internal failure on purpose");
        };

        const client = makeClient();
        await client.connect(`opc.tcp://localhost:${port}`);
        try {
            const session = await client.createSession();
            const raw = session as unknown as ClientSessionRawSubscriptionService;
            const sub = await session.createSubscription2({
                requestedPublishingInterval: 200,
                requestedLifetimeCount: 60,
                requestedMaxKeepAliveCount: 10,
                maxNotificationsPerPublish: 10,
                publishingEnabled: true,
                priority: 1
            });

            // The failing service answers a ServiceFault quickly, instead of stopping the
            // process. createMonitoredItems rejects with that fault.
            let errorMessage = "";
            const start = Date.now();
            try {
                await raw.createMonitoredItems(
                    new CreateMonitoredItemsRequest({
                        subscriptionId: sub.subscriptionId,
                        timestampsToReturn: TimestampsToReturn.Both,
                        itemsToCreate: [
                            {
                                itemToMonitor: { nodeId, attributeId: AttributeIds.Value },
                                monitoringMode: MonitoringMode.Reporting,
                                requestedParameters: { clientHandle: 1, samplingInterval: 500, queueSize: 10, discardOldest: true }
                            }
                        ]
                    })
                );
            } catch (err) {
                errorMessage = (err as Error).message;
            }
            const elapsed = Date.now() - start;
            should(errorMessage).match(/BadInternalError/);
            should(elapsed < 5000).eql(true);

            // the server is still there: with the path restored, a read works
            engine.prepareMonitoredItems = original;
            const dataValue = await session.read({ nodeId, attributeId: AttributeIds.Value });
            should(dataValue.statusCode.isGood()).eql(true);
            await session.close();
        } finally {
            engine.prepareMonitoredItems = original;
            await client.disconnect();
        }
    });
});

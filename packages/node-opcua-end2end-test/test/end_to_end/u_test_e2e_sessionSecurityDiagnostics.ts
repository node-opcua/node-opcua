import {
    AttributeIds,
    BrowseDirection,
    type ClientSession,
    type EndpointWithUserIdentity,
    MessageSecurityMode,
    makeBrowsePath,
    makeNodeId,
    type NodeId,
    OPCUAClient,
    resolveNodeId,
    SecurityPolicy,
    type SessionSecurityDiagnosticsDataType,
    StatusCodes,
    UserTokenType,
    VariableIds
} from "node-opcua";
import should from "should";
import { perform_operation_on_subscription_async } from "../../test_helpers/perform_operation_on_client_session.js";
import type { UmbrellaTestContext } from "./_helper_umbrella.js";

const clientOptions = {
    endpointMustExist: false,
    securityMode: MessageSecurityMode.SignAndEncrypt,
    securityPolicy: SecurityPolicy.Basic256Sha256
};

export function t(test: UmbrellaTestContext) {
    describe("SDS2 Testing SessionSecurityDiagnostics", () => {
        let connectionPoint: EndpointWithUserIdentity;
        before(() => {
            connectionPoint = {
                endpointUrl: test.endpointUrl!,
                userIdentity: {
                    type: UserTokenType.UserName,
                    userName: "user1",
                    password: (() => "password1")()
                }
            };
        });

        it("SDS2-A server should expose a ServerSecurityDiagnostic object", async () => {
            const client = OPCUAClient.create(clientOptions);
            client.on("backoff", () => {
                console.log(`keep trying to connect ${connectionPoint.endpointUrl}`);
            });

            // first attempt as Anonymous user
            await client.withSessionAsync(
                { endpointUrl: test.endpointUrl!, userIdentity: { type: UserTokenType.Anonymous } },
                async (session) => {
                    const nodesToRead = [
                        {
                            nodeId: makeNodeId(
                                VariableIds.Server_ServerDiagnostics_SessionsDiagnosticsSummary_SessionDiagnosticsArray
                            ),
                            attributeId: AttributeIds.Value
                        },
                        {
                            nodeId: makeNodeId(
                                VariableIds.Server_ServerDiagnostics_SessionsDiagnosticsSummary_SessionSecurityDiagnosticsArray
                            ),
                            attributeId: AttributeIds.Value
                        }
                    ];
                    const dataValues = await session.read(nodesToRead);

                    // ----------------------------------- SessionDiagnosticsArray
                    dataValues[0].statusCode.should.eql(StatusCodes.Good);
                    const _sessionDiagnostics = dataValues[0].value.value;

                    // ----------------------------------- SessionSecurityDiagnosticsArray
                    dataValues[1].statusCode.should.eql(StatusCodes.BadUserAccessDenied);
                    // const sessionSecurityDiagnostics = dataValues[1].value.value;
                    // should.exist(sessionSecurityDiagnostics);

                    // console.log(sessionSecurityDiagnostics.toString());
                }
            );

            // first attempt as Administrator user
            await client.withSessionAsync(connectionPoint, async (session) => {
                const nodesToRead = [
                    {
                        nodeId: makeNodeId(VariableIds.Server_ServerDiagnostics_SessionsDiagnosticsSummary_SessionDiagnosticsArray),
                        attributeId: AttributeIds.Value
                    },
                    {
                        nodeId: makeNodeId(
                            VariableIds.Server_ServerDiagnostics_SessionsDiagnosticsSummary_SessionSecurityDiagnosticsArray
                        ),
                        attributeId: AttributeIds.Value
                    }
                ];
                const dataValues = await session.read(nodesToRead);

                // ----------------------------------- SessionDiagnosticsArray
                dataValues[0].statusCode.should.eql(StatusCodes.Good);
                const _sessionDiagnostics = dataValues[0].value.value;

                // ----------------------------------- SessionSecurityDiagnosticsArray
                dataValues[1].statusCode.should.eql(StatusCodes.Good);
                const sessionSecurityDiagnostics = dataValues[1].value.value;
                should.exist(sessionSecurityDiagnostics);
                // console.log(sessionSecurityDiagnostics.toString());
            });
        });

        it("SDS2-B server should expose a SessionSecurityDiagnostics per Session", async () => {
            const client = OPCUAClient.create(clientOptions);

            await perform_operation_on_subscription_async(client, connectionPoint, async (session, _subscription) => {
                const nodeToRead = {
                    nodeId: session.sessionId,
                    attributeId: AttributeIds.BrowseName
                };
                const _dataValue = await session.read(nodeToRead);

                const browseDesc = {
                    nodeId: session.sessionId,
                    /// referenceTypeId: ,
                    browseDirection: BrowseDirection.Forward,
                    resultMask: 63
                };
                const _browseResult = await session.browse([browseDesc]);

                const browsePath = [
                    makeBrowsePath(session.sessionId, ".SessionSecurityDiagnostics.AuthenticationMechanism"),
                    makeBrowsePath(session.sessionId, ".SessionSecurityDiagnostics.ClientCertificate"),
                    makeBrowsePath(session.sessionId, ".SessionSecurityDiagnostics.ClientUserIdOfSession"),
                    makeBrowsePath(session.sessionId, ".SessionSecurityDiagnostics"),
                    makeBrowsePath(session.sessionId, ".SessionSecurityDiagnostics.SecurityMode")
                ];

                const browsePathResults = await session.translateBrowsePath(browsePath);
                browsePathResults[0].statusCode.should.eql(StatusCodes.Good);
                browsePathResults[1].statusCode.should.eql(StatusCodes.Good);
                browsePathResults[2].statusCode.should.eql(StatusCodes.Good);
                browsePathResults[3].statusCode.should.eql(StatusCodes.Good);

                const authenticationMechanismNodeId = browsePathResults[0].targets?.[0].targetId;
                const currentSessionSecurityDiagnosticNodeId = browsePathResults[3].targets?.[0].targetId;

                const nodeToRead2 = {
                    nodeId: currentSessionSecurityDiagnosticNodeId,
                    attributeId: AttributeIds.Value
                };
                const dataValue2 = await session.read(nodeToRead2);
                dataValue2.statusCode.should.eql(StatusCodes.Good);
                dataValue2.value.value.constructor.name.should.eql("SessionSecurityDiagnosticsDataType");

                // console.log(dataValue2.value.value.toString());

                const _itemsToMonitor = [
                    {
                        nodeId: currentSessionSecurityDiagnosticNodeId,
                        attributeId: AttributeIds.Value
                    },

                    {
                        nodeId: authenticationMechanismNodeId,
                        attributeId: AttributeIds.Value
                    }
                ];
                const _options = {
                    samplingInterval: 10,
                    discardOldest: true,
                    queueSize: 10
                };
                /*
                monitoredItemGroup = ClientMonitoredItemGroup.create(subscription,itemsToMonitor, options);

                monitoredItemGroupChangeSpy = sinon.spy();
                monitoredItemGroup.on("changed", monitoredItemGroupChangeSpy);
            */
            });
        });

        it("SDS2-C server should expose a SessionSecurityDiagnostics in SessionDiagnosticsSummary.SessionSecurityDiagnosticsArray", async () => {
            const client = OPCUAClient.create({});
            await perform_operation_on_subscription_async(client, test.endpointUrl!, async (session, _subscription) => {
                //xx console.log("session nodeId = ",session.sessionId);

                let sessionDiagnosticsArrayNodeId = resolveNodeId(
                    "Server_ServerDiagnostics_SessionsDiagnosticsSummary_SessionDiagnosticsArray"
                );
                const serverNodeId = resolveNodeId("Server");

                const browsePath = [
                    makeBrowsePath(serverNodeId, ".ServerDiagnostics.SessionsDiagnosticsSummary.SessionDiagnosticsArray")
                ];

                const browsePathResults = await session.translateBrowsePath(browsePath);
                browsePathResults[0].statusCode.should.eql(StatusCodes.Good);
                sessionDiagnosticsArrayNodeId = browsePathResults[0].targets![0].targetId;

                const browseDesc = {
                    nodeId: sessionDiagnosticsArrayNodeId,
                    referenceTypeId: "HasComponent",
                    browseDirection: BrowseDirection.Forward,
                    resultMask: 63
                };
                const browseResult = await session.browse([browseDesc]);
                // enumerate all sessions available
                //xx console.log(browseResult[0].toString());
                const sessionDiagnosticsNodeId: NodeId | undefined = browseResult[0].references?.[0].nodeId;

                // read session diagnostics
                const nodeToRead = {
                    nodeId: sessionDiagnosticsNodeId,
                    attributeId: AttributeIds.Value
                };
                const dataValue = await session.read(nodeToRead);
                dataValue.statusCode.should.eql(StatusCodes.Good);
                dataValue.value.value.constructor.name.should.eql("SessionDiagnosticsDataType");
                dataValue.value.value.totalRequestCount.totalCount.should.be.greaterThan(7);
            });
        });

        async function count_number_of_exposed_sessionDiagnostics() /*: Promise<number>*/ {
            let sessionDiagnosticsArrayNodeId = resolveNodeId(
                "Server_ServerDiagnostics_SessionsDiagnosticsSummary_SessionDiagnosticsArray"
            );
            const serverNodeId = resolveNodeId("Server");

            let _sessionDiagnosticsNodeId: NodeId | undefined;
            let nbSessionDiagnostics = -1;
            const client = OPCUAClient.create(clientOptions);
            return await perform_operation_on_subscription_async(client, connectionPoint, async (session, _subscription) => {
                //  function get_sessionDiagnosticsArrayNodeId(callback) {
                const browsePath = [
                    makeBrowsePath(serverNodeId, ".ServerDiagnostics.SessionsDiagnosticsSummary.SessionSecurityDiagnosticsArray")
                ];

                const browsePathResults = await session.translateBrowsePath(browsePath);

                //xx console.log(browsePathResults[3].toString());
                browsePathResults[0].statusCode.should.eql(StatusCodes.Good);
                sessionDiagnosticsArrayNodeId = browsePathResults[0].targets![0].targetId;

                const browseDesc = {
                    nodeId: sessionDiagnosticsArrayNodeId,
                    referenceTypeId: "HasComponent",
                    browseDirection: BrowseDirection.Forward,
                    resultMask: 63
                };
                const browseResult = await session.browse([browseDesc]);
                // enumerate all sessions available
                //xx console.log(browseResult[0].toString());
                _sessionDiagnosticsNodeId = browseResult[0].references?.[0].nodeId;
                nbSessionDiagnostics = browseResult[0].references!.length;
                return nbSessionDiagnostics;
            });
        }

        it("SDS2-D server should remove SessionSecurityDiagnostic when session is closed", async () => {
            let _nbSessionDiagnosticsStep2: number;

            // count_before
            const nbSessionDiagnosticsStep1 = await count_number_of_exposed_sessionDiagnostics();

            //  createSession
            const client = OPCUAClient.create(clientOptions);
            await perform_operation_on_subscription_async(client, connectionPoint, async (_session, _subscription) => {
                const nbSessionDiagnostic = await count_number_of_exposed_sessionDiagnostics();
                nbSessionDiagnosticsStep1.should.eql(nbSessionDiagnostic - 1);
            });
        });

        it("SDS2-E it should not be possible to read sessionSecurityDiagnostics with a unsecure connection", async () => {
            const unsecureClientOption = {};
            const client = OPCUAClient.create(unsecureClientOption);
            await perform_operation_on_subscription_async(client, connectionPoint, async (session, _subscription) => {
                const nodesToRead = [
                    {
                        nodeId: makeNodeId(VariableIds.Server_ServerDiagnostics_SessionsDiagnosticsSummary_SessionDiagnosticsArray),
                        attributeId: AttributeIds.Value
                    },
                    {
                        nodeId: makeNodeId(
                            VariableIds.Server_ServerDiagnostics_SessionsDiagnosticsSummary_SessionSecurityDiagnosticsArray
                        ),
                        attributeId: AttributeIds.Value
                    }
                ];
                const dataValues = await session.read(nodesToRead);

                dataValues[0].statusCode.should.eql(StatusCodes.Good);
                dataValues[1].statusCode.should.eql(StatusCodes.BadSecurityModeInsufficient);
            });
        });

        it("SDS2-F it should not be possible to read sessionSecurityDiagnostics with a secure connection and non admin user", async () => {
            const client = OPCUAClient.create(clientOptions);
            const anonymous_connectionPoint: EndpointWithUserIdentity = {
                endpointUrl: connectionPoint.endpointUrl,
                userIdentity: {
                    type: UserTokenType.Anonymous
                }
            };

            await perform_operation_on_subscription_async(client, anonymous_connectionPoint, async (session, _subscription) => {
                const nodesToRead = [
                    {
                        nodeId: makeNodeId(VariableIds.Server_ServerDiagnostics_SessionsDiagnosticsSummary_SessionDiagnosticsArray),
                        attributeId: AttributeIds.Value
                    },
                    {
                        nodeId: makeNodeId(
                            VariableIds.Server_ServerDiagnostics_SessionsDiagnosticsSummary_SessionSecurityDiagnosticsArray
                        ),
                        attributeId: AttributeIds.Value
                    }
                ];
                const dataValues = await session.read(nodesToRead);

                dataValues[0].statusCode.should.eql(StatusCodes.Good);
                dataValues[1].statusCode.should.eql(StatusCodes.BadUserAccessDenied);
            });
        });

        /** the ClientCertificate an administrator reads for a session: in the structure, in its component and in the array */
        async function readClientCertificates(admin: ClientSession, sessionId: NodeId): Promise<(Buffer | null)[]> {
            const results = await admin.translateBrowsePath([
                makeBrowsePath(sessionId, ".SessionSecurityDiagnostics"),
                makeBrowsePath(sessionId, ".SessionSecurityDiagnostics.ClientCertificate")
            ]);
            const nodeIds = results.map((result) => {
                result.statusCode.should.eql(StatusCodes.Good);
                return result.targets![0].targetId;
            });
            const arrayNodeId = makeNodeId(
                VariableIds.Server_ServerDiagnostics_SessionsDiagnosticsSummary_SessionSecurityDiagnosticsArray
            );
            const [structure, component, array] = await admin.read(
                [...nodeIds, arrayNodeId].map((nodeId) => ({ nodeId, attributeId: AttributeIds.Value }))
            );
            for (const dataValue of [structure, component, array]) {
                dataValue.statusCode.should.eql(StatusCodes.Good);
            }
            const element = (array.value.value as SessionSecurityDiagnosticsDataType[]).find(
                (e) => e.sessionId.toString() === sessionId.toString()
            );
            should.exist(element);
            return [structure.value.value.clientCertificate, component.value.value, element!.clientCertificate];
        }

        function shouldAllBe(certificates: (Buffer | null)[], expected: Buffer) {
            for (const certificate of certificates) {
                should.exist(certificate);
                should(certificate!.toString("hex")).eql(expected.toString("hex"));
            }
        }

        it("SDS2-G ClientCertificate should be the certificate the client sent in CreateSession, on a secure channel - issue #1293", async () => {
            const client = OPCUAClient.create(clientOptions);
            await client.withSessionAsync(connectionPoint, async (session) => {
                shouldAllBe(await readClientCertificates(session, session.sessionId), client.getCertificate());
            });
        });

        it("SDS2-H ClientCertificate should be the certificate the client sent in CreateSession, on an unsecured channel - issue #1293", async () => {
            const adminClient = OPCUAClient.create(clientOptions);
            await adminClient.withSessionAsync(connectionPoint, async (admin) => {
                const client = OPCUAClient.create({ endpointMustExist: false });
                await client.withSessionAsync(test.endpointUrl!, async (session) => {
                    shouldAllBe(await readClientCertificates(admin, session.sessionId), client.getCertificate());
                });
            });
        });
    });
}

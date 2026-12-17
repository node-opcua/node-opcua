import fs from "node:fs";
import { promisify } from "node:util";
import {
    ApplicationType,
    type ClientSession,
    CreateSessionRequest,
    type CreateSessionResponse,
    MessageSecurityMode,
    OPCUACertificateManager,
    OPCUAClient,
    type OPCUAServer,
    ReadRequest,
    type ReadResponse,
    SecurityPolicy,
    StatusCodes,
    TimestampsToReturn,
    type UserIdentityInfo,
    UserTokenType
} from "node-opcua";
import { type Certificate, readCertificate } from "node-opcua-crypto";
import { describeWithLeakDetector as describe } from "node-opcua-leak-detector";
import { withEnv } from "node-opcua-test-helpers";
import { randomBytes } from "node-opcua-utils";
import should from "should";
import { build_server_with_temperature_device } from "../../test_helpers/build_server_with_temperature_device.js";
import type { ClientInternals } from "../../test_helpers/client_internals.js";
import { scratch } from "../../test_helpers/paths.js";

// -------------------------------------------------------------------------------------------------
// OPC 10000-4 v1.05.07, Session Service Set.
//
// CreateSession: "Clients and Servers shall verify that the same Certificates are used in the
// CreateSession and ActivateSession Services. Certificates are not provided and shall not be
// verified if the securityPolicyUri is None."
//
// ActivateSession on another SecureChannel: the Server verifies that the Certificate is the same, and
// that "the SecurityPolicy and SecurityMode are the same as the original SecureChannel".
// -------------------------------------------------------------------------------------------------

const port = 5894;

const readNodeId = "i=2255";

async function perform(
    client: OPCUAClient | ClientSession,
    request: object
): Promise<{ responseHeader: { serviceResult: unknown } }> {
    const internals = client as unknown as ClientInternals;
    const promisified = promisify(internals.performMessageTransaction).bind(internals) as (
        request: object
    ) => Promise<{ responseHeader: { serviceResult: unknown } }>;
    return await promisified(request);
}

/** a self-signed application certificate that is not the one of the default client */
async function makeOtherCertificate(): Promise<{ applicationUri: string; certificate: Certificate }> {
    const rootFolder = scratch("tmp_session_and_its_secure_channel");
    fs.rmSync(rootFolder, { recursive: true, force: true });
    fs.mkdirSync(rootFolder, { recursive: true });
    const applicationUri = "urn:session-channel-test:other-application";
    const certificateManager = new OPCUACertificateManager({ rootFolder, automaticallyAcceptUnknownCertificate: true });
    await certificateManager.initialize();
    await certificateManager.createSelfSignedCertificate({
        applicationUri,
        subject: "/CN=other-application",
        dns: ["localhost"],
        startDate: new Date(),
        validity: 365
    });
    const certificate = readCertificate(`${rootFolder}/own/certs/self_signed_certificate.pem`);
    await certificateManager.dispose();
    return { applicationUri, certificate };
}

/** sends a CreateSessionRequest with the chosen certificate and application URI, on the channel of `client` */
async function createSessionWith(
    client: OPCUAClient,
    endpointUrl: string,
    applicationUri: string,
    clientCertificate: Certificate
): Promise<CreateSessionResponse> {
    const request = new CreateSessionRequest({
        clientDescription: { applicationUri, applicationType: ApplicationType.Client },
        endpointUrl,
        sessionName: "session_and_its_secure_channel",
        clientNonce: randomBytes(32),
        clientCertificate,
        requestedSessionTimeout: 60_000
    });
    return (await perform(client, request)) as CreateSessionResponse;
}

async function readServerStatus(client: OPCUAClient, session: ClientSession): Promise<unknown> {
    const request = new ReadRequest({
        nodesToRead: [{ nodeId: readNodeId, attributeId: 13 }],
        maxAge: 0,
        timestampsToReturn: TimestampsToReturn.Both
    });
    request.requestHeader.authenticationToken = session.authenticationToken as never;
    const response = (await perform(client, request)) as ReadResponse;
    return response.responseHeader.serviceResult;
}

function makeClient(securityMode: MessageSecurityMode, securityPolicy: SecurityPolicy): OPCUAClient {
    return OPCUAClient.create({ endpointMustExist: false, securityMode, securityPolicy });
}

describe("a session and the SecureChannel it is created and activated on (OPC 10000-4 Session Service Set)", function (this: Mocha.Suite) {
    this.timeout(60_000);

    // The clients use the default application PKI: trust the self-signed server certificate.
    withEnv("NODE_OPCUA_AUTO_ACCEPT_CERTS", "true");

    let server: OPCUAServer;
    let endpointUrl: string;
    let other: Awaited<ReturnType<typeof makeOtherCertificate>>;

    before(async () => {
        other = await makeOtherCertificate();
        server = await build_server_with_temperature_device({ port, allowAnonymous: true });
        endpointUrl = server.getEndpointUrl();
    });
    after(async () => {
        await server.shutdown();
    });

    describe("CreateSession", () => {
        it("CreateSession with the certificate of the SecureChannel is accepted", async () => {
            const client = makeClient(MessageSecurityMode.SignAndEncrypt, SecurityPolicy.Basic256Sha256);
            await client.connect(endpointUrl);
            try {
                const session = await client.createSession();
                await session.close();
            } finally {
                await client.disconnect();
            }
        });

        it("CreateSession with a certificate that is not the one of the SecureChannel is refused", async () => {
            const client = makeClient(MessageSecurityMode.SignAndEncrypt, SecurityPolicy.Basic256Sha256);
            await client.connect(endpointUrl);
            try {
                const err = await createSessionWith(client, endpointUrl, other.applicationUri, other.certificate).then(
                    () => null,
                    (e: Error) => e
                );
                should(err).be.instanceOf(Error);
                should((err as Error).message).match(/BadSecurityChecksFailed/);
            } finally {
                await client.disconnect();
            }
        });

        it("CreateSession with an empty certificate on a secured channel is refused", async () => {
            const client = makeClient(MessageSecurityMode.SignAndEncrypt, SecurityPolicy.Basic256Sha256);
            await client.connect(endpointUrl);
            try {
                const err = await createSessionWith(client, endpointUrl, other.applicationUri, Buffer.alloc(0)).then(
                    () => null,
                    (e: Error) => e
                );
                should(err).be.instanceOf(Error);
                should((err as Error).message).match(/BadCertificateInvalid/);
            } finally {
                await client.disconnect();
            }
        });

        it("CreateSession on a channel with SecurityMode None does not compare the certificates", async () => {
            const client = makeClient(MessageSecurityMode.None, SecurityPolicy.None);
            await client.connect(endpointUrl);
            try {
                const response = await createSessionWith(client, endpointUrl, other.applicationUri, other.certificate);
                should(response.responseHeader.serviceResult).eql(StatusCodes.Good);
            } finally {
                await client.disconnect();
            }
        });
    });

    describe("ActivateSession on another SecureChannel", () => {
        async function withActiveSession(
            second: { securityMode: MessageSecurityMode; securityPolicy: SecurityPolicy },
            check: (client1: OPCUAClient, session: ClientSession, client2: OPCUAClient) => Promise<void>,
            userIdentity?: UserIdentityInfo
        ): Promise<void> {
            const client1 = makeClient(MessageSecurityMode.SignAndEncrypt, SecurityPolicy.Basic256Sha256);
            await client1.connect(endpointUrl);
            try {
                const session = await client1.createSession(userIdentity);
                const client2 = makeClient(second.securityMode, second.securityPolicy);
                await client2.connect(endpointUrl);
                try {
                    await check(client1, session, client2);
                } finally {
                    await client2.disconnect();
                }
                await session.close();
            } finally {
                await client1.disconnect();
            }
        }

        it("a session is moved to a second channel with the same certificate, the same policy and the same mode", async () => {
            await withActiveSession(
                { securityMode: MessageSecurityMode.SignAndEncrypt, securityPolicy: SecurityPolicy.Basic256Sha256 },
                async (_client1, session, client2) => {
                    await client2.reactivateSession(session);
                    should(await readServerStatus(client2, session)).eql(StatusCodes.Good);
                }
            );
        });

        it("a session is not moved to a second channel that has another security mode", async () => {
            await withActiveSession(
                { securityMode: MessageSecurityMode.Sign, securityPolicy: SecurityPolicy.Basic256Sha256 },
                async (client1, session, client2) => {
                    await should(client2.reactivateSession(session)).be.rejectedWith(/BadSecurityChecksFailed/);
                    // the session is still on its first channel
                    should(await readServerStatus(client1, session)).eql(StatusCodes.Good);
                }
            );
        });

        it("a session with a user name is not moved to a second channel that has another security mode", async () => {
            // the user name is the same on the two channels: only the security mode is different
            await withActiveSession(
                { securityMode: MessageSecurityMode.Sign, securityPolicy: SecurityPolicy.Basic256Sha256 },
                async (client1, session, client2) => {
                    await should(client2.reactivateSession(session)).be.rejectedWith(/BadSecurityChecksFailed/);
                    // the session is still on its first channel
                    should(await readServerStatus(client1, session)).eql(StatusCodes.Good);
                },
                { type: UserTokenType.UserName, userName: "user1", password: "password1" }
            );
        });

        it("a session is not moved to a second channel that has another security policy", async () => {
            await withActiveSession(
                { securityMode: MessageSecurityMode.SignAndEncrypt, securityPolicy: SecurityPolicy.Aes128_Sha256_RsaOaep },
                async (client1, session, client2) => {
                    await should(client2.reactivateSession(session)).be.rejectedWith(/BadSecurityChecksFailed/);
                    // the session is still on its first channel
                    should(await readServerStatus(client1, session)).eql(StatusCodes.Good);
                }
            );
        });
    });
});

/**
 * The state of a server channel that is closing.
 *
 * After the server has refused an OpenSecureChannel request, the channel stays open for a short time
 * so that the client reads the answer. During that time the channel handles no more messages. It also
 * renews a token only after it has issued a first one.
 */
import { createPublicKey, randomBytes } from "node:crypto";
import { OPCUACertificateManager } from "node-opcua-certificate-manager";
import {
    type Certificate,
    CertificatePurpose,
    convertPEMtoDER,
    createSelfSignedCertificate,
    extractPublicKeyFromCertificateSync,
    generatePrivateKey,
    keyOperationsFromPrivateKey,
    makePrivateKeyFromPem,
    type PrivateKey,
    privateKeyToPEM,
    toPem
} from "node-opcua-crypto";
import { describeWithLeakDetector as describe } from "node-opcua-leak-detector";
import { EndpointDescription } from "node-opcua-service-endpoints";
import { ReadRequest } from "node-opcua-service-read";
import { StatusCodes } from "node-opcua-status-code";
import { helloMessage1 } from "node-opcua-transport/testFixtures.js";
import { TransportPairDirect } from "node-opcua-transport/testHelpers.js";
import { OpenSecureChannelRequest, SecurityTokenRequestType } from "node-opcua-types";
import should from "should";
import {
    AsymmetricAlgorithmSecurityHeader,
    ClientSecureChannelLayer,
    type ClientSecureChannelParent,
    getCryptoFactory,
    MessageChunker,
    MessageSecurityMode,
    makeOpenSecureChannelSecurityOptions,
    makeReceiverCertificateThumbprint,
    SecurityPolicy,
    ServerSecureChannelLayer,
    type ServerSecureChannelParent,
    SymmetricAlgorithmSecurityHeader,
    toCryptoKeyObject
} from "../source/index.js";
import { scratch } from "./paths.js";

const securityPolicy = SecurityPolicy.Basic256Sha256;
const refusalDelay = 20;
const closeDelay = 600;

interface Identity {
    privateKey: PrivateKey;
    certificate: Certificate;
}

async function makeIdentity(name: string): Promise<Identity> {
    const key = await generatePrivateKey(2048 as never);
    const { cert } = await createSelfSignedCertificate({
        privateKey: key,
        subject: `CN=closing-state-test-${name}`,
        applicationUri: `urn:closing-state-test-${name}`,
        purpose: CertificatePurpose.ForApplication
    });
    return {
        privateKey: makePrivateKeyFromPem((await privateKeyToPEM(key)).privPem),
        certificate: convertPEMtoDER(cert)
    };
}

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** waits for what the server does next, however loaded the machine is */
async function until(condition: () => boolean) {
    const deadline = Date.now() + 10000;
    while (!condition()) {
        should(Date.now()).be.below(deadline);
        await pause(5);
    }
}

function deferred() {
    let release = () => {};
    const promise = new Promise<void>((resolve) => {
        release = resolve;
    });
    return { promise, release };
}

describe("ServerSecureChannelLayer - a channel that is closing", function (this: Mocha.Suite) {
    this.timeout(60 * 1000);

    const certificateManager = new OPCUACertificateManager({
        automaticallyAcceptUnknownCertificate: false,
        rootFolder: scratch("certificates", "closing-state-test")
    });
    const savedThrottle = ServerSecureChannelLayer.throttleTime;
    const savedCloseDelay = ServerSecureChannelLayer.closeDelayAfterRefusal;

    let server: Identity;
    let trustedClient: Identity;
    let unknownClient: Identity;

    before(async () => {
        certificateManager.referenceCounter++;
        await certificateManager.initialize();
        server = await makeIdentity("server");
        trustedClient = await makeIdentity("trusted");
        unknownClient = await makeIdentity("unknown");
        await certificateManager.trustCertificate(trustedClient.certificate);
        ServerSecureChannelLayer.throttleTime = refusalDelay;
        ServerSecureChannelLayer.closeDelayAfterRefusal = closeDelay;
    });
    after(() => {
        ServerSecureChannelLayer.throttleTime = savedThrottle;
        ServerSecureChannelLayer.closeDelayAfterRefusal = savedCloseDelay;
        certificateManager.referenceCounter--;
        certificateManager.dispose();
    });

    let transportPair: TransportPairDirect;
    let serverChannel: ServerSecureChannelLayer;
    let parent: ServerSecureChannelParent;
    beforeEach((done) => {
        parent = {
            certificateManager,
            getCertificate: () => server.certificate,
            getCertificateChain: () => [server.certificate],
            getEndpointDescription: () => new EndpointDescription({}),
            getKeyOperations: () => keyOperationsFromPrivateKey(server.privateKey)
        };
        transportPair = new TransportPairDirect();
        transportPair.initialize(done);
    });
    afterEach(async () => {
        await new Promise<void>((resolve) => serverChannel.close(() => resolve()));
        serverChannel.dispose();
        await new Promise<void>((resolve) => transportPair.shutdown(() => resolve()));
    });

    /** a client that writes the chunks itself: it can send what a client channel never sends */
    async function connect(securityMode: MessageSecurityMode, identity: Identity) {
        serverChannel = new ServerSecureChannelLayer({ parent, timeout: 10000 });
        const messages: string[] = [];
        const events = { open: 0 };
        serverChannel.on("message", (message) => messages.push(message.request.schema.name));
        serverChannel.on("open", () => events.open++);

        const initialized = new Promise<void>((resolve, reject) => {
            serverChannel.init(transportPair.server, (err) => (err ? reject(err) : resolve()));
        });
        transportPair.client.write(helloMessage1);
        await initialized;

        /** the message type of each chunk the server sends after the Acknowledge */
        const answers: string[] = [];
        transportPair.client.on("data", (chunk: Buffer) => {
            const msgType = chunk.toString("latin1", 0, 3);
            if (msgType !== "ACK") {
                answers.push(msgType);
            }
        });

        const unsecured = securityMode === MessageSecurityMode.None;
        const chunker = new MessageChunker({ securityMode });
        let requestId = 0;

        function send(msgType: "OPN" | "MSG" | "CLO", request: OpenSecureChannelRequest | ReadRequest) {
            requestId += 1;
            const securityHeader =
                msgType === "OPN"
                    ? new AsymmetricAlgorithmSecurityHeader({
                          securityPolicyUri: unsecured ? SecurityPolicy.None : securityPolicy,
                          senderCertificate: unsecured ? null : identity.certificate,
                          receiverCertificateThumbprint: unsecured
                              ? null
                              : makeReceiverCertificateThumbprint(getCryptoFactory(securityPolicy), server.certificate)
                      })
                    : new SymmetricAlgorithmSecurityHeader({ tokenId: 1 });
            const security =
                msgType === "OPN" && !unsecured
                    ? makeOpenSecureChannelSecurityOptions(
                          getCryptoFactory(securityPolicy)!,
                          keyOperationsFromPrivateKey(identity.privateKey),
                          toCryptoKeyObject(
                              createPublicKey(extractPublicKeyFromCertificateSync(toPem(server.certificate, "CERTIFICATE")))
                          ),
                          null
                      )
                    : {};
            const statusCode = chunker.chunkSecureMessage(
                msgType,
                {
                    channelId: serverChannel.channelId,
                    securityHeader,
                    securityOptions: {
                        requestId,
                        chunkSize: 8192,
                        signatureLength: 0,
                        cipherBlockSize: 0,
                        plainBlockSize: 0,
                        sequenceHeaderSize: 0,
                        ...security
                    }
                },
                request,
                (chunk) => {
                    if (chunk) {
                        transportPair.client.write(chunk);
                    }
                }
            );
            should(statusCode.name).eql(StatusCodes.Good.name);
        }

        const open = (requestType: SecurityTokenRequestType) =>
            send(
                "OPN",
                new OpenSecureChannelRequest({
                    requestHeader: {},
                    requestType,
                    securityMode,
                    clientNonce: unsecured ? Buffer.alloc(1) : randomBytes(32),
                    requestedLifetime: 60000
                })
            );

        return {
            messages,
            answers,
            events,
            issue: () => open(SecurityTokenRequestType.Issue),
            renew: () => open(SecurityTokenRequestType.Renew),
            read: () => send("MSG", new ReadRequest({})),
            closeChannel: () => send("CLO", new ReadRequest({}))
        };
    }

    const secureModes = [
        ["Sign", MessageSecurityMode.Sign],
        ["SignAndEncrypt", MessageSecurityMode.SignAndEncrypt]
    ] as const;

    for (const [name, securityMode] of secureModes) {
        it(`CCS-1 ${name}: a renewal sent after a refusal gets no token`, async () => {
            // Given a channel whose request was refused
            const client = await connect(securityMode, unknownClient);
            client.issue();
            await until(() => client.answers.length > 0);
            should(client.answers).eql(["OPN"]);
            should(serverChannel.status).eql("closing");

            // When the client sends a renewal before the channel closes
            client.renew();
            await pause(100);

            // Then there is no answer and no token
            should(serverChannel.securityTokenCount).eql(0);
            should(client.answers).eql(["OPN"]);
            should(client.events.open).eql(0);
            should(serverChannel.status).eql("closing");
        });
    }

    for (const [name, securityMode] of [...secureModes, ["None", MessageSecurityMode.None] as const]) {
        it(`CCS-2 ${name}: a renewal sent before the first token is issued is refused and the channel does not open`, async () => {
            // Given a first request that the server is still handling
            const client = await connect(securityMode, trustedClient);
            const hook = deferred();
            let pending = false;
            serverChannel.beforeHandleOpenSecureChannelRequest = () => {
                pending = true;
                return hook.promise;
            };
            client.issue();
            await until(() => pending);
            should(serverChannel.securityTokenCount).eql(0);

            // When the client sends a renewal
            client.renew();
            await pause(100);

            // Then it gets no token
            should(serverChannel.securityTokenCount).eql(0);

            // and the answer to the first request does not open a channel that is closing
            hook.release();
            await pause(100);
            should(serverChannel.securityTokenCount).eql(1);
            should(client.events.open).eql(0);
            should(serverChannel.status).eql("closing");
        });
    }

    it("CCS-3 Sign: a renewal sent during the certificate check gets no token", async () => {
        const check = deferred();
        let checking = false;
        parent.certificateManager = {
            checkCertificate: async () => {
                checking = true;
                await check.promise;
                return StatusCodes.BadCertificateUntrusted;
            }
        } as unknown as ServerSecureChannelParent["certificateManager"];
        const client = await connect(MessageSecurityMode.Sign, unknownClient);
        client.issue();
        await until(() => checking);

        client.renew();
        await pause(100);
        check.release();
        await pause(200);

        should(serverChannel.securityTokenCount).eql(0);
        should(client.events.open).eql(0);
    });

    it("CCS-4 None: a request and a CloseSecureChannel sent after a refusal are ignored", async () => {
        // Given an open channel that refuses the next OpenSecureChannel request
        const client = await connect(MessageSecurityMode.None, trustedClient);
        client.issue();
        await until(() => serverChannel.status === "open");
        client.issue();
        await until(() => serverChannel.status === "closing");

        // When the client sends more messages on its token
        client.renew();
        client.read();
        client.closeChannel();
        await pause(200);

        // Then none is handled, and the channel closes after its delay
        should(client.messages).eql([]);
        should(serverChannel.securityTokenCount).eql(1);
        should(client.answers).eql(["OPN", "OPN"]);
        should(serverChannel.status).eql("closing");
        await until(() => serverChannel.status === "closed");
    });

    it("CCS-5 None: a request sent after a refusal does not reach the lean request handler", async () => {
        let leanRequests = 0;
        parent.leanRequestHandler = () => {
            leanRequests++;
            return true;
        };
        const client = await connect(MessageSecurityMode.None, trustedClient);
        client.issue();
        await until(() => serverChannel.status === "open");
        client.read();
        await until(() => leanRequests === 1);

        client.issue();
        await until(() => serverChannel.status === "closing");
        client.read();
        await pause(100);

        should(leanRequests).eql(1);
        should(client.messages).eql([]);
    });

    it("CCS-6 None: an accepted channel renews its token, handles requests and closes on request", async () => {
        const client = await connect(MessageSecurityMode.None, trustedClient);
        client.issue();
        await until(() => serverChannel.status === "open");
        client.renew();
        await until(() => client.answers.length === 2);
        client.read();
        await until(() => client.messages.length > 0);

        should(serverChannel.securityTokenCount).eql(2);
        should(client.messages).eql(["ReadRequest"]);
        should(serverChannel.status).eql("open");

        client.closeChannel();
        await until(() => serverChannel.status === "closed");
    });

    function makeClientChannel(identity: Identity, securityMode: MessageSecurityMode, tokenLifetime: number) {
        const parentC: ClientSecureChannelParent = {
            getCertificate: () => identity.certificate,
            getCertificateChain: () => [identity.certificate],
            getPrivateKey: () => identity.privateKey
        };
        return new ClientSecureChannelLayer({
            connectionStrategy: { maxDelay: 100, maxRetry: 0 },
            defaultSecureTokenLifetime: tokenLifetime,
            defaultTransactionTimeout: 5000,
            parent: parentC,
            securityMode,
            securityPolicy,
            serverCertificate: server.certificate,
            transportTimeout: 0,
            transportSettings: { maxChunkCount: 1000, maxMessageSize: 0, receiveBufferSize: 0, sendBufferSize: 0 }
        });
    }

    async function openWithClientChannel(clientChannel: ClientSecureChannelLayer) {
        serverChannel.init(transportPair.server, () => {
            /* */
        });
        return await new Promise<Error | undefined>((resolve) => {
            clientChannel.create("fake://foobar:123", (err?: Error) => resolve(err));
        });
    }

    for (const [name, securityMode] of secureModes) {
        it(`CCS-7 ${name}: the client reads the status of the refusal`, async () => {
            serverChannel = new ServerSecureChannelLayer({ parent, timeout: 10000 });
            const clientChannel = makeClientChannel(unknownClient, securityMode, 60000);

            const err = await openWithClientChannel(clientChannel);

            should(err).be.instanceOf(Error);
            should(err?.message).match(/BadSecurityChecksFailed/);
            await new Promise<void>((resolve) => clientChannel.close(() => resolve()));
        });
    }

    it("CCS-8 SignAndEncrypt: a client channel renews its token on an accepted channel", async () => {
        const savedLifetime = ServerSecureChannelLayer.g_MinimumSecureTokenLifetime;
        ServerSecureChannelLayer.g_MinimumSecureTokenLifetime = 500;
        try {
            serverChannel = new ServerSecureChannelLayer({ parent, timeout: 10000, defaultSecureTokenLifetime: 1000 });
            const clientChannel = makeClientChannel(trustedClient, MessageSecurityMode.SignAndEncrypt, 1000);
            const err = await openWithClientChannel(clientChannel);
            should(err).be.undefined();

            await new Promise<void>((resolve) => clientChannel.once("security_token_renewed", () => resolve()));

            should(serverChannel.securityTokenCount).be.greaterThan(1);
            should(serverChannel.status).eql("open");
            await new Promise<void>((resolve) => clientChannel.close(() => resolve()));
        } finally {
            ServerSecureChannelLayer.g_MinimumSecureTokenLifetime = savedLifetime;
        }
    });
});

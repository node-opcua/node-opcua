/**
 * A request that the server answers after the client has renewed the security token.
 *
 * A Publish request waits at the server until there is something to report: the client can
 * renew its token, and the token of the request can come to its end, before the answer goes.
 * The server then secures the answer with a newer token, and the header of the answer must
 * name that token: the client finds the keys to read a message from the token id in its header.
 */
import "../source/index.js";
import { OPCUACertificateManager } from "node-opcua-certificate-manager";
import {
    type Certificate,
    CertificatePurpose,
    convertPEMtoDER,
    createSelfSignedCertificate,
    ecKeyOperationsFromPrivateKey,
    generatePrivateKey,
    getPrivateKeyType,
    type IKeyOperations,
    keyOperationsFromPrivateKey,
    makePrivateKeyFromPem,
    type PrivateKey,
    privateKeyToPEM
} from "node-opcua-crypto";
import { describeWithLeakDetector as describe } from "node-opcua-leak-detector";
import {
    ClientSecureChannelLayer,
    type ClientSecureChannelParent,
    getAsymmetricKeyType,
    getCryptoFactory,
    type Message,
    MessageSecurityMode,
    SecurityPolicy,
    ServerSecureChannelLayer,
    type ServerSecureChannelParent
} from "node-opcua-secure-channel";
import { EndpointDescription } from "node-opcua-service-endpoints";
import type { ChannelSecurityToken } from "node-opcua-service-secure-channel";
import { TransportPairDirect } from "node-opcua-transport/testHelpers.js";
import { FindServersRequest, FindServersResponse } from "node-opcua-types";
import should from "should";
import { scratch } from "./paths.js";

const tokenLifetime = 1000;

async function makeIdentity(namedCurve: "prime256v1" | null, name: string) {
    const cryptoKey = await generatePrivateKey((namedCurve ? { type: "ec", namedCurve } : 2048) as never);
    const { privPem } = await privateKeyToPEM(cryptoKey);
    const { cert } = await createSelfSignedCertificate({
        privateKey: cryptoKey,
        subject: `CN=renewal-test-${name}`,
        applicationUri: `urn:renewal-test-${name}`,
        purpose: CertificatePurpose.ForApplication
    });
    return { privateKey: makePrivateKeyFromPem(privPem), certificate: convertPEMtoDER(cert) };
}

type Identity = { privateKey: PrivateKey; certificate: Certificate };

function keyOperationsOf(privateKey: PrivateKey): IKeyOperations {
    return (
        getPrivateKeyType(privateKey) === "ec" ? ecKeyOperationsFromPrivateKey(privateKey) : keyOperationsFromPrivateKey(privateKey)
    ) as IKeyOperations;
}

function wait(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

describe("a secure channel answers a request across a renewal of its security token", function (this: Mocha.Suite) {
    this.timeout(60 * 1000);

    const certificateManager = new OPCUACertificateManager({
        automaticallyAcceptUnknownCertificate: true,
        rootFolder: scratch("certificates", "renewal-test")
    });
    const savedMinimumLifetime = ServerSecureChannelLayer.g_MinimumSecureTokenLifetime;

    before(async () => {
        certificateManager.referenceCounter++;
        await certificateManager.initialize();
        ServerSecureChannelLayer.g_MinimumSecureTokenLifetime = tokenLifetime / 2;
    });
    after(() => {
        ServerSecureChannelLayer.g_MinimumSecureTokenLifetime = savedMinimumLifetime;
        certificateManager.referenceCounter--;
        certificateManager.dispose();
    });

    let transportPair: TransportPairDirect;
    beforeEach((done) => {
        transportPair = new TransportPairDirect();
        transportPair.initialize(done);
    });
    afterEach((done) => {
        transportPair.shutdown(done);
    });

    async function openChannel(securityPolicy: SecurityPolicy, client: Identity, server: Identity) {
        const forCurve = getAsymmetricKeyType(getCryptoFactory(securityPolicy)!) === "ec";
        const parentS: ServerSecureChannelParent = {
            certificateManager,
            getCertificate: () => server.certificate,
            getCertificateChain: () => [server.certificate],
            getEndpointDescription: () => new EndpointDescription({}),
            getKeyOperations: () => keyOperationsOf(server.privateKey)
        };
        if (forCurve) {
            parentS.getApplicationIdentity = () => ({
                certificateChain: [server.certificate],
                keyOperations: keyOperationsOf(server.privateKey)
            });
        }
        const serverChannel = new ServerSecureChannelLayer({
            defaultSecureTokenLifetime: tokenLifetime,
            objectFactory: undefined,
            parent: parentS,
            timeout: 0
        });
        await serverChannel.certificateManager.trustCertificate(client.certificate);

        const parentC: ClientSecureChannelParent = {
            getCertificate: () => client.certificate,
            getCertificateChain: () => [client.certificate],
            getPrivateKey: () => client.privateKey
        };
        const clientChannel = new ClientSecureChannelLayer({
            connectionStrategy: { maxDelay: 100, maxRetry: 0 },
            defaultSecureTokenLifetime: tokenLifetime,
            defaultTransactionTimeout: 5000,
            parent: parentC,
            securityMode: MessageSecurityMode.SignAndEncrypt,
            securityPolicy,
            serverCertificate: server.certificate,
            transportTimeout: 0,
            transportSettings: { maxChunkCount: 1000, maxMessageSize: 0, receiveBufferSize: 0, sendBufferSize: 0 }
        });

        serverChannel.init(transportPair.server, () => {
            /* */
        });
        await new Promise<void>((resolve, reject) => {
            clientChannel.create("fake://foobar:123", (err?: Error) => (err ? reject(err) : setImmediate(resolve)));
        });

        const close = async () => {
            await new Promise<void>((resolve) => clientChannel.close(() => resolve()));
            await new Promise<void>((resolve) => serverChannel.close(() => resolve()));
            serverChannel.dispose();
        };
        return { clientChannel, serverChannel, close };
    }

    /** the client sends a request; the server keeps it until `answer` is called */
    function sendHeldRequest(clientChannel: ClientSecureChannelLayer, serverChannel: ServerSecureChannelLayer) {
        let heldMessage: Message | null = null;
        const received = new Promise<void>((resolve) => {
            serverChannel.once("message", (message: Message) => {
                heldMessage = message;
                resolve();
            });
        });
        const answered = new Promise<void>((resolve, reject) => {
            clientChannel.performMessageTransaction(new FindServersRequest({}), (err) => (err ? reject(err) : resolve()));
        });
        const answer = async () => {
            await received;
            const message = heldMessage as unknown as Message;
            const response = new FindServersResponse({});
            response.responseHeader.requestHandle = message.request.requestHeader.requestHandle;
            serverChannel.send_response("MSG", response, message);
            await answered;
        };
        return { received, answer };
    }

    async function exchange(clientChannel: ClientSecureChannelLayer, serverChannel: ServerSecureChannelLayer) {
        const { answer } = sendHeldRequest(clientChannel, serverChannel);
        await answer();
    }

    for (const securityPolicy of [SecurityPolicy.ECC_nistP256_AesGcm, SecurityPolicy.Basic256Sha256]) {
        const name = securityPolicy.split("#")[1];
        it(`TR-1 ${name}: the client reads an answer that the server sends after the token of the request has ended`, async () => {
            // Given a channel whose security token lives one second
            const curve = securityPolicy === SecurityPolicy.Basic256Sha256 ? null : "prime256v1";
            const client = await makeIdentity(curve, "client");
            const server = await makeIdentity(curve, "server");
            const { clientChannel, serverChannel, close } = await openChannel(securityPolicy, client, server);

            const renewedTokens: number[] = [];
            clientChannel.on("security_token_renewed", (token: ChannelSecurityToken) => renewedTokens.push(token.tokenId));
            try {
                for (let round = 0; round < 3; round++) {
                    // When the client sends a request that the server keeps
                    const token = clientChannel.activeSecurityToken as ChannelSecurityToken;
                    const tokenId = token.tokenId;
                    const held = sendHeldRequest(clientChannel, serverChannel);
                    await held.received;

                    // and the client renews its token
                    while (!renewedTokens.some((id) => id > tokenId)) {
                        await wait(10);
                    }
                    // and the token of the request comes to its end (125% of its lifetime)
                    const endOfToken = (token.createdAt as Date).getTime() + token.revisedLifetime * 1.25;
                    await wait(Math.max(0, endOfToken - Date.now()) + 100);

                    // Then the client receives the answer of the server
                    await held.answer();
                    // and the channel carries the next request
                    await exchange(clientChannel, serverChannel);
                }
                // and the client renewed its token at least three times
                should(renewedTokens.length).be.greaterThanOrEqual(3);
            } finally {
                await close();
            }
        });
    }

    it("TR-3 the server secures its answers with the token that the client has started to use", async () => {
        // Given a channel whose security token lives one second
        const client = await makeIdentity("prime256v1", "client");
        const server = await makeIdentity("prime256v1", "server");
        const { clientChannel, serverChannel, close } = await openChannel(SecurityPolicy.ECC_nistP256_AesGcm, client, server);

        // the token id in the header of each message that the client receives
        const tokenIdsOfAnswers: number[] = [];
        clientChannel.on("receive_chunk", (chunk: Buffer) => {
            if (chunk.toString("ascii", 0, 3) === "MSG") {
                tokenIdsOfAnswers.push(chunk.readUInt32LE(12));
            }
        });
        try {
            // When the client sends a request that the server keeps
            const tokenId = (clientChannel.activeSecurityToken as ChannelSecurityToken).tokenId;
            const held = sendHeldRequest(clientChannel, serverChannel);
            await held.received;

            // and the client renews its token and sends a request with the new token
            await new Promise<void>((resolve) => clientChannel.once("security_token_renewed", () => resolve()));
            const newTokenId = (clientChannel.activeSecurityToken as ChannelSecurityToken).tokenId;
            should(newTokenId).be.greaterThan(tokenId);
            await exchange(clientChannel, serverChannel);

            // and the server answers the first request before the end of its token
            await held.answer();

            // Then the two answers name the new token
            should(tokenIdsOfAnswers).eql([newTokenId, newTokenId]);
        } finally {
            await close();
        }
    });

    it("TR-4 the server stops using a token when it expires and uses the new one", async () => {
        // Given a channel whose security token lives one second
        const client = await makeIdentity("prime256v1", "client");
        const server = await makeIdentity("prime256v1", "server");
        const { clientChannel, serverChannel, close } = await openChannel(SecurityPolicy.ECC_nistP256_AesGcm, client, server);

        const tokenIdsOfAnswers: number[] = [];
        clientChannel.on("receive_chunk", (chunk: Buffer) => {
            if (chunk.toString("ascii", 0, 3) === "MSG") {
                tokenIdsOfAnswers.push(chunk.readUInt32LE(12));
            }
        });
        try {
            // When the server keeps a request of the token N
            const token = clientChannel.activeSecurityToken as ChannelSecurityToken;
            const held = sendHeldRequest(clientChannel, serverChannel);
            await held.received;

            // and the client renews its token, and sends nothing with the new token
            await new Promise<void>((resolve) => clientChannel.once("security_token_renewed", () => resolve()));
            const newTokenId = (clientChannel.activeSecurityToken as ChannelSecurityToken).tokenId;
            should(newTokenId).be.greaterThan(token.tokenId);

            // and the server answers after the lifetime of N, before 125% of it
            const endOfLifetime = (token.createdAt as Date).getTime() + token.revisedLifetime;
            await wait(Math.max(0, endOfLifetime - Date.now()) + 50);
            should(Date.now()).be.lessThan(endOfLifetime + token.revisedLifetime * 0.25);
            await held.answer();

            // Then the answer names the token N+1, and the client has read it
            should(tokenIdsOfAnswers).eql([newTokenId]);
        } finally {
            await close();
        }
    });

    it("TR-5 the client closes the channel when the server does not answer the renewal of the token", async () => {
        // Given an open channel
        const client = await makeIdentity("prime256v1", "client");
        const server = await makeIdentity("prime256v1", "server");
        const { clientChannel, close } = await openChannel(SecurityPolicy.ECC_nistP256_AesGcm, client, server);
        try {
            const closed = new Promise<Error | null | undefined>((resolve) => clientChannel.once("close", resolve));

            // When the server does not answer the renewal of the token
            const write = transportPair.server.write.bind(transportPair.server);
            transportPair.server.write = ((chunk: Buffer, ...args: unknown[]) => {
                if (chunk.toString("ascii", 0, 3) === "OPN") return true;
                return (write as (...a: unknown[]) => boolean)(chunk, ...args);
            }) as typeof transportPair.server.write;

            // Then the client closes the channel with an error when the renewal times out (5 seconds at least), and does not wait forever
            const timeout = wait(10 * 1000).then(() => "still open" as const);
            const result = await Promise.race([closed, timeout]);
            should(result).not.eql("still open");
            should(result).be.instanceOf(Error);
        } finally {
            await close();
        }
    });

    it("TR-6 the server answers a request across a step of the wall clock", async () => {
        // Given a channel whose security token lives one second, and a request that the server keeps
        const client = await makeIdentity("prime256v1", "client");
        const server = await makeIdentity("prime256v1", "server");
        const { clientChannel, serverChannel, close } = await openChannel(SecurityPolicy.ECC_nistP256_AesGcm, client, server);
        const realNow = Date.now;
        try {
            const held = sendHeldRequest(clientChannel, serverChannel);
            await held.received;

            // When the wall clock steps one hour forward
            Date.now = () => realNow() + 3600 * 1000;

            // Then the client receives the answer of the server, and the channel carries the next request
            await held.answer();
            await exchange(clientChannel, serverChannel);
        } finally {
            Date.now = realNow;
            await close();
        }
    });

    it("TR-2 the client closes the channel when a message names a token that the client does not know", async () => {
        // Given an open channel
        const client = await makeIdentity("prime256v1", "client");
        const server = await makeIdentity("prime256v1", "server");
        const { clientChannel, close } = await openChannel(SecurityPolicy.ECC_nistP256_AesGcm, client, server);
        try {
            const closed = new Promise<Error | null | undefined>((resolve) => clientChannel.once("close", resolve));

            // When a message comes with a token id that the client never received
            const chunk = Buffer.alloc(16 + 64);
            chunk.write("MSGF", 0, "ascii");
            chunk.writeUInt32LE(chunk.length, 4);
            chunk.writeUInt32LE(clientChannel.channelId, 8);
            chunk.writeUInt32LE(9999, 12);
            transportPair.server.write(chunk);

            // Then the client closes the channel with an error, and does not wait forever
            const timeout = wait(2000).then(() => "still open" as const);
            const result = await Promise.race([closed, timeout]);
            should(result).not.eql("still open");
            should(result).be.instanceOf(Error);
        } finally {
            await close();
        }
    });
});

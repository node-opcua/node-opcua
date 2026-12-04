/**
 * The client and the certificate that signs the answer to an OpenSecureChannel request.
 *
 * OPC 10000-6, 6.7.4: the client closes the SecureChannel when the certificate that signs the
 * answer is not the certificate that it used to encrypt the request. The check is the same for the
 * first opening and for each renewal of the security token, with every policy except None.
 *
 * Both certificates in the tests have the same key pair, so the client can read and verify the
 * answer: only the certificate in the header of the answer is not the one that the client chose.
 */
import { OPCUACertificateManager } from "node-opcua-certificate-manager";
import {
    type Certificate,
    CertificatePurpose,
    convertPEMtoDER,
    createSelfSignedCertificate,
    generatePrivateKey,
    keyOperationsFromPrivateKey,
    makePrivateKeyFromPem,
    type PrivateKey,
    privateKeyToPEM
} from "node-opcua-crypto";
import { describeWithLeakDetector as describe } from "node-opcua-leak-detector";
import { EndpointDescription } from "node-opcua-service-endpoints";
import type { ChannelSecurityToken } from "node-opcua-service-secure-channel";
import { TransportPairDirect } from "node-opcua-transport/testHelpers.js";
import should from "should";
import {
    ClientSecureChannelLayer,
    type ClientSecureChannelParent,
    MessageSecurityMode,
    SecurityPolicy,
    ServerSecureChannelLayer,
    type ServerSecureChannelParent
} from "../source/index.js";
import { scratch } from "./paths.js";

const tokenLifetime = 1000;
const securityPolicy = SecurityPolicy.Basic256Sha256;

interface Identity {
    privateKey: PrivateKey;
    certificate: Certificate;
}

async function makeCertificate(privateKey: Awaited<ReturnType<typeof generatePrivateKey>>, name: string): Promise<Certificate> {
    const { cert } = await createSelfSignedCertificate({
        privateKey,
        subject: `CN=opn-signer-test-${name}`,
        applicationUri: `urn:opn-signer-test-${name}`,
        purpose: CertificatePurpose.ForApplication
    });
    return convertPEMtoDER(cert);
}

function wait(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

describe("the client and the certificate that signs the answer to an OpenSecureChannel request", function (this: Mocha.Suite) {
    this.timeout(60 * 1000);

    const certificateManager = new OPCUACertificateManager({
        automaticallyAcceptUnknownCertificate: true,
        rootFolder: scratch("certificates", "opn-signer-test")
    });
    const savedMinimumLifetime = ServerSecureChannelLayer.g_MinimumSecureTokenLifetime;

    let client: Identity;
    let server: Identity;
    // another certificate on the key of the server
    let otherCertificateOfServer: Certificate;

    before(async () => {
        certificateManager.referenceCounter++;
        await certificateManager.initialize();
        ServerSecureChannelLayer.g_MinimumSecureTokenLifetime = tokenLifetime / 2;

        const clientKey = await generatePrivateKey(2048 as never);
        client = {
            privateKey: makePrivateKeyFromPem((await privateKeyToPEM(clientKey)).privPem),
            certificate: await makeCertificate(clientKey, "client")
        };
        const serverKey = await generatePrivateKey(2048 as never);
        server = {
            privateKey: makePrivateKeyFromPem((await privateKeyToPEM(serverKey)).privPem),
            certificate: await makeCertificate(serverKey, "server")
        };
        otherCertificateOfServer = await makeCertificate(serverKey, "server-other");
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

    /**
     * The server reads the requests with the certificate that the client chose, and it signs its
     * answers with the certificate that `signer.certificate` gives.
     */
    function makeChannels(signer: { certificate: Certificate }) {
        const parentS: ServerSecureChannelParent = {
            certificateManager,
            getCertificate: () => server.certificate,
            getCertificateChain: () => [server.certificate],
            getEndpointDescription: () => new EndpointDescription({}),
            getKeyOperations: () => keyOperationsFromPrivateKey(server.privateKey)
        };
        const serverChannel = new ServerSecureChannelLayer({
            defaultSecureTokenLifetime: tokenLifetime,
            objectFactory: undefined,
            parent: parentS,
            timeout: 0
        });
        // the channel checks the thumbprint of the request against its own certificate
        serverChannel.getCertificate = () => server.certificate;
        serverChannel.getCertificateChain = () => [signer.certificate];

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
        return { clientChannel, serverChannel };
    }

    async function open(clientChannel: ClientSecureChannelLayer, serverChannel: ServerSecureChannelLayer) {
        await serverChannel.certificateManager.trustCertificate(client.certificate);
        serverChannel.init(transportPair.server, () => {
            /* */
        });
        return await new Promise<Error | undefined>((resolve) => {
            clientChannel.create("fake://foobar:123", (err?: Error) => resolve(err));
        });
    }

    async function cleanUp(clientChannel: ClientSecureChannelLayer, serverChannel: ServerSecureChannelLayer) {
        await new Promise<void>((resolve) => clientChannel.close(() => resolve()));
        await new Promise<void>((resolve) => serverChannel.close(() => resolve()));
        serverChannel.dispose();
    }

    it("SIG-1 Basic256Sha256 SignAndEncrypt: the client refuses an answer that is not signed with the certificate of the server", async () => {
        // Given a server that signs its answers with a certificate other than the one the client chose
        const { clientChannel, serverChannel } = makeChannels({ certificate: otherCertificateOfServer });

        // When the client opens the channel
        const err = await open(clientChannel, serverChannel);

        // Then the client does not open it
        should(err).be.instanceOf(Error);
        should(err?.message).match(/the answer is not signed with the certificate of the server/);
        await cleanUp(clientChannel, serverChannel);
    });

    it("SIG-2 Basic256Sha256 SignAndEncrypt: the client closes the channel when the answer to a renewal is not signed with the certificate of the server", async () => {
        // Given a channel that is open, with the certificate of the server
        const signer = { certificate: server.certificate };
        const { clientChannel, serverChannel } = makeChannels(signer);
        const err = await open(clientChannel, serverChannel);
        should(err).be.undefined();

        let renewed = 0;
        clientChannel.on("security_token_renewed", () => renewed++);
        const outcome = new Promise<string>((resolve) => {
            // the token lives one second: the client has renewed it long before this
            const timer = setTimeout(() => resolve("still open"), 4000);
            clientChannel.once("close", () => {
                clearTimeout(timer);
                resolve("closed");
            });
        });

        // When the server signs the answer to the renewal with another certificate
        signer.certificate = otherCertificateOfServer;

        // Then the client closes the channel and it does not take the new token
        should(await outcome).eql("closed");
        should(renewed).eql(0);
        await cleanUp(clientChannel, serverChannel);
    });

    it("SIG-3 Basic256Sha256 SignAndEncrypt: the client opens a channel and renews its token when the answers are signed with the certificate of the server", async () => {
        // Given a server that signs its answers with its own certificate
        const { clientChannel, serverChannel } = makeChannels({ certificate: server.certificate });
        const err = await open(clientChannel, serverChannel);
        should(err).be.undefined();
        const firstTokenId = (clientChannel.activeSecurityToken as ChannelSecurityToken).tokenId;

        // When the client renews its token twice
        let renewed = 0;
        clientChannel.on("security_token_renewed", () => renewed++);
        while (renewed < 2) {
            await wait(20);
        }

        // Then the channel uses a new token
        should((clientChannel.activeSecurityToken as ChannelSecurityToken).tokenId).be.greaterThan(firstTokenId);
        await cleanUp(clientChannel, serverChannel);
    });
});

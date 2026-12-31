// Regression test for github issue 1394: a client whose security token has expired.
//
// A client can find its token past the end of its lifetime when it did not run for a while (a
// blocked event loop, a suspended process). The request made at that time has no key to be
// secured with, and is refused. What the test checks is what happens to the channel next:
// - the client renews the token at once, and the channel carries messages again ;
// - when the renewal fails, the channel closes with the error, so that the client reconnects.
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
import { StatusCodes } from "node-opcua-status-code";
import { TransportPairDirect } from "node-opcua-transport/testHelpers.js";
import { ReadRequest, ReadResponse } from "node-opcua-types";
import should from "should";
import sinon from "sinon";
import {
    ClientSecureChannelLayer,
    type ClientSecureChannelParent,
    MessageSecurityMode,
    SecurityPolicy,
    ServerSecureChannelLayer,
    type ServerSecureChannelParent
} from "../dist/source/index.js";
import { scratch } from "./paths.js";

const tokenLifetime = 60 * 1000;

interface Identity {
    privateKey: PrivateKey;
    certificate: Certificate;
}

async function makeIdentity(name: string): Promise<Identity> {
    const key = await generatePrivateKey(2048);
    const { cert } = await createSelfSignedCertificate({
        privateKey: key,
        subject: `CN=issue-1394-test-${name}`,
        applicationUri: `urn:issue-1394-test-${name}`,
        purpose: CertificatePurpose.ForApplication
    });
    return {
        privateKey: makePrivateKeyFromPem((await privateKeyToPEM(key)).privPem),
        certificate: convertPEMtoDER(cert)
    };
}

for (const securityMode of [MessageSecurityMode.Sign, MessageSecurityMode.SignAndEncrypt]) {
    describe(`issue 1394: a client whose security token has expired (${MessageSecurityMode[securityMode]})`, function (this: Mocha.Suite) {
        this.timeout(30000);

        const certificateManager = new OPCUACertificateManager({
            automaticallyAcceptUnknownCertificate: true,
            rootFolder: scratch("certificates", "issue-1394")
        });
        let client: Identity;
        let server: Identity;

        before(async () => {
            certificateManager.referenceCounter++;
            await certificateManager.initialize();
            client = await makeIdentity("client");
            server = await makeIdentity("server");
            await certificateManager.trustCertificate(client.certificate);
        });
        after(() => {
            certificateManager.referenceCounter--;
            certificateManager.dispose();
        });

        let transportPair: TransportPairDirect;
        let serverChannel: ServerSecureChannelLayer;
        let clientChannel: ClientSecureChannelLayer;
        let renewals: number;
        let closedWith: (Error | null | undefined)[];

        beforeEach(async () => {
            transportPair = new TransportPairDirect();
            await new Promise<void>((resolve) => transportPair.initialize(() => resolve()));

            const parentS: ServerSecureChannelParent = {
                certificateManager,
                getCertificate: () => server.certificate,
                getCertificateChain: () => [server.certificate],
                getEndpointDescription: () => new EndpointDescription({}),
                getKeyOperations: () => keyOperationsFromPrivateKey(server.privateKey)
            };
            serverChannel = new ServerSecureChannelLayer({
                defaultSecureTokenLifetime: tokenLifetime,
                objectFactory: undefined,
                parent: parentS,
                timeout: 0
            });
            serverChannel.getCertificate = () => server.certificate;
            serverChannel.getCertificateChain = () => [server.certificate];
            serverChannel.on("message", (message) => {
                if (message.request.schema.name === "ReadRequest") {
                    const { requestHandle } = (message.request as ReadRequest).requestHeader;
                    const response = new ReadResponse({
                        responseHeader: { requestHandle, serviceResult: StatusCodes.Good },
                        results: []
                    });
                    serverChannel.send_response("MSG", response, message, () => {
                        /* */
                    });
                }
            });
            serverChannel.init(transportPair.server, () => {
                /* */
            });

            const parentC: ClientSecureChannelParent = {
                getCertificate: () => client.certificate,
                getCertificateChain: () => [client.certificate],
                getPrivateKey: () => client.privateKey
            };
            clientChannel = new ClientSecureChannelLayer({
                connectionStrategy: { maxDelay: 100, maxRetry: 0 },
                defaultSecureTokenLifetime: tokenLifetime,
                defaultTransactionTimeout: 5000,
                parent: parentC,
                securityMode,
                securityPolicy: SecurityPolicy.Basic256Sha256,
                serverCertificate: server.certificate,
                transportTimeout: 0
            });
            const err = await new Promise<Error | undefined>((resolve) => {
                clientChannel.create("fake://foobar:123", (e?: Error) => resolve(e));
            });
            should(err).be.undefined();

            renewals = 0;
            closedWith = [];
            serverChannel.on("securityTokenRenewed", () => renewals++);
            clientChannel.on("close", (e) => closedWith.push(e));
        });
        afterEach(async () => {
            sinon.restore();
            await new Promise<void>((resolve) => clientChannel.close(() => resolve()));
            clientChannel.dispose();
            await new Promise<void>((resolve) => serverChannel.close(() => resolve()));
            serverChannel.dispose();
            await new Promise<void>((resolve) => transportPair.shutdown(() => resolve()));
        });

        const read = () =>
            new Promise<Error | null>((resolve) => {
                const request = new ReadRequest({ nodesToRead: [{ nodeId: "i=2258", attributeId: 13 }] });
                clientChannel.performMessageTransaction(request, (err) => resolve(err ?? null));
            });

        /** the monotonic clock jumps, but no timer fires: what a process sees when it runs again */
        function expireToken() {
            const now = performance.now.bind(performance);
            sinon.stub(performance, "now").callsFake(() => now() + tokenLifetime * 2);
        }

        it("renews the token at once, one time only, and carries messages again", async () => {
            should(await read()).be.null();
            const channelId = clientChannel.channelId;
            const renewed = new Promise<void>((resolve) => clientChannel.once("security_token_renewed", () => resolve()));

            expireToken();
            const errors = await Promise.all([read(), read(), read()]);
            for (const err of errors) {
                should(err?.message).match(/BadTcpInternalError/);
            }
            await renewed;

            should(await read()).be.null();
            renewals.should.eql(1, "requests refused together must share one renewal");
            clientChannel.channelId.should.eql(channelId);
            closedWith.should.eql([]);
        });

        it("closes the channel with an error when the renewal fails", async () => {
            should(await read()).be.null();
            clientChannel.beforeSecurityRenew = async () => {
                throw new Error("cannot renew");
            };
            const closed = new Promise<void>((resolve) => clientChannel.once("close", () => resolve()));

            expireToken();
            should(await read()).not.be.null();
            await closed;

            // an error, and not a normal close: this is what makes the client reconnect
            should(closedWith[0]).be.instanceOf(Error);
        });

        it("does not renew an expired token to close the channel", async () => {
            should(await read()).be.null();
            expireToken();
            await new Promise<void>((resolve) => clientChannel.close(() => resolve()));
            renewals.should.eql(0);
        });
    });
}

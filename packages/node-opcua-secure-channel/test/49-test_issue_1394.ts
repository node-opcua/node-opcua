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
import { OpenSecureChannelResponse } from "node-opcua-service-secure-channel";
import { StatusCodes } from "node-opcua-status-code";
import { TransportPairDirect } from "node-opcua-transport/testHelpers.js";
import { ReadRequest, ReadResponse } from "node-opcua-types";
import should from "should";
import sinon from "sinon";
import {
    ClientSecureChannelLayer,
    type ClientSecureChannelParent,
    isServerAnswer,
    MessageSecurityMode,
    SecurityPolicy,
    ServerSecureChannelLayer,
    type ServerSecureChannelParent,
    type ServiceFaultAnnotatedError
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
        let answerReads: boolean;
        let closedWith: (Error | null | undefined)[];

        beforeEach(async () => {
            answerReads = true;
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
                if (answerReads && message.request.schema.name === "ReadRequest") {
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

        it("tells a request that it refused from a ServiceFault of the server", async () => {
            expireToken();
            const refused = (await read()) as ServiceFaultAnnotatedError;
            should(refused.refusedLocally).eql("expiredToken");
            isServerAnswer(refused).should.eql(false);

            const fault = new Error("serviceResult = BadTooManyOperations") as ServiceFaultAnnotatedError;
            fault.response = new ReadResponse({ responseHeader: { serviceResult: StatusCodes.BadTooManyOperations } });
            isServerAnswer(fault).should.eql(true);
            isServerAnswer(new Error("Transaction has timed out")).should.eql(false);
            isServerAnswer(null, new ReadResponse({})).should.eql(true);
        });

        describe("when the server grants tokens of 1 ms", () => {
            beforeEach(() => {
                clientChannel.on("receive_response", (response) => {
                    if (response instanceof OpenSecureChannelResponse) {
                        // what the client reads when the server shortens the lifetime it asked for
                        response.securityToken.revisedLifetime = 1;
                    }
                });
            });

            it("leaves at least 50 ms between two renewals, and goes on with them", async () => {
                // an answer that comes after the end of a 1 ms token closes the channel, and would hide
                // the renewals: a read that is sent in time stays without an answer
                answerReads = false;
                const opnTimes: number[] = [];
                clientChannel.on("send_request", (_request, msgType) => {
                    if (msgType === "OPN") opnTimes.push(performance.now());
                });
                expireToken();
                const end = Date.now() + 1500;
                while (Date.now() < end) {
                    read();
                    await new Promise<void>((resolve) => setTimeout(resolve, 5));
                }

                const gaps = opnTimes.slice(1).map((t, i) => t - opnTimes[i]);
                // The client counts the 50 ms from the moment before it makes the OPN message, and
                // "send_request" comes after that work. When the first of two messages takes longer to
                // make than the second, the gap seen here is shorter than the gap that the client left.
                // Without the wait, the gap is that of the reads: some 5 ms.
                Math.min(...gaps).should.be.aboveOrEqual(40);
                opnTimes.length.should.be.belowOrEqual(31, "20 renewals per second at most");
                opnTimes.length.should.be.above(8, "a renewal that must wait is delayed, it is not dropped");
                closedWith.should.eql([]);
            });

            it("sends no renewal when the client closes during the wait", async () => {
                const renewed = new Promise<void>((resolve) => clientChannel.once("security_token_renewed", () => resolve()));
                expireToken();
                should(await read()).not.be.null();
                await renewed;
                await new Promise<void>((resolve) => setTimeout(resolve, 5));

                // refused again, less than 50 ms after the renewal: the next one has to wait
                should(await read()).not.be.null();
                const count = renewals;
                await new Promise<void>((resolve) => clientChannel.close(() => resolve()));
                await new Promise<void>((resolve) => setTimeout(resolve, 100));
                renewals.should.eql(count);
            });
        });
    });
}

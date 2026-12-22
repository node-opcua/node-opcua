// launch with mocha -r tsx test/*.ts
// or compile with  tsc  -t es2017 -m commonjs test\test_security.ts  --outdir toto
import "../source/index.js";
import fs from "node:fs";
import path from "node:path";
import chalk from "chalk";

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
    privateKeyToPEM,
    readCertificateChain,
    readCertificateRevocationList,
    readPrivateKey,
    split_der
} from "node-opcua-crypto";
import { hexDump } from "node-opcua-debug";
import { describeWithLeakDetector as describe } from "node-opcua-leak-detector";
import {
    ClientSecureChannelLayer,
    type ClientSecureChannelParent,
    getAsymmetricKeyType,
    getCryptoFactory,
    getCryptoFactory as getCryptoFactoryOfServer,
    getThumbprint,
    type Message,
    MessageSecurityMode,
    type Response,
    SecurityPolicy,
    ServerSecureChannelLayer,
    type ServerSecureChannelParent
} from "node-opcua-secure-channel";
import { EndpointDescription } from "node-opcua-service-endpoints";
import type { ErrorCallback } from "node-opcua-status-code";
import { samplesCertificateFolder } from "node-opcua-test-helpers";
import { TransportPairDirect } from "node-opcua-transport/testHelpers.js";
import {
    FindServersRequest,
    FindServersResponse,
    OpenSecureChannelRequest,
    type OpenSecureChannelResponse
} from "node-opcua-types";
import should from "should";
import { scratch } from "./paths.js";

// None/None cases carry no usable key: the channels must tolerate that
const invalidTestPrivateKey = null as unknown as PrivateKey;
const keyOperationsOf = (privateKey: PrivateKey): IKeyOperations =>
    privateKey ? keyOperationsFromPrivateKey(privateKey) : (null as unknown as IKeyOperations);

// a server whose private key is on an elliptic curve gives the operations of that key apart
const ecKeyOperationsOf = (privateKey: PrivateKey) =>
    privateKey && getPrivateKeyType(privateKey) === "ec" ? ecKeyOperationsFromPrivateKey(privateKey) : null;

/** a self-signed application certificate with a private key on a curve, or an RSA key of 2048 bits */
async function makeIdentity(namedCurve: "prime256v1" | "secp384r1" | null, name: string) {
    const cryptoKey = await generatePrivateKey((namedCurve ? { type: "ec", namedCurve } : 2048) as never);
    const { privPem } = await privateKeyToPEM(cryptoKey);
    const { cert } = await createSelfSignedCertificate({
        privateKey: cryptoKey,
        subject: `CN=handshake-test-${name}`,
        applicationUri: `urn:handshake-test-${name}`,
        purpose: CertificatePurpose.ForApplication
    });
    return { privateKey: makePrivateKeyFromPem(privPem), certificate: convertPEMtoDER(cert) };
}

const doDebug = false;

interface TestParam {
    securityMode: MessageSecurityMode;
    securityPolicy: SecurityPolicy;
    serverCertificate?: Certificate;
    clientCertificate?: Certificate;
    serverPrivateKey: PrivateKey;
    /** a second certificate of the server, for the policies that the first one cannot serve */
    serverSecondCertificate?: Certificate;
    serverSecondPrivateKey?: PrivateKey;
    /** true for a server that gives its identity by policy also when it has RSA keys only */
    serverIdentityByPolicy?: boolean;
    clientPrivateKey: PrivateKey;
    /** a second certificate of the client, for the policies that the first one cannot serve */
    clientSecondCertificate?: Certificate;
    clientSecondPrivateKey?: PrivateKey;
    /** true for a client that gives its identity by policy also when it has one certificate */
    clientIdentityByPolicy?: boolean;
    /** the error of a client that cannot give its identity */
    clientIdentityError?: Error;
    shouldFailAtClientConnection?: boolean;
    /** called with the error of the client when the connection fails as expected */
    onClientConnectionError?: (err: Error) => void;
    /**
     * The certificate that the client asks for, when it is not the one that the server signs
     * with: the server then takes the request as its own, and answers with its own certificate.
     */
    serverCertificateForClient?: Certificate;
    /** called with the channel of the server when the client has opened it */
    onServerChannel?: (channel: ServerSecureChannelLayer) => void;
    /** called with the request and the response of each OpenSecureChannel exchange */
    onOpenSecureChannel?: (request: Message["request"], response: Response) => void;
}

const certificateFolder = samplesCertificateFolder;
fs.existsSync(certificateFolder).should.eql(true, `expecting certificate store at ${certificateFolder}`);

const NODE_NO_SUPPORT_SECURITY_BASIC128RSA15 = parseInt(process.version.match(/^v([0-9]+)/)?.[1] || "0", 10) >= 21;
console.log("NODE_NO_SUPPORT_SECURITY_BASIC128RSA15 = ", NODE_NO_SUPPORT_SECURITY_BASIC128RSA15);

describe("Testing secure client and server connection", function (this: Mocha.Context) {
    this.timeout(120 * 1000);
    const certificateManager = new OPCUACertificateManager({
        automaticallyAcceptUnknownCertificate: true,
        rootFolder: scratch("certificates")
    });

    before(async () => {
        certificateManager.referenceCounter++;
        await certificateManager.initialize();

        doDebug && console.log("certificateManager initialized", certificateManager.rootDir);

        const issuerCertificateFile = path.join(certificateFolder, "CA/public/cacert.pem");
        const issuerCertificates = readCertificateChain(issuerCertificateFile);
        for (const cert of issuerCertificates) {
            await certificateManager.addIssuer(cert);
        }

        const issuerCertificateRevocationListFile = path.join(certificateFolder, "CA/crl/revocation_list.der");
        const crl = await readCertificateRevocationList(issuerCertificateRevocationListFile);
        await certificateManager.addRevocationList(crl);
    });

    after(() => {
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

    async function performTest(param: TestParam) {
        doDebug &&
            console.log("performTest ", {
                shouldFailAtClientConnection: param.shouldFailAtClientConnection,
                clientCertificate: getThumbprint(param.clientCertificate!)?.toString("hex"),
                securityMode: MessageSecurityMode[param.securityMode],
                SecurityPolicy: param.securityPolicy,
                serverCertificate: getThumbprint(param.serverCertificate!)?.toString("hex")
            });

        const parentS: ServerSecureChannelParent = {
            certificateManager,

            getCertificate: function () {
                const firstCertificateInChain = this.getCertificateChain()[0];
                return firstCertificateInChain;
            },

            getCertificateChain: (): Certificate[] => {
                return param.serverCertificate ? [param.serverCertificate] : [];
            },

            getEndpointDescription: (
                _securityMode: MessageSecurityMode,
                _securityPolicy: SecurityPolicy,
                _endpointUri: string | null
            ) => {
                return new EndpointDescription({});
            },

            getKeyOperations: (): IKeyOperations => {
                return keyOperationsOf(param.serverPrivateKey);
            }
        };
        // the certificates of the server, and the one that serves a policy: the first whose key
        // is of the family of the policy
        const serverIdentities = [
            { certificate: param.serverCertificate, privateKey: param.serverPrivateKey },
            { certificate: param.serverSecondCertificate, privateKey: param.serverSecondPrivateKey as PrivateKey }
        ];
        const isForCurve = (securityPolicy: SecurityPolicy) => {
            const cryptoFactory = getCryptoFactory(securityPolicy);
            return !!cryptoFactory && getAsymmetricKeyType(cryptoFactory) === "ec";
        };
        const serverIdentityOf = (securityPolicy: SecurityPolicy) =>
            serverIdentities.find(
                ({ certificate, privateKey }) =>
                    !!certificate && !!privateKey && !!ecKeyOperationsOf(privateKey) === isForCurve(securityPolicy)
            );
        if (param.serverIdentityByPolicy || serverIdentities.some(({ privateKey }) => !!ecKeyOperationsOf(privateKey))) {
            // a parent with no such method is a server with one certificate and an RSA key
            parentS.getApplicationIdentity = (securityPolicy) => {
                const identity = serverIdentityOf(securityPolicy);
                return identity?.certificate
                    ? {
                          certificateChain: [identity.certificate],
                          keyOperations: ecKeyOperationsOf(identity.privateKey) ?? keyOperationsOf(identity.privateKey)
                      }
                    : null;
            };
        }

        const serverSChannel: ServerSecureChannelLayer = new ServerSecureChannelLayer({
            defaultSecureTokenLifetime: 0,
            objectFactory: undefined,
            parent: parentS,
            timeout: 0
        });
        if (param.serverCertificateForClient) {
            // the receiver thumbprint of the request is compared with this certificate
            const expected = param.serverCertificateForClient;
            serverSChannel.getCertificate = () => expected;
        }
        const s = serverSChannel.send_response;
        serverSChannel.send_response = function (
            this: ServerSecureChannelLayer,
            msgType: string,
            response: Response,
            message: Message,
            callback?: ErrorCallback
        ): void {
            if (msgType === "OPN") {
                param.onOpenSecureChannel?.(message.request, response);
            }
            s.call(this, msgType, response, message, callback);
        };

        async function simulateOpenSecureChannel() {
            return new Promise<void>((resolve, reject) => {
                clientChannel.create("fake://foobar:123", (err?: Error) => {
                    if (param.shouldFailAtClientConnection) {
                        if (!err) {
                            return reject(new Error(" Should have failed here !"));
                        }
                        param.onClientConnectionError?.(err);
                        resolve();
                    } else {
                        err ? reject(err) : setImmediate(() => resolve());
                    }
                });
            });
        }

        async function simulateTransaction(request: FindServersRequest, response: FindServersResponse) {
            serverSChannel.once("message", (message: Message) => {
                doDebug && console.log("server receiving message =", response.responseHeader.requestHandle);
                response.responseHeader.requestHandle = message.request.requestHeader.requestHandle;
                serverSChannel.send_response("MSG", response, message, () => {
                    /** */
                    doDebug && console.log("server message sent ", response.responseHeader.requestHandle);
                });
            });

            doDebug && console.log(` now sending a request ${request.constructor.name}`);

            await new Promise<void>((resolve, reject) => {
                clientChannel.performMessageTransaction(request, (err, response) => {
                    doDebug && console.log("client received a response ", response?.constructor.name);
                    doDebug && console.log(response?.toString());
                    err ? reject(err) : resolve();
                });
            });
        }

        const serverSocket = transportPair.server;

        const parentC: ClientSecureChannelParent = {
            getCertificate: function () {
                const firstCertificateInChain = this.getCertificateChain()[0];
                return firstCertificateInChain;
            },

            getCertificateChain: (): Certificate[] => {
                return param.clientCertificate ? [param.clientCertificate] : [];
            },

            getPrivateKey: (): PrivateKey => {
                return param.clientPrivateKey;
            }
        };
        if (param.clientIdentityByPolicy || param.clientSecondCertificate) {
            // a parent with no such method is a client with one certificate
            const clientIdentities = [
                { certificate: param.clientCertificate, privateKey: param.clientPrivateKey },
                { certificate: param.clientSecondCertificate, privateKey: param.clientSecondPrivateKey as PrivateKey }
            ];
            parentC.getApplicationIdentity = (securityPolicy) => {
                if (param.clientIdentityError) {
                    throw param.clientIdentityError;
                }
                const identity = clientIdentities.find(
                    ({ certificate, privateKey }) =>
                        !!certificate && !!privateKey && !!ecKeyOperationsOf(privateKey) === isForCurve(securityPolicy)
                );
                return identity?.certificate
                    ? {
                          certificateChain: [identity.certificate],
                          keyOperations: ecKeyOperationsOf(identity.privateKey) ?? keyOperationsOf(identity.privateKey)
                      }
                    : null;
            };
        }

        const clientChannel = new ClientSecureChannelLayer({
            connectionStrategy: {
                maxDelay: 100,
                maxRetry: 0
            },
            defaultSecureTokenLifetime: 1000000,
            tokenRenewalInterval: 200, // very short ! but not zero
            defaultTransactionTimeout: 1000000,
            parent: parentC,
            securityMode: param.securityMode,
            securityPolicy: param.securityPolicy,
            serverCertificate:
                param.serverCertificateForClient ?? serverIdentityOf(param.securityPolicy)?.certificate ?? param.serverCertificate,
            transportTimeout: 0,
            transportSettings: {
                maxChunkCount: 1000,
                maxMessageSize: 0,
                receiveBufferSize: 0,
                sendBufferSize: 0
            }
        });
        clientChannel.on("receive_chunk", (chunk: Buffer) => {
            doDebug && console.log(chalk.green(hexDump(chunk, 32, 20000)));
        });
        clientChannel.on("send_chunk", (chunk: Buffer) => {
            doDebug && console.log(chalk.cyan(hexDump(chunk, 32, 20000)));
        });

        //xx serverSChannel will discover security settings automatically serverSChannel.setSecurity(param.securityMode, param.securityPolicy);
        if (param.serverCertificate) {
            // client do not have certificate manager  at this time
            // const certMan = clientChannel.certificateManager;
            // await certMan.trustCertificate(param.serverCertificate);
        }

        if (param.clientSecondCertificate) {
            await serverSChannel.certificateManager.trustCertificate(param.clientSecondCertificate);
        }
        if (param.clientCertificate) {
            await serverSChannel.certificateManager.trustCertificate(param.clientCertificate);

            const statusCode = await serverSChannel.certificateManager.checkCertificate(param.clientCertificate);
            const chain = split_der(param.clientCertificate!);
            doDebug &&
                console.log("certificate thumbprint ", chain.length, getThumbprint(param.clientCertificate!)?.toString("hex"));
            doDebug && console.log("statusCode = ", statusCode.toString());

            const statusCode2 = await serverSChannel.certificateManager.checkCertificate(chain[0]);
            doDebug && console.log("statusCode = ", getThumbprint(chain[0])?.toString("hex"), statusCode2.toString());

            for (const cert of chain) {
                await serverSChannel.certificateManager.trustCertificate(cert);
                const statusCode4 = await serverSChannel.certificateManager.checkCertificate(cert);
                doDebug && console.log("statusCode = ", getThumbprint(cert)?.toString("hex"), statusCode4.toString());
            }
        }

        doDebug && console.log("server secure channel init");
        await new Promise<void>((resolve, _reject) => {
            serverSChannel.init(serverSocket, (_err?: Error) => {
                doDebug && console.log("server secure channel initialized");
                //                err ? reject(err) : resolve();
            });
            resolve();
        });
        doDebug && console.log("server secure channel initialized");

        doDebug && console.log("simulateOpenSecureChannel");

        await simulateOpenSecureChannel();
        if (!param.shouldFailAtClientConnection) {
            param.onServerChannel?.(serverSChannel);
        }
        doDebug && console.log("simulateOpenSecureChannel: done ");

        let errorCounter = 0;
        if (!param.shouldFailAtClientConnection) {
            doDebug && console.log("sending a request");

            try {
                const request = new FindServersRequest({});
                const response = new FindServersResponse({});
                await simulateTransaction(request, response);
            } catch (err) {
                doDebug && console.log("err", err);
                errorCounter++;
            }
        }

        if (param.securityMode !== MessageSecurityMode.None && !param.shouldFailAtClientConnection) {
            doDebug && console.log("Wait for token renewal");
            await new Promise<void>((resolve, _reject) => {
                clientChannel.once("security_token_renewed", () => {
                    doDebug && console.log("security_token_renewed");
                    resolve();
                });
            });
        }

        if (!param.shouldFailAtClientConnection) {
            doDebug && console.log("sending a request");

            try {
                const request = new FindServersRequest({});
                const response = new FindServersResponse({});
                await simulateTransaction(request, response);
            } catch (err) {
                doDebug && console.log("err", err);
                console.log((err as Error).message);
                errorCounter++;
            }
        }

        if (!param.shouldFailAtClientConnection) {
            await new Promise<void>((resolve) => clientChannel.close(() => resolve()));
        }
        await new Promise<void>((resolve) => serverSChannel.close(() => resolve()));
        serverSChannel.dispose();

        errorCounter.should.eql(0);
    }

    async function performTest1(
        sizeC: number,
        sizeS: number,
        securityMode: MessageSecurityMode,
        securityPolicy: SecurityPolicy,
        onOpenSecureChannel?: TestParam["onOpenSecureChannel"]
    ): Promise<void> {
        function m(file: string): string {
            const fullPathname = path.join(certificateFolder, file);
            if (!fs.existsSync(fullPathname)) {
                throw new Error(`file must exist: ${fullPathname}`);
            }
            return fullPathname;
        }

        const serverCertificateFile = m(`server_cert_${sizeS}.pem`);
        const serverPrivateKeyFile = m(`server_key_${sizeS}.pem`);
        const serverCertificate = readCertificateChain(serverCertificateFile)[0];
        const serverPrivateKey = readPrivateKey(serverPrivateKeyFile);

        const clientCertificateFile = m(`client_cert_${sizeC}.pem`);
        const clientPrivateKeyFile = m(`client_key_${sizeC}.pem`);
        const clientCertificate = readCertificateChain(clientCertificateFile)[0];
        const clientPrivateKey = readPrivateKey(clientPrivateKeyFile);

        // OPC 10000-7: these policies need a client key of 2048 bits or more, so the server refuses the channel
        const clientKeyIsTooSmall =
            sizeC < 2048 &&
            [SecurityPolicy.Basic256Sha256, SecurityPolicy.Aes128_Sha256_RsaOaep, SecurityPolicy.Aes256_Sha256_RsaPss].includes(
                securityPolicy
            );
        let error: Error | undefined;
        await performTest({
            clientCertificate,
            clientPrivateKey,
            securityMode,
            securityPolicy,
            serverCertificate,
            serverPrivateKey,
            onOpenSecureChannel,
            shouldFailAtClientConnection: clientKeyIsTooSmall,
            onClientConnectionError: (err) => {
                error = err;
            }
        });
        if (clientKeyIsTooSmall) {
            should(error?.message).match(/BadSecurityChecksFailed/);
        }
    }
    it("RR-001 client & server channel  - no security ", async () => {
        await performTest({
            securityMode: MessageSecurityMode.None,
            securityPolicy: SecurityPolicy.None,
            serverCertificate: undefined,
            serverPrivateKey: invalidTestPrivateKey,
            clientPrivateKey: invalidTestPrivateKey
        });
    });
    it("RR-002 client & server channel  - with security ", async () => {
        await performTest1(2048, 2048, MessageSecurityMode.Sign, SecurityPolicy.Basic256);
    });

    for (const securityMode of [MessageSecurityMode.Sign, MessageSecurityMode.SignAndEncrypt]) {
        it(`RR-ECC a client and a server open a channel with ECC_nistP256, exchange and renew: ${MessageSecurityMode[securityMode]}`, async () => {
            // Given a client and a server whose private keys are on nistP256
            const client = await makeIdentity("prime256v1", "ecc-client");
            const server = await makeIdentity("prime256v1", "ecc-server");
            const nonces: { client: Buffer; server: Buffer }[] = [];

            // When they open a channel, exchange a message, renew the token and exchange a message again
            await performTest({
                securityMode,
                securityPolicy: SecurityPolicy.ECC_nistP256,
                clientCertificate: client.certificate,
                clientPrivateKey: client.privateKey,
                serverCertificate: server.certificate,
                serverPrivateKey: server.privateKey,
                onOpenSecureChannel: (request, response) => {
                    nonces.push({
                        client: (request as OpenSecureChannelRequest).clientNonce as Buffer,
                        server: (response as OpenSecureChannelResponse).serverNonce as Buffer
                    });
                }
            });

            // Then each exchange of OpenSecureChannel carried two public keys of 64 bytes, and the
            // renewal used new ones
            should(nonces.length).be.greaterThanOrEqual(2);
            for (const nonce of nonces) {
                should(nonce.client.length).eql(64);
                should(nonce.server.length).eql(64);
            }
            should(nonces[0].client.equals(nonces[1].client)).eql(false);
            should(nonces[0].server.equals(nonces[1].server)).eql(false);
        });
    }

    it("RR-ECC a client refuses an answer that is signed with another certificate than the certificate of the server", async () => {
        // Given a client that asks for the server "ecc-server", and a peer with another
        // certificate on the curve that answers in its place
        const client = await makeIdentity("prime256v1", "ecc-client");
        const server = await makeIdentity("prime256v1", "ecc-server");
        const other = await makeIdentity("prime256v1", "ecc-other");
        let error: Error | undefined;

        // When the peer answers the OpenSecureChannel request with its own certificate and a
        // correct signature for that certificate
        await performTest({
            securityMode: MessageSecurityMode.SignAndEncrypt,
            securityPolicy: SecurityPolicy.ECC_nistP256,
            clientCertificate: client.certificate,
            clientPrivateKey: client.privateKey,
            serverCertificate: other.certificate,
            serverPrivateKey: other.privateKey,
            serverCertificateForClient: server.certificate,
            shouldFailAtClientConnection: true,
            onClientConnectionError: (err) => {
                error = err;
            }
        });

        // Then the client opens no channel
        should(error?.message).match(/the answer is not signed with the certificate of the server/);
    });

    for (const securityPolicy of [SecurityPolicy.Basic256Sha256, SecurityPolicy.ECC_nistP256]) {
        it(`RR-2C a server with an RSA certificate and a certificate on the curve opens a channel with ${securityPolicy.split("#")[1]}`, async () => {
            // Given a server with two certificates, and a client whose key is of the family of the policy
            const forCurve = securityPolicy === SecurityPolicy.ECC_nistP256;
            const serverRsa = await makeIdentity(null, "two-rsa-server");
            const serverEc = await makeIdentity("prime256v1", "two-ecc-server");
            const client = await makeIdentity(forCurve ? "prime256v1" : null, "two-client");
            const serverCertificates: Buffer[] = [];

            // When the client opens a channel, exchanges a message and renews the token
            await performTest({
                securityMode: MessageSecurityMode.SignAndEncrypt,
                securityPolicy,
                clientCertificate: client.certificate,
                clientPrivateKey: client.privateKey,
                serverCertificate: serverRsa.certificate,
                serverPrivateKey: serverRsa.privateKey,
                serverSecondCertificate: serverEc.certificate,
                serverSecondPrivateKey: serverEc.privateKey,
                onServerChannel: (channel) => serverCertificates.push(channel.getCertificate())
            });

            // Then the channel of the server used the certificate of the family of the policy
            const expected = forCurve ? serverEc.certificate : serverRsa.certificate;
            should(serverCertificates.some((certificate) => certificate.equals(expected))).eql(true);
            const other = forCurve ? serverRsa.certificate : serverEc.certificate;
            should(serverCertificates.some((certificate) => certificate.equals(other))).eql(false);
        });
    }

    it("RR-2D a server whose only certificate is on a curve refuses an RSA policy with BadSecurityPolicyRejected", async () => {
        const client = await makeIdentity(null, "rsa-client");
        const serverEc = await makeIdentity("prime256v1", "ecc-only-server");
        // the client needs an RSA certificate of the server to encrypt its request
        const expectedByClient = await makeIdentity(null, "rsa-expected-server");
        let error: Error | undefined;

        await performTest({
            securityMode: MessageSecurityMode.SignAndEncrypt,
            securityPolicy: SecurityPolicy.Basic256Sha256,
            clientCertificate: client.certificate,
            clientPrivateKey: client.privateKey,
            serverCertificate: serverEc.certificate,
            serverPrivateKey: serverEc.privateKey,
            serverCertificateForClient: expectedByClient.certificate,
            shouldFailAtClientConnection: true,
            onClientConnectionError: (err) => {
                error = err;
            }
        });

        should(error?.message).match(/BadSecurityPolicyRejected/);
    });

    for (const securityMode of [MessageSecurityMode.Sign, MessageSecurityMode.SignAndEncrypt]) {
        it(`RR-NULL-NONCE a server refuses an OpenSecureChannelRequest with no client nonce with BadNonceInvalid: ${MessageSecurityMode[securityMode]}`, async () => {
            const client = await makeIdentity(null, "rsa-client");
            const server = await makeIdentity(null, "rsa-server");
            const rejections: unknown[] = [];
            const spy = (reason: unknown) => rejections.push(reason);
            process.on("unhandledRejection", spy);
            // the client sends a null ByteString (length 0xFFFFFFFF) instead of its nonce
            const proto = OpenSecureChannelRequest.prototype;
            const originalEncode = proto.encode;
            proto.encode = function (this: OpenSecureChannelRequest, ...args: Parameters<typeof originalEncode>) {
                this.clientNonce = null as unknown as Buffer;
                return originalEncode.apply(this, args);
            };
            let error: Error | undefined;
            try {
                await performTest({
                    securityMode,
                    securityPolicy: SecurityPolicy.Basic256Sha256,
                    clientCertificate: client.certificate,
                    clientPrivateKey: client.privateKey,
                    serverCertificate: server.certificate,
                    serverPrivateKey: server.privateKey,
                    shouldFailAtClientConnection: true,
                    onClientConnectionError: (err) => {
                        error = err;
                    }
                });
                await new Promise((resolve) => setTimeout(resolve, 100));
            } finally {
                proto.encode = originalEncode;
                process.removeListener("unhandledRejection", spy);
            }
            should(error?.message).match(/BadNonceInvalid/);
            should(rejections.length).eql(0);
        });
    }

    it("RR-2E a server whose only certificate has an RSA key refuses ECC_nistP256 with BadSecurityPolicyRejected", async () => {
        const client = await makeIdentity("prime256v1", "ecc-client");
        const serverRsa = await makeIdentity(null, "rsa-only-server");
        let error: Error | undefined;

        await performTest({
            securityMode: MessageSecurityMode.SignAndEncrypt,
            securityPolicy: SecurityPolicy.ECC_nistP256,
            clientCertificate: client.certificate,
            clientPrivateKey: client.privateKey,
            serverCertificate: serverRsa.certificate,
            serverPrivateKey: serverRsa.privateKey,
            serverIdentityByPolicy: true,
            shouldFailAtClientConnection: true,
            onClientConnectionError: (err) => {
                error = err;
            }
        });

        should(error?.message).match(/BadSecurityPolicyRejected/);
    });

    for (const securityPolicy of [SecurityPolicy.Basic256Sha256, SecurityPolicy.ECC_nistP256]) {
        it(`RR-2F a client with an RSA certificate and a certificate on the curve opens a channel with ${securityPolicy.split("#")[1]}`, async () => {
            // Given a client and a server that each have two certificates
            const forCurve = securityPolicy === SecurityPolicy.ECC_nistP256;
            const serverRsa = await makeIdentity(null, "two-rsa-server");
            const serverEc = await makeIdentity("prime256v1", "two-ecc-server");
            const clientRsa = await makeIdentity(null, "two-rsa-client");
            const clientEc = await makeIdentity("prime256v1", "two-ecc-client");
            const clientCertificates: (Buffer | null)[] = [];

            // When the client opens a channel, exchanges a message and renews the token
            await performTest({
                securityMode: MessageSecurityMode.SignAndEncrypt,
                securityPolicy,
                clientCertificate: clientRsa.certificate,
                clientPrivateKey: clientRsa.privateKey,
                clientSecondCertificate: clientEc.certificate,
                clientSecondPrivateKey: clientEc.privateKey,
                serverCertificate: serverRsa.certificate,
                serverPrivateKey: serverRsa.privateKey,
                serverSecondCertificate: serverEc.certificate,
                serverSecondPrivateKey: serverEc.privateKey,
                onServerChannel: (channel) => clientCertificates.push(channel.clientCertificate)
            });

            // Then the server saw the certificate of the client that is of the family of the policy
            const expected = forCurve ? clientEc.certificate : clientRsa.certificate;
            should(clientCertificates.length).be.greaterThan(0);
            for (const certificate of clientCertificates) {
                should(certificate?.equals(expected)).eql(true);
            }
        });
    }

    for (const securityPolicy of [SecurityPolicy.Basic256Sha256, SecurityPolicy.ECC_nistP256]) {
        it(`RR-2G a client with no certificate for ${securityPolicy.split("#")[1]} is refused by the client itself`, async () => {
            // Given a client that gives its identity by policy, with a certificate of the other family
            const forCurve = securityPolicy === SecurityPolicy.ECC_nistP256;
            const server = await makeIdentity(forCurve ? "prime256v1" : null, "one-server");
            const client = await makeIdentity(forCurve ? null : "prime256v1", "other-family-client");
            let error: Error | undefined;

            await performTest({
                securityMode: MessageSecurityMode.SignAndEncrypt,
                securityPolicy,
                clientCertificate: client.certificate,
                clientPrivateKey: client.privateKey,
                clientIdentityByPolicy: true,
                serverCertificate: server.certificate,
                serverPrivateKey: server.privateKey,
                shouldFailAtClientConnection: true,
                onClientConnectionError: (err) => {
                    error = err;
                }
            });

            should(error?.message).match(/the client has no certificate for the security policy/);
        });
    }

    for (const securityPolicy of [SecurityPolicy.Basic256Sha256, SecurityPolicy.ECC_nistP256]) {
        it(`RR-2H a client that cannot give its identity for ${securityPolicy.split("#")[1]} reports the error of its parent`, async () => {
            const forCurve = securityPolicy === SecurityPolicy.ECC_nistP256;
            const server = await makeIdentity(forCurve ? "prime256v1" : null, "one-server");
            const client = await makeIdentity(forCurve ? "prime256v1" : null, "failing-client");
            let error: Error | undefined;

            await performTest({
                securityMode: MessageSecurityMode.SignAndEncrypt,
                securityPolicy,
                clientCertificate: client.certificate,
                clientPrivateKey: client.privateKey,
                clientIdentityByPolicy: true,
                clientIdentityError: new Error("the key store of the client is locked"),
                serverCertificate: server.certificate,
                serverPrivateKey: server.privateKey,
                shouldFailAtClientConnection: true,
                onClientConnectionError: (err) => {
                    error = err;
                }
            });

            should(error?.message).eql("the key store of the client is locked");
        });
    }

    it("RR-005 the nonces of the client and of the server have the secureChannelNonceLength of the policy", async () => {
        // Given a policy whose nonce length is not the length of its symmetric key
        // the client and the server of this suite load node-opcua-secure-channel from its build: the
        // two names give the same factory
        const factories = [getCryptoFactory, getCryptoFactoryOfServer].map((get) => {
            const cryptoFactory = get(SecurityPolicy.Basic256Sha256);
            if (!cryptoFactory) {
                throw new Error("no crypto factory");
            }
            should(cryptoFactory.symmetricKeyLength).eql(32);
            should(cryptoFactory.secureChannelNonceLength).be.undefined();
            return cryptoFactory;
        });
        const nonceLengths: { client?: number; server?: number }[] = [];
        for (const cryptoFactory of factories) {
            cryptoFactory.secureChannelNonceLength = 48;
        }
        try {
            // When a client and a server open a channel and exchange a message
            await performTest1(
                2048,
                2048,
                MessageSecurityMode.SignAndEncrypt,
                SecurityPolicy.Basic256Sha256,
                (request, response) => {
                    nonceLengths.push({
                        client: (request as OpenSecureChannelRequest).clientNonce?.length,
                        server: (response as OpenSecureChannelResponse).serverNonce?.length
                    });
                }
            );
        } finally {
            for (const cryptoFactory of factories) {
                delete cryptoFactory.secureChannelNonceLength;
            }
        }

        // Then the server took the nonce of the client, and the two nonces have that length
        should(nonceLengths.length).be.greaterThan(0);
        for (const lengths of nonceLengths) {
            should(lengths).eql({ client: 48, server: 48 });
        }
    });

    it("RR-003 client & server channel  - A", async () => {
        await performTest1(2048, 2048, MessageSecurityMode.Sign, SecurityPolicy.Basic256);
    });

    console.log("set NODE_NO_SUPPORT_SECURITY_BASIC128RSA15 variable to ignore Basic128Rsa15 tests");
    let index = 4;
    for (const sizeC of [1024, 2048, 3072, 4096]) {
        for (const sizeS of [1024, 2048, 3072, 4096]) {
            for (const mode of [MessageSecurityMode.Sign, MessageSecurityMode.SignAndEncrypt]) {
                for (const policy of [
                    NODE_NO_SUPPORT_SECURITY_BASIC128RSA15 ? SecurityPolicy.Basic256Sha256 : SecurityPolicy.Basic128Rsa15,
                    // xx SecurityPolicy.Basic128,
                    // Xx SecurityPolicy.Basic192,
                    // Xs SecurityPolicy.Basic192Rsa15,
                    SecurityPolicy.Basic256Sha256,
                    SecurityPolicy.Aes128_Sha256_RsaOaep,
                    SecurityPolicy.Aes256_Sha256_RsaPss,
                    SecurityPolicy.Basic256
                ]) {
                    it(
                        `RR-${(index++).toString().padStart(3, "0")}` +
                            " client & server channel  - " +
                            sizeC +
                            " " +
                            sizeS +
                            " " +
                            policy,
                        async () => {
                            await performTest1(sizeC, sizeS, mode, policy);
                        }
                    );
                }
            }
        }
    }
});

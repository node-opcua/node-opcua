import fs from "node:fs";
import {
    AttributeIds,
    DataType,
    DiskCertificateKeyPairProvider,
    type EndpointDescription,
    MessageSecurityMode,
    nodesets,
    OPCUACertificateManager,
    OPCUAClient,
    type OPCUAClientOptions,
    OPCUAServer,
    SecurityPolicy,
    StatusCodes,
    type UserIdentityInfo,
    UserTokenType
} from "node-opcua";
import {
    CertificatePurpose,
    convertPEMtoDER,
    createSelfSignedCertificate,
    exploreCertificate,
    generatePrivateKey,
    privateKeyToPEM,
    split_der
} from "node-opcua-crypto";
import { getStructureTypeConstructor } from "node-opcua-factory";
import { describeWithLeakDetector as describe } from "node-opcua-leak-detector";
import should from "should";
import "mocha";
import { scratch } from "../../test_helpers/paths.js";

const port = 2614;
const portOfSecondServer = 2615;
const portOfServerWithNoAnonymous = 2616;
const portOfCurveServer = 2617;
const portOfCurveOnlyServer = 2618;

const userManager = {
    isValidUser(userName: string, password: string) {
        return userName === "user1" && password === "password1";
    }
};

/** the family of the key of the first certificate of an endpoint description: "rsa" or "ec" */
function keyTypeOf(endpoint: EndpointDescription): string {
    const leaf = split_der(endpoint.serverCertificate as Buffer)[0];
    return exploreCertificate(leaf).tbsCertificate.subjectPublicKeyInfo.keyType ?? "";
}

/** a self-signed application certificate with a key on the curve P-256, in two files of `folder` */
async function makeCurveIdentity(folder: string, name: string) {
    const applicationUri = `urn:ecc-two-certificates-test:${name}`;
    const cryptoKey = await generatePrivateKey({ type: "ec", namedCurve: "prime256v1" } as never);
    const { privPem } = await privateKeyToPEM(cryptoKey);
    const { cert } = await createSelfSignedCertificate({
        privateKey: cryptoKey,
        subject: `CN=ecc-two-certificates-test-${name}`,
        applicationUri,
        purpose: CertificatePurpose.ForApplication
    });
    const certificateFile = `${folder}/${name}_certificate.pem`;
    const privateKeyFile = `${folder}/${name}_private_key.pem`;
    fs.writeFileSync(certificateFile, cert);
    fs.writeFileSync(privateKeyFile, privPem);
    return { applicationUri, certificateFile, privateKeyFile };
}

describe("a server with an RSA certificate and a certificate on a curve (experimental)", function (this: Mocha.Suite) {
    this.timeout(120 * 1000);

    const tmpFolder = scratch("tmp_ecc_two_certificates");
    const endpointUrl = `opc.tcp://localhost:${port}`;
    let server: OPCUAServer;
    let serverCertificateManager: OPCUACertificateManager;
    let clientCertificateManager: OPCUACertificateManager;
    let userCertificateManager: OPCUACertificateManager;

    /** a self-signed certificate of a user, and its private key in PEM */
    async function makeUser(algorithm: number | { type: "ec"; namedCurve: "prime256v1" }, name: string) {
        const cryptoKey = await generatePrivateKey(algorithm as never);
        const { privPem } = await privateKeyToPEM(cryptoKey);
        const { cert } = await createSelfSignedCertificate({
            privateKey: cryptoKey,
            subject: `CN=${name}`,
            purpose: CertificatePurpose.ForUserAuthentication
        });
        return { certificateData: convertPEMtoDER(cert), privateKey: privPem };
    }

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
        userCertificateManager = new OPCUACertificateManager({ rootFolder: `${tmpFolder}/user-pki` });
        // Given a server with its default certificate (an RSA key), that is asked for an RSA policy
        // and for ECC_nistP256: the options name no second certificate
        server = new OPCUAServer({
            port,
            nodeset_filename: [nodesets.standard],
            serverCertificateManager,
            userCertificateManager,
            userManager,
            securityPolicies: [SecurityPolicy.Basic256Sha256, SecurityPolicy.ECC_nistP256]
        });
        await server.initialize();
        await server.start();
    });
    after(async () => {
        await server.shutdown();
        serverCertificateManager.dispose();
        clientCertificateManager.dispose();
        userCertificateManager.dispose();
    });

    async function withClient<T>(options: OPCUAClientOptions, action: (client: OPCUAClient) => Promise<T>): Promise<T> {
        const client = OPCUAClient.create({
            clientCertificateManager,
            connectionStrategy: { maxRetry: 0 },
            endpointMustExist: false,
            ...options
        });
        await client.connect(endpointUrl);
        try {
            return await action(client);
        } finally {
            await client.disconnect();
        }
    }
    async function readServerState(client: OPCUAClient, userIdentity: UserIdentityInfo): Promise<number> {
        const session = await client.createSession(userIdentity);
        try {
            const dataValue = await session.read({ nodeId: "i=2259", attributeId: AttributeIds.Value });
            should(dataValue.statusCode.isGood()).eql(true);
            return dataValue.value.value as number;
        } finally {
            await session.close();
        }
    }
    async function curveClientOptions(name: string): Promise<OPCUAClientOptions> {
        const identity = await makeCurveIdentity(tmpFolder, name);
        return {
            applicationUri: identity.applicationUri,
            certificateFile: identity.certificateFile,
            privateKeyFile: identity.privateKeyFile,
            securityMode: MessageSecurityMode.SignAndEncrypt,
            securityPolicy: SecurityPolicy.ECC_nistP256
        };
    }

    it("TWO-1 the server makes a slot, a key and a certificate for ECC_nistP256 in its certificate store", async () => {
        // Then the store has a slot for the certificate type, with a self-signed certificate
        const slot = serverCertificateManager.getSlot("EccNistP256");
        should(slot?.isDefault).eql(false);
        should(await slot?.getStatus()).eql("selfSigned");
        should(fs.existsSync(`${tmpFolder}/server-pki/own/ecc-nistP256/private/private_key.pem`)).eql(true);
        // and the RSA key of the store did not move
        should(fs.existsSync(`${tmpFolder}/server-pki/own/private/private_key.pem`)).eql(true);

        // and each endpoint description has the certificate of its policy
        const endpoints = await withClient({}, (client) => client.getEndpoints());
        const keyTypesOf = (policy: SecurityPolicy) => [
            ...new Set(endpoints.filter((endpoint) => endpoint.securityPolicyUri === policy).map(keyTypeOf))
        ];
        should(keyTypesOf(SecurityPolicy.ECC_nistP256)).eql(["ec"]);
        should(keyTypesOf(SecurityPolicy.Basic256Sha256)).eql(["rsa"]);
        should(keyTypesOf(SecurityPolicy.None)).eql(["rsa"]);
    });

    it("TWO-2 a client with an RSA key and a client with a key on the curve have a session at the same time", async () => {
        const curveOptions = await curveClientOptions("client-same-time");
        const states = await withClient(
            { securityMode: MessageSecurityMode.SignAndEncrypt, securityPolicy: SecurityPolicy.Basic256Sha256 },
            (rsaClient) =>
                withClient(curveOptions, async (curveClient) => {
                    const rsaSession = await rsaClient.createSession({ type: UserTokenType.Anonymous });
                    const curveSession = await curveClient.createSession({ type: UserTokenType.Anonymous });
                    try {
                        const read = { nodeId: "i=2259", attributeId: AttributeIds.Value };
                        return [(await rsaSession.read(read)).value.value, (await curveSession.read(read)).value.value];
                    } finally {
                        await rsaSession.close();
                        await curveSession.close();
                    }
                })
        );
        should(states).eql([0, 0]);
    });

    it("TWO-3 a user name and a password work on a channel with an RSA policy", async () => {
        // the user token policy of this endpoint names Basic256Sha256: the password goes with RSA
        const state = await withClient(
            { securityMode: MessageSecurityMode.SignAndEncrypt, securityPolicy: SecurityPolicy.Basic256Sha256 },
            (client) => readServerState(client, { type: UserTokenType.UserName, userName: "user1", password: "password1" })
        );
        should(state).eql(0);
    });

    it("TWO-4 a user name and a password work on a channel with no security: the password goes with the RSA certificate", async () => {
        const state = await withClient({}, (client) =>
            readServerState(client, { type: UserTokenType.UserName, userName: "user1", password: "password1" })
        );
        should(state).eql(0);
    });

    it("TWO-5 a wrong password is refused on a channel with no security", async () => {
        let error: Error | undefined;
        try {
            await withClient({}, (client) =>
                readServerState(client, { type: UserTokenType.UserName, userName: "user1", password: "wrong" })
            );
        } catch (err) {
            error = err as Error;
        }
        should(error?.message).match(/BadUserAccessDenied|BadIdentityTokenRejected/);
    });

    for (const securityMode of [MessageSecurityMode.Sign, MessageSecurityMode.SignAndEncrypt]) {
        it(`TWO-6 a user name and a password work on a channel with ECC_nistP256: ${MessageSecurityMode[securityMode]}`, async () => {
            const curveOptions = { ...(await curveClientOptions(`client-username-${securityMode}`)), securityMode };
            const state = await withClient(curveOptions, (client) =>
                readServerState(client, { type: UserTokenType.UserName, userName: "user1", password: "password1" })
            );
            should(state).eql(0);
        });
    }

    it("TWO-6b a wrong password is refused on a channel with ECC_nistP256, and the next good one is taken", async () => {
        const curveOptions = await curveClientOptions("client-wrong-password");
        await withClient(curveOptions, async (client) => {
            let error: Error | undefined;
            try {
                await readServerState(client, { type: UserTokenType.UserName, userName: "user1", password: "wrong" });
            } catch (err) {
                error = err as Error;
            }
            should(error?.message).match(/BadUserAccessDenied/);
            should(await readServerState(client, { type: UserTokenType.UserName, userName: "user1", password: "password1" })).eql(
                0
            );
        });
    });

    it("TWO-6c the user of a session changes three times: each ActivateSession has a new ephemeral key", async () => {
        const curveOptions = await curveClientOptions("client-change-user");
        await withClient(curveOptions, async (client) => {
            const session = await client.createSession({ type: UserTokenType.UserName, userName: "user1", password: "password1" });
            try {
                const read = async () => (await session.read({ nodeId: "i=2259", attributeId: AttributeIds.Value })).value.value;
                const user1 = { type: UserTokenType.UserName as const, userName: "user1", password: "password1" };
                // When the same user name is given again, then anonymous, then the user name again
                should((await session.changeUser(user1)).isGood()).eql(true);
                should((await session.changeUser({ type: UserTokenType.Anonymous })).isGood()).eql(true);
                should((await session.changeUser(user1)).isGood()).eql(true);
                should(await read()).eql(0);
                // and a wrong password after that is refused: the session keeps its user
                should(await session.changeUser({ ...user1, password: "wrong" })).eql(StatusCodes.BadUserAccessDenied);
                should(await read()).eql(0);
                // and the good password is taken again, with the ephemeral key that was not accepted
                should((await session.changeUser(user1)).isGood()).eql(true);
            } finally {
                await session.close();
            }
        });
    });

    it("TWO-7 a second server on the same certificate store uses the same two certificates", async () => {
        const certificatesOfFirst = (await withClient({}, (client) => client.getEndpoints())).map((e) => e.serverCertificate);
        // a server disposes its certificate store when it stops: the second one has its own object
        // for the same folder, as a server that starts again has
        const sameStore = new OPCUACertificateManager({
            rootFolder: `${tmpFolder}/server-pki`,
            automaticallyAcceptUnknownCertificate: true
        });
        const second = new OPCUAServer({
            port: portOfSecondServer,
            nodeset_filename: [nodesets.standard],
            serverCertificateManager: sameStore,
            securityPolicies: [SecurityPolicy.Basic256Sha256, SecurityPolicy.ECC_nistP256]
        });
        try {
            await second.initialize();
            const certificatesOfSecond = second.endpoints.flatMap((endpoint) =>
                endpoint.endpointDescriptions().map((description) => description.serverCertificate)
            );
            should(certificatesOfSecond.length).be.greaterThan(0);
            for (const certificate of certificatesOfSecond) {
                should(certificatesOfFirst.some((other) => !!other && !!certificate && other.equals(certificate))).eql(true);
            }
        } finally {
            await second.shutdown();
            sameStore.dispose();
        }
    });

    it("TWO-8 a server that does not allow the anonymous token has sessions with a user name on ECC_nistP256", async () => {
        const strictCertificateManager = new OPCUACertificateManager({
            rootFolder: `${tmpFolder}/strict-server-pki`,
            automaticallyAcceptUnknownCertificate: true
        });
        const strict = new OPCUAServer({
            port: portOfServerWithNoAnonymous,
            nodeset_filename: [nodesets.standard],
            serverCertificateManager: strictCertificateManager,
            userManager,
            allowAnonymous: false,
            securityPolicies: [SecurityPolicy.Basic256Sha256, SecurityPolicy.ECC_nistP256]
        });
        try {
            await strict.initialize();
            await strict.start();
            const client = OPCUAClient.create({
                clientCertificateManager,
                connectionStrategy: { maxRetry: 0 },
                endpointMustExist: false,
                ...(await curveClientOptions("client-strict"))
            });
            await client.connect(`opc.tcp://localhost:${portOfServerWithNoAnonymous}`);
            try {
                // Then a user name works
                should(
                    await readServerState(client, { type: UserTokenType.UserName, userName: "user1", password: "password1" })
                ).eql(0);
                // and the anonymous token is not offered
                let error: Error | undefined;
                try {
                    await readServerState(client, { type: UserTokenType.Anonymous });
                } catch (err) {
                    error = err as Error;
                }
                should(error?.message).match(/only accepts/);
            } finally {
                await client.disconnect();
            }
        } finally {
            await strict.shutdown();
            strictCertificateManager.dispose();
        }
    });

    it("TWO-9 a server whose own certificate is on a curve gets its RSA certificate from the store", async () => {
        // Given a server with a certificate on a curve in two files, that is also asked for an RSA policy
        const curveCertificateManager = new OPCUACertificateManager({
            rootFolder: `${tmpFolder}/curve-server-pki`,
            automaticallyAcceptUnknownCertificate: true
        });
        const identity = await makeCurveIdentity(tmpFolder, "curve-server");
        const curveServer = new OPCUAServer({
            port: portOfCurveServer,
            nodeset_filename: [nodesets.standard],
            serverInfo: { applicationUri: identity.applicationUri },
            certificateFile: identity.certificateFile,
            privateKeyFile: identity.privateKeyFile,
            serverCertificateManager: curveCertificateManager,
            userManager,
            securityPolicies: [SecurityPolicy.Basic256Sha256, SecurityPolicy.ECC_nistP256]
        });
        try {
            await curveServer.initialize();
            const descriptions = curveServer.endpoints.flatMap((endpoint) => endpoint.endpointDescriptions());
            const keyTypesOf = (policy: SecurityPolicy) => [
                ...new Set(descriptions.filter((d) => d.securityPolicyUri === policy).map(keyTypeOf))
            ];
            // Then each policy has the certificate of its family, and no security has the RSA one
            should(keyTypesOf(SecurityPolicy.ECC_nistP256)).eql(["ec"]);
            should(keyTypesOf(SecurityPolicy.Basic256Sha256)).eql(["rsa"]);
            should(keyTypesOf(SecurityPolicy.None)).eql(["rsa"]);

            // and a password on a channel with no security is read with the key of that RSA certificate
            await curveServer.start();
            const client = OPCUAClient.create({
                clientCertificateManager,
                connectionStrategy: { maxRetry: 0 },
                endpointMustExist: false
            });
            await client.connect(`opc.tcp://localhost:${portOfCurveServer}`);
            try {
                const state = await readServerState(client, {
                    type: UserTokenType.UserName,
                    userName: "user1",
                    password: "password1"
                });
                should(state).eql(0);
            } finally {
                await client.disconnect();
            }
        } finally {
            await curveServer.shutdown();
            curveCertificateManager.dispose();
        }
    });

    it("TWO-10 a server with one certificate, on a curve, has a session on a channel with no security", async () => {
        // Given a server that is asked for ECC_nistP256 only: it gets no RSA certificate
        const curveOnlyCertificateManager = new OPCUACertificateManager({
            rootFolder: `${tmpFolder}/curve-only-server-pki`,
            automaticallyAcceptUnknownCertificate: true
        });
        const identity = await makeCurveIdentity(tmpFolder, "curve-only-server");
        const curveOnlyServer = new OPCUAServer({
            port: portOfCurveOnlyServer,
            nodeset_filename: [nodesets.standard],
            serverInfo: { applicationUri: identity.applicationUri },
            certificateFile: identity.certificateFile,
            privateKeyFile: identity.privateKeyFile,
            serverCertificateManager: curveOnlyCertificateManager,
            securityPolicies: [SecurityPolicy.ECC_nistP256]
        });
        try {
            await curveOnlyServer.initialize();
            await curveOnlyServer.start();
            const client = OPCUAClient.create({
                clientCertificateManager,
                connectionStrategy: { maxRetry: 0 },
                endpointMustExist: false
            });
            await client.connect(`opc.tcp://localhost:${portOfCurveOnlyServer}`);
            try {
                should(await readServerState(client, { type: UserTokenType.Anonymous })).eql(0);
            } finally {
                await client.disconnect();
            }
        } finally {
            await curveOnlyServer.shutdown();
            curveOnlyCertificateManager.dispose();
        }
    });

    it("TWO-11 a user certificate with a key on the curve opens a session on a channel with ECC_nistP256", async () => {
        // Given a user certificate on the curve P-256 that the server trusts
        const user = await makeUser({ type: "ec", namedCurve: "prime256v1" }, "ecc-user");
        await userCertificateManager.trustCertificate(user.certificateData);

        const state = await withClient(await curveClientOptions("client-user-certificate"), (client) =>
            readServerState(client, { type: UserTokenType.Certificate, ...user })
        );
        should(state).eql(0);
    });

    it("TWO-12 a user certificate that the server does not trust is refused on a channel with ECC_nistP256", async () => {
        const user = await makeUser({ type: "ec", namedCurve: "prime256v1" }, "ecc-user-unknown");
        let error: Error | undefined;
        try {
            await withClient(await curveClientOptions("client-user-unknown"), (client) =>
                readServerState(client, { type: UserTokenType.Certificate, ...user })
            );
        } catch (err) {
            error = err as Error;
        }
        should(error?.message).match(/BadIdentityTokenRejected/);
    });

    it("TWO-13 a user certificate with an RSA key opens a session on a channel with ECC_nistP256", async () => {
        // the endpoint has a second user certificate policy, with an RSA policy of the server
        const user = await makeUser(2048, "rsa-user");
        await userCertificateManager.trustCertificate(user.certificateData);
        const state = await withClient(await curveClientOptions("client-user-rsa"), (client) =>
            readServerState(client, { type: UserTokenType.Certificate, ...user })
        );
        should(state).eql(0);
    });

    it("TWO-17 a client with the default check of the endpoint connects with ECC_nistP256", async () => {
        // every other test here sets endpointMustExist to false: this one has the default, and the
        // URL that the server gives
        const store = new OPCUACertificateManager({
            rootFolder: `${tmpFolder}/client-default-endpoint-pki`,
            automaticallyAcceptUnknownCertificate: true
        });
        const client = OPCUAClient.create({
            clientCertificateManager: store,
            connectionStrategy: { maxRetry: 0 },
            securityMode: MessageSecurityMode.SignAndEncrypt,
            securityPolicy: SecurityPolicy.ECC_nistP256
        });
        try {
            await client.connect(server.getEndpointUrl());
            should(await readServerState(client, { type: UserTokenType.UserName, userName: "user1", password: "password1" })).eql(
                0
            );
        } finally {
            await client.disconnect();
            store.dispose();
        }
    });

    it("TWO-18 a client that has its key from certificateKeyPairProvider gets no second certificate", async () => {
        // Given a client with an RSA certificate in a provider of its own, that asks for ECC_nistP256
        const cryptoKey = await generatePrivateKey(2048 as never);
        const { privPem } = await privateKeyToPEM(cryptoKey);
        const { cert } = await createSelfSignedCertificate({
            privateKey: cryptoKey,
            subject: "CN=client-own-provider",
            applicationUri: "urn:ecc-two-certificates-test:client-own-provider",
            purpose: CertificatePurpose.ForApplication
        });
        fs.writeFileSync(`${tmpFolder}/own_provider_certificate.pem`, cert);
        fs.writeFileSync(`${tmpFolder}/own_provider_private_key.pem`, privPem);
        const store = new OPCUACertificateManager({
            rootFolder: `${tmpFolder}/client-own-provider-pki`,
            automaticallyAcceptUnknownCertificate: true
        });
        const client = OPCUAClient.create({
            applicationUri: "urn:ecc-two-certificates-test:client-own-provider",
            clientCertificateManager: store,
            certificateKeyPairProvider: new DiskCertificateKeyPairProvider(
                `${tmpFolder}/own_provider_certificate.pem`,
                `${tmpFolder}/own_provider_private_key.pem`
            ),
            connectionStrategy: { maxRetry: 0 },
            endpointMustExist: false,
            securityMode: MessageSecurityMode.SignAndEncrypt,
            securityPolicy: SecurityPolicy.ECC_nistP256
        });
        let error: Error | undefined;
        try {
            await client.connect(endpointUrl);
        } catch (err) {
            error = err as Error;
        } finally {
            await client.disconnect();
        }
        // Then it stops with the message of before, and its store gets no slot
        should(error?.message).match(/needs a private key on an elliptic curve/);
        should(store.getSlot("EccNistP256")).eql(undefined);
        store.dispose();
    });

    it("TWO-19 a client whose last ActivateSession answer was lost gets a new session at the next reconnection", async () => {
        const curveOptions = await curveClientOptions("client-lost-answer");
        const client = OPCUAClient.create({
            clientCertificateManager,
            endpointMustExist: false,
            ...curveOptions,
            connectionStrategy: { maxRetry: 20, initialDelay: 100, maxDelay: 500 }
        });
        await client.connect(endpointUrl);
        try {
            const user1 = { type: UserTokenType.UserName as const, userName: "user1", password: "password1" };
            const session = await client.createSession(user1);
            const internal = session as unknown as { _serverEphemeralKey: unknown };
            // Given a session whose client has the ephemeral key of before the last ActivateSession:
            // the server gave a new one, as when the answer is lost
            const keyOfBefore = internal._serverEphemeralKey;
            should((await session.changeUser(user1)).isGood()).eql(true);
            should(internal._serverEphemeralKey).not.eql(keyOfBefore);
            internal._serverEphemeralKey = keyOfBefore;
            const sessionIdOfBefore = session.sessionId.toString();

            // When the connection breaks
            const restored = new Promise<void>((resolve) => session.once("session_restored", () => resolve()));
            const socket = (
                client as unknown as { _secureChannel: { getTransport(): { _socket: import("node:net").Socket } } }
            )._secureChannel.getTransport()._socket;
            socket.end();
            socket.destroy();
            socket.emit("error", new Error("ECONNRESET"));
            await restored;

            // Then the session cannot be activated again with the key of before, and the client
            // makes a new session with the same user
            should(session.sessionId.toString()).not.eql(sessionIdOfBefore);
            const dataValue = await session.read({ nodeId: "i=2259", attributeId: AttributeIds.Value });
            should(dataValue.statusCode.isGood()).eql(true);
            await session.close();
        } finally {
            await client.disconnect();
        }
    });

    it("TWO-20 an ECDHPolicyUri that names an RSA policy does not stop an ActivateSession on an RSA channel", async () => {
        const client = OPCUAClient.create({
            clientCertificateManager,
            connectionStrategy: { maxRetry: 0 },
            endpointMustExist: false,
            securityMode: MessageSecurityMode.SignAndEncrypt,
            securityPolicy: SecurityPolicy.Basic256Sha256
        });
        // Given a client that names the policy of its channel in the additional header of each
        // ActivateSession, as a client of another stack can do
        const internal = client as unknown as {
            performMessageTransaction: (request: { requestHeader: { additionalHeader: unknown } }, callback: unknown) => void;
        };
        const performMessageTransaction = internal.performMessageTransaction.bind(client);
        internal.performMessageTransaction = (request, callback) => {
            if (request.constructor.name === "ActivateSessionRequest") {
                request.requestHeader.additionalHeader = new (getStructureTypeConstructor("AdditionalParametersType"))({
                    parameters: [
                        {
                            key: { name: "ECDHPolicyUri" },
                            value: { dataType: DataType.String, value: SecurityPolicy.Basic256Sha256 }
                        }
                    ]
                });
            }
            performMessageTransaction(request, callback);
        };
        await client.connect(endpointUrl);
        try {
            should(await readServerState(client, { type: UserTokenType.UserName, userName: "user1", password: "password1" })).eql(
                0
            );
        } finally {
            await client.disconnect();
        }
    });

    it("TWO-21 the client names its policy in ECDHPolicyUri in each ActivateSession on a channel with ECC_nistP256", async () => {
        // a server can give its next ephemeral key only when the client asks for it (OPC 10000-6, 6.8.2)
        const namedPolicies: (string | undefined)[] = [];
        const spy = (client: OPCUAClient) => {
            const internal = client as unknown as {
                performMessageTransaction: (
                    request: {
                        requestHeader: {
                            additionalHeader: { parameters?: { key: { name: string }; value: { value: string } }[] } | null;
                        };
                    },
                    callback: unknown
                ) => void;
            };
            const performMessageTransaction = internal.performMessageTransaction.bind(client);
            internal.performMessageTransaction = (request, callback) => {
                if (request.constructor.name === "ActivateSessionRequest") {
                    const parameter = (request.requestHeader.additionalHeader?.parameters || []).find(
                        (entry) => entry.key.name === "ECDHPolicyUri"
                    );
                    namedPolicies.push(parameter?.value.value);
                }
                performMessageTransaction(request, callback);
            };
        };
        const user1 = { type: UserTokenType.UserName as const, userName: "user1", password: "password1" };

        // Given a client on a channel with ECC_nistP256: two ActivateSession, each names the policy
        await withClient(await curveClientOptions("client-names-policy"), async (client) => {
            spy(client);
            const session = await client.createSession(user1);
            should((await session.changeUser(user1)).isGood()).eql(true);
            await session.close();
        });
        should(namedPolicies).eql([SecurityPolicy.ECC_nistP256, SecurityPolicy.ECC_nistP256]);

        // and a client on a channel with an RSA policy names nothing, as before
        namedPolicies.length = 0;
        await withClient(
            { securityMode: MessageSecurityMode.SignAndEncrypt, securityPolicy: SecurityPolicy.Basic256Sha256 },
            async (client) => {
                spy(client);
                const session = await client.createSession(user1);
                await session.close();
            }
        );
        should(namedPolicies).eql([undefined]);
    });

    describe("a client with a certificate for each family of key", () => {
        let twoCertificatesStore: OPCUACertificateManager;
        before(() => {
            twoCertificatesStore = new OPCUACertificateManager({
                rootFolder: `${tmpFolder}/client-two-certificates-pki`,
                automaticallyAcceptUnknownCertificate: true
            });
        });
        after(() => {
            twoCertificatesStore.dispose();
        });

        it("TWO-14 a client with its default certificate (an RSA key) has a session with ECC_nistP256", async () => {
            // Given a client that names no certificate: its default one has an RSA key
            const states = await withClient(
                {
                    clientCertificateManager: twoCertificatesStore,
                    securityMode: MessageSecurityMode.SignAndEncrypt,
                    securityPolicy: SecurityPolicy.ECC_nistP256
                },
                async (client) => [
                    await readServerState(client, { type: UserTokenType.Anonymous }),
                    await readServerState(client, { type: UserTokenType.UserName, userName: "user1", password: "password1" })
                ]
            );
            should(states).eql([0, 0]);
            // Then its certificate store has a slot with a self-signed certificate on the curve
            should(await twoCertificatesStore.getSlot("EccNistP256")?.getStatus()).eql("selfSigned");
            should(fs.existsSync(`${tmpFolder}/client-two-certificates-pki/own/ecc-nistP256/private/private_key.pem`)).eql(true);
        });

        it("TWO-15 the same client store serves an RSA policy and no security with its RSA certificate", async () => {
            for (const options of [
                { securityMode: MessageSecurityMode.SignAndEncrypt, securityPolicy: SecurityPolicy.Basic256Sha256 },
                {}
            ]) {
                const state = await withClient({ clientCertificateManager: twoCertificatesStore, ...options }, (client) =>
                    readServerState(client, { type: UserTokenType.UserName, userName: "user1", password: "password1" })
                );
                should(state).eql(0);
            }
        });

        it("TWO-16 a client whose own certificate is on a curve has a session with an RSA policy", async () => {
            const curveStore = new OPCUACertificateManager({
                rootFolder: `${tmpFolder}/client-curve-first-pki`,
                automaticallyAcceptUnknownCertificate: true
            });
            try {
                const curveOptions = await curveClientOptions("client-curve-first");
                const state = await withClient(
                    {
                        ...curveOptions,
                        clientCertificateManager: curveStore,
                        securityMode: MessageSecurityMode.SignAndEncrypt,
                        securityPolicy: SecurityPolicy.Basic256Sha256
                    },
                    (client) => readServerState(client, { type: UserTokenType.UserName, userName: "user1", password: "password1" })
                );
                should(state).eql(0);
                should(await curveStore.getSlot("RsaSha256")?.getStatus()).eql("selfSigned");
            } finally {
                curveStore.dispose();
            }
        });
    });
});

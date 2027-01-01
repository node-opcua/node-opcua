import { X509Certificate } from "node:crypto";
import type { EventEmitter } from "node:events";
import fs from "node:fs";
import {
    AttributeIds,
    type ClientSession,
    DiskCertificateKeyPairProvider,
    MessageSecurityMode,
    nodesets,
    OPCUACertificateManager,
    OPCUAClient,
    type OPCUAClientOptions,
    OPCUAServer,
    SecurityPolicy,
    type UserIdentityInfo,
    UserTokenType
} from "node-opcua";
import {
    CertificatePurpose,
    convertPEMtoDER,
    createSelfSignedCertificate,
    generatePrivateKey,
    privateKeyToPEM,
    split_der
} from "node-opcua-crypto";
import { describeWithLeakDetector as describe } from "node-opcua-leak-detector";
import should from "should";
import "mocha";
import { scratch } from "../../test_helpers/paths.js";
import { waitForEvent } from "../../test_helpers/utils.js";

const port = 5923;
const portOfCurveServer = 5924;

type Curve = "prime256v1" | "secp384r1";
const user1 = { type: UserTokenType.UserName as const, userName: "user1", password: "password1" };
const userManager = {
    isValidUser: (userName: string, password: string) => userName === user1.userName && password === user1.password
};
const readState = { nodeId: "i=2259", attributeId: AttributeIds.Value };

/** the curve of the first certificate of a chain, and undefined for an RSA key */
const curveOf = (chain: Buffer | null | undefined) =>
    new X509Certificate(split_der(chain as Buffer)[0]).publicKey.asymmetricKeyDetails?.namedCurve;

async function makeCertificate(algorithm: number | Curve, name: string, purpose: CertificatePurpose) {
    const applicationUri = `urn:ecc-nistp384-test:${name}`;
    const cryptoKey = await generatePrivateKey(
        (typeof algorithm === "number" ? algorithm : { type: "ec", namedCurve: algorithm }) as never
    );
    const { privPem } = await privateKeyToPEM(cryptoKey);
    const { cert } = await createSelfSignedCertificate({ privateKey: cryptoKey, subject: `CN=${name}`, applicationUri, purpose });
    return { applicationUri, cert, privPem };
}

describe("sessions with the policies on the curve nistP384 (experimental)", function (this: Mocha.Suite) {
    this.timeout(120 * 1000);

    const tmpFolder = scratch("tmp_ecc_nistp384");
    const endpointUrl = `opc.tcp://localhost:${port}`;
    const managers: OPCUACertificateManager[] = [];
    let server: OPCUAServer;
    let serverCertificateManager: OPCUACertificateManager;
    let clientCertificateManager: OPCUACertificateManager;
    let userCertificateManager: OPCUACertificateManager;

    function makeManager(name: string) {
        const manager = new OPCUACertificateManager({
            rootFolder: `${tmpFolder}/${name}`,
            automaticallyAcceptUnknownCertificate: name !== "user-pki"
        });
        managers.push(manager);
        return manager;
    }

    before(async () => {
        fs.rmSync(tmpFolder, { recursive: true, force: true });
        fs.mkdirSync(tmpFolder, { recursive: true });
        serverCertificateManager = makeManager("server-pki");
        clientCertificateManager = makeManager("client-pki");
        userCertificateManager = makeManager("user-pki");
        // Given a server with its default RSA certificate, that is asked for policies with three kinds of key
        server = new OPCUAServer({
            port,
            nodeset_filename: [nodesets.standard],
            serverCertificateManager,
            userCertificateManager,
            userManager,
            defaultSecureTokenLifetime: 4000,
            securityPolicies: [
                SecurityPolicy.Basic256Sha256,
                SecurityPolicy.ECC_nistP256_AesGcm,
                SecurityPolicy.ECC_nistP384_AesGcm,
                SecurityPolicy.ECC_nistP384_ChaChaPoly
            ]
        });
        await server.initialize();
        await server.start();
    });
    after(async () => {
        await server.shutdown();
        for (const manager of managers) {
            manager.dispose();
        }
    });

    /** a client with the RSA certificate of its store: it makes the certificate of the policy */
    async function withClient<T>(
        options: OPCUAClientOptions,
        action: (client: OPCUAClient) => Promise<T>,
        url = endpointUrl
    ): Promise<T> {
        const client = OPCUAClient.create({
            clientCertificateManager,
            connectionStrategy: { maxRetry: 0 },
            endpointMustExist: false,
            securityMode: options.securityPolicy ? MessageSecurityMode.SignAndEncrypt : MessageSecurityMode.None,
            ...options
        });
        try {
            await client.connect(url);
            return await action(client);
        } finally {
            await client.disconnect();
        }
    }
    async function withSession<T>(client: OPCUAClient, user: UserIdentityInfo, action: (session: ClientSession) => Promise<T>) {
        const session = await client.createSession(user);
        try {
            return await action(session);
        } finally {
            await session.close();
        }
    }
    const readServerState = (client: OPCUAClient, user: UserIdentityInfo = { type: UserTokenType.Anonymous }) =>
        withSession(client, user, async (session) => (await session.read(readState)).value.value);
    const channelOf = (client: OPCUAClient) =>
        (client as unknown as { _secureChannel: EventEmitter & { securityPolicy: string; getCertificate(): Buffer } })
            ._secureChannel;

    it("P384-1 the server makes one certificate for each curve, and each endpoint has the one of its policy", async () => {
        should(await serverCertificateManager.getSlot("EccNistP256")?.getStatus()).eql("selfSigned");
        should(await serverCertificateManager.getSlot("EccNistP384")?.getStatus()).eql("selfSigned");

        const endpoints = await withClient({}, (client) => client.getEndpoints());
        const curvesOf = (policy: SecurityPolicy) => [
            ...new Set(endpoints.filter((e) => e.securityPolicyUri === policy).map((e) => curveOf(e.serverCertificate)))
        ];
        should(curvesOf(SecurityPolicy.None)).eql([undefined]);
        should(curvesOf(SecurityPolicy.Basic256Sha256)).eql([undefined]);
        should(curvesOf(SecurityPolicy.ECC_nistP256_AesGcm)).eql(["prime256v1"]);
        should(curvesOf(SecurityPolicy.ECC_nistP384_AesGcm)).eql(["secp384r1"]);
        should(curvesOf(SecurityPolicy.ECC_nistP384_ChaChaPoly)).eql(["secp384r1"]);
    });

    for (const securityPolicy of [SecurityPolicy.ECC_nistP384_AesGcm, SecurityPolicy.ECC_nistP384_ChaChaPoly]) {
        const name = securityPolicy.split("#")[1];
        for (const securityMode of [MessageSecurityMode.Sign, MessageSecurityMode.SignAndEncrypt]) {
            const options = { securityPolicy, securityMode };
            const title = `${name} ${MessageSecurityMode[securityMode]}`;

            it(`P384-2 a client makes its certificate on the curve, and has a session: ${title}`, async () => {
                await withClient(options, async (client) => {
                    should(await readServerState(client)).eql(0);
                    should(channelOf(client).securityPolicy).eql(securityPolicy);
                    should(curveOf(channelOf(client).getCertificate())).eql("secp384r1");
                });
            });

            it(`P384-3 a good password is taken, and a wrong one is refused: ${title}`, async () => {
                await withClient(options, async (client) => {
                    should(await readServerState(client, user1)).eql(0);
                    await should(readServerState(client, { ...user1, password: "wrong" })).be.rejectedWith(/BadUserAccessDenied/);
                });
            });

            for (const algorithm of ["secp384r1", 2048] as const) {
                it(`P384-4 a user certificate (${algorithm}) is taken when the server trusts it: ${title}`, async () => {
                    const makeUser = async (userName: string): Promise<UserIdentityInfo & { certificateData: Buffer }> => {
                        const user = await makeCertificate(algorithm, userName, CertificatePurpose.ForUserAuthentication);
                        return {
                            type: UserTokenType.Certificate,
                            certificateData: convertPEMtoDER(user.cert),
                            privateKey: user.privPem
                        };
                    };
                    const trusted = await makeUser("user-trusted");
                    await userCertificateManager.trustCertificate(trusted.certificateData);
                    const unknown = await makeUser("user-unknown");
                    await withClient(options, async (client) => {
                        should(await readServerState(client, trusted)).eql(0);
                        await should(readServerState(client, unknown)).be.rejectedWith(/BadIdentityTokenRejected/);
                    });
                });
            }
        }

        it(`P384-5 a message of several chunks is sent and received: ${name}`, async () => {
            const transportSettings = { sendBufferSize: 8192, receiveBufferSize: 8192 };
            await withClient({ securityPolicy, transportSettings }, (client) =>
                withSession(client, { type: UserTokenType.Anonymous }, async (session) => {
                    let chunksReceived = 0;
                    channelOf(client).on("receive_chunk", () => chunksReceived++);
                    const dataValues = await session.read(Array.from({ length: 5000 }, () => readState));
                    should(dataValues.length).eql(5000);
                    should(dataValues.every((dataValue) => dataValue.statusCode.isGood())).eql(true);
                    should(chunksReceived).be.greaterThan(1);
                })
            );
        });

        it(`P384-6 the token is renewed, with traffic before and after: ${name}`, async () => {
            await withClient({ securityPolicy, defaultSecureTokenLifetime: 1000, tokenRenewalInterval: 200 }, (client) =>
                withSession(client, { type: UserTokenType.Anonymous }, async (session) => {
                    for (let renewal = 0; renewal < 3; renewal++) {
                        await waitForEvent(client as unknown as EventEmitter, "security_token_renewed", 10000);
                        should((await session.read(readState)).statusCode.isGood()).eql(true);
                    }
                })
            );
        });
    }

    it("P384-7 the policies on nistP256 and with an RSA key keep their certificates on the same server", async () => {
        await withClient({ securityPolicy: SecurityPolicy.ECC_nistP256_AesGcm }, async (client) => {
            should(await readServerState(client, user1)).eql(0);
            should(curveOf(channelOf(client).getCertificate())).eql("prime256v1");
        });
        await withClient({ securityPolicy: SecurityPolicy.Basic256Sha256 }, async (client) => {
            should(await readServerState(client, user1)).eql(0);
            should(curveOf(channelOf(client).getCertificate())).eql(undefined);
        });
    });

    it("P384-8 a client and a server whose own certificate is on nistP256 make one on nistP384", async () => {
        const identity = async (folder: string) => {
            const { applicationUri, cert, privPem } = await makeCertificate(
                "prime256v1",
                folder,
                CertificatePurpose.ForApplication
            );
            const certificateFile = `${tmpFolder}/${folder}_certificate.pem`;
            const privateKeyFile = `${tmpFolder}/${folder}_private_key.pem`;
            fs.writeFileSync(certificateFile, cert);
            fs.writeFileSync(privateKeyFile, privPem);
            return { applicationUri, certificateFile, privateKeyFile };
        };
        const { applicationUri, ...files } = await identity("curve-server");
        const curveServer = new OPCUAServer({
            port: portOfCurveServer,
            nodeset_filename: [nodesets.standard],
            serverCertificateManager: makeManager("curve-server-pki"),
            serverInfo: { applicationUri },
            ...files,
            userManager,
            securityPolicies: [SecurityPolicy.ECC_nistP256_AesGcm, SecurityPolicy.ECC_nistP384_AesGcm]
        });
        try {
            await curveServer.initialize();
            await curveServer.start();
            // its own store: the slots of the other store are for the ApplicationUri of the other clients
            const own = { ...(await identity("curve-client")), clientCertificateManager: makeManager("curve-client-pki") };
            for (const [securityPolicy, curve] of [
                [SecurityPolicy.ECC_nistP256_AesGcm, "prime256v1"],
                [SecurityPolicy.ECC_nistP384_AesGcm, "secp384r1"]
            ] as const) {
                await withClient(
                    { ...own, securityPolicy },
                    async (client) => {
                        should(await readServerState(client, user1)).eql(0);
                        should(curveOf(channelOf(client).getCertificate())).eql(curve);
                        should(curveOf((client as unknown as { serverCertificate: Buffer }).serverCertificate)).eql(curve);
                    },
                    `opc.tcp://localhost:${portOfCurveServer}`
                );
            }

            // and a client that gives its key itself, on the other curve, has a clear error
            const certificateKeyPairProvider = new DiskCertificateKeyPairProvider(own.certificateFile, own.privateKeyFile);
            await should(
                withClient(
                    {
                        applicationUri: own.applicationUri,
                        certificateKeyPairProvider,
                        securityPolicy: SecurityPolicy.ECC_nistP384_AesGcm
                    },
                    readServerState
                )
            ).be.rejectedWith(
                /ECC_nistP384_AesGcm needs a private key on an elliptic curve \(secp384r1\), and the key of the client is on prime256v1/
            );
        } finally {
            await curveServer.shutdown();
        }
    });
});

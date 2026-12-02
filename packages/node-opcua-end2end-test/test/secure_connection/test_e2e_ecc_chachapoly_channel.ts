import type { EventEmitter } from "node:events";
import fs from "node:fs";
import {
    AttributeIds,
    type ClientSession,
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
    privateKeyToPEM
} from "node-opcua-crypto";
import { describeWithLeakDetector as describe } from "node-opcua-leak-detector";
import should from "should";
import "mocha";
import { scratch } from "../../test_helpers/paths.js";
import { waitForEvent } from "../../test_helpers/utils.js";

const port = 5884;
const policy = SecurityPolicy.ECC_nistP256_ChaChaPoly;

const userManager = {
    isValidUser(userName: string, password: string) {
        return userName === "user1" && password === "password1";
    }
};

const curve = { type: "ec" as const, namedCurve: "prime256v1" as const };

/** a self-signed application certificate with a key on the curve P-256, in two files of `folder` */
async function makeCurveIdentity(folder: string, name: string) {
    const applicationUri = `urn:ecc-chachapoly-test:${name}`;
    const cryptoKey = await generatePrivateKey(curve as never);
    const { privPem } = await privateKeyToPEM(cryptoKey);
    const { cert } = await createSelfSignedCertificate({
        privateKey: cryptoKey,
        subject: `CN=ecc-chachapoly-test-${name}`,
        applicationUri,
        purpose: CertificatePurpose.ForApplication
    });
    const certificateFile = `${folder}/${name}_certificate.pem`;
    const privateKeyFile = `${folder}/${name}_private_key.pem`;
    fs.writeFileSync(certificateFile, cert);
    fs.writeFileSync(privateKeyFile, privPem);
    return { applicationUri, certificateFile, privateKeyFile };
}

/** a self-signed certificate of a user with a key on the curve P-256, and its private key in PEM */
async function makeUser(name: string) {
    const cryptoKey = await generatePrivateKey(curve as never);
    const { privPem } = await privateKeyToPEM(cryptoKey);
    const { cert } = await createSelfSignedCertificate({
        privateKey: cryptoKey,
        subject: `CN=${name}`,
        purpose: CertificatePurpose.ForUserAuthentication
    });
    return { certificateData: convertPEMtoDER(cert), privateKey: privPem };
}

describe("a session on a SecureChannel with ECC_nistP256_ChaChaPoly (experimental)", function (this: Mocha.Suite) {
    this.timeout(120 * 1000);

    const tmpFolder = scratch("tmp_ecc_chachapoly_channel");
    const endpointUrl = `opc.tcp://localhost:${port}`;
    let server: OPCUAServer;
    let serverCertificateManager: OPCUACertificateManager;
    let clientCertificateManager: OPCUACertificateManager;
    let userCertificateManager: OPCUACertificateManager;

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
        // a server with an RSA policy and two policies on the curve: the second certificate is made by the server
        server = new OPCUAServer({
            port,
            nodeset_filename: [nodesets.standard],
            serverCertificateManager,
            userCertificateManager,
            userManager,
            defaultSecureTokenLifetime: 4000,
            securityPolicies: [SecurityPolicy.Basic256Sha256, SecurityPolicy.ECC_nistP256_AesGcm, policy]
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

    async function curveClientOptions(name: string, securityMode: MessageSecurityMode): Promise<OPCUAClientOptions> {
        const identity = await makeCurveIdentity(tmpFolder, name);
        return {
            applicationUri: identity.applicationUri,
            certificateFile: identity.certificateFile,
            privateKeyFile: identity.privateKeyFile,
            securityMode,
            securityPolicy: policy
        };
    }
    function makeClient(options: OPCUAClientOptions): OPCUAClient {
        return OPCUAClient.create({
            clientCertificateManager,
            connectionStrategy: { maxRetry: 0 },
            endpointMustExist: false,
            ...options
        });
    }
    const securityPolicyOfChannel = (client: OPCUAClient) =>
        (client as unknown as { _secureChannel: { securityPolicy: SecurityPolicy } })._secureChannel.securityPolicy;
    const readState = { nodeId: "i=2259", attributeId: AttributeIds.Value };

    async function withSession<T>(
        name: string,
        securityMode: MessageSecurityMode,
        userIdentity: UserIdentityInfo,
        action: (session: ClientSession) => Promise<T>
    ): Promise<T> {
        const client = makeClient(await curveClientOptions(name, securityMode));
        await client.connect(endpointUrl);
        try {
            should(securityPolicyOfChannel(client)).eql(policy);
            const session = await client.createSession(userIdentity);
            try {
                return await action(session);
            } finally {
                await session.close();
            }
        } finally {
            await client.disconnect();
        }
    }
    async function readServerState(name: string, securityMode: MessageSecurityMode, userIdentity: UserIdentityInfo) {
        return await withSession(name, securityMode, userIdentity, async (session) => {
            const dataValue = await session.read(readState);
            should(dataValue.statusCode.isGood()).eql(true);
            return dataValue.value.value as number;
        });
    }
    async function errorOf(action: () => Promise<unknown>): Promise<string | undefined> {
        try {
            await action();
        } catch (err) {
            return (err as Error).message;
        }
        return undefined;
    }

    for (const securityMode of [MessageSecurityMode.Sign, MessageSecurityMode.SignAndEncrypt]) {
        const mode = MessageSecurityMode[securityMode];

        it(`CHACHA-1 an anonymous session reads a variable: ${mode}`, async () => {
            const state = await readServerState(`client-read-${securityMode}`, securityMode, { type: UserTokenType.Anonymous });
            should(state).eql(0);
        });

        it(`CHACHA-2 a user name and a password open a session: ${mode}`, async () => {
            const state = await readServerState(`user-name-${securityMode}`, securityMode, {
                type: UserTokenType.UserName,
                userName: "user1",
                password: "password1"
            });
            should(state).eql(0);
        });

        it(`CHACHA-3 a wrong password is refused: ${mode}`, async () => {
            const message = await errorOf(() =>
                readServerState(`wrong-password-${securityMode}`, securityMode, {
                    type: UserTokenType.UserName,
                    userName: "user1",
                    password: "wrong"
                })
            );
            should(message).match(/BadUserAccessDenied/);
        });

        it(`CHACHA-4 a user certificate with a key on the curve that the server trusts opens a session: ${mode}`, async () => {
            const user = await makeUser(`chachapoly-user-${securityMode}`);
            await userCertificateManager.trustCertificate(user.certificateData);
            const state = await readServerState(`user-certificate-${securityMode}`, securityMode, {
                type: UserTokenType.Certificate,
                ...user
            });
            should(state).eql(0);
        });

        it(`CHACHA-5 a user certificate that the server does not trust is refused: ${mode}`, async () => {
            const user = await makeUser(`chachapoly-user-unknown-${securityMode}`);
            const message = await errorOf(() =>
                readServerState(`user-unknown-${securityMode}`, securityMode, { type: UserTokenType.Certificate, ...user })
            );
            should(message).match(/BadIdentityTokenRejected/);
        });
    }

    it("CHACHA-6 a message of several chunks is sent and received: a read of many nodes", async () => {
        const client = makeClient({
            ...(await curveClientOptions("client-several-chunks", MessageSecurityMode.SignAndEncrypt)),
            // small buffers: 8192 bytes is the smallest size that the transport takes
            transportSettings: { sendBufferSize: 8192, receiveBufferSize: 8192 }
        });
        await client.connect(endpointUrl);
        try {
            const session = await client.createSession({ type: UserTokenType.Anonymous });
            try {
                const channel = (client as unknown as { _secureChannel: EventEmitter })._secureChannel;
                let chunksSent = 0;
                let chunksReceived = 0;
                channel.on("send_chunk", () => chunksSent++);
                channel.on("receive_chunk", () => chunksReceived++);
                const nodesToRead = Array.from({ length: 5000 }, () => ({ nodeId: "i=2259", attributeId: AttributeIds.Value }));
                const dataValues = await session.read(nodesToRead);
                should(dataValues.length).eql(5000);
                should(dataValues.every((dataValue) => dataValue.statusCode.isGood())).eql(true);
                should(chunksSent).be.greaterThan(1);
                should(chunksReceived).be.greaterThan(1);
            } finally {
                await session.close();
            }
        } finally {
            await client.disconnect();
        }
    });

    it("CHACHA-7 the token is renewed, with traffic before and after", async () => {
        const client = makeClient({
            ...(await curveClientOptions("client-renewal", MessageSecurityMode.SignAndEncrypt)),
            defaultSecureTokenLifetime: 1000,
            tokenRenewalInterval: 200
        });
        await client.connect(endpointUrl);
        try {
            const session = await client.createSession({ type: UserTokenType.Anonymous });
            try {
                should((await session.read(readState)).statusCode.isGood()).eql(true);
                for (let renewal = 0; renewal < 3; renewal++) {
                    await waitForEvent(client as unknown as EventEmitter, "security_token_renewed", 10000);
                    should((await session.read(readState)).statusCode.isGood()).eql(true);
                }
            } finally {
                await session.close();
            }
        } finally {
            await client.disconnect();
        }
    });

    it("CHACHA-8 the client connects again after the server drops the channel", async () => {
        const client = makeClient({
            ...(await curveClientOptions("client-reconnection", MessageSecurityMode.SignAndEncrypt)),
            connectionStrategy: { maxRetry: 10, initialDelay: 100, maxDelay: 500 }
        });
        await client.connect(endpointUrl);
        try {
            const session = await client.createSession({ type: UserTokenType.Anonymous });
            try {
                should((await session.read(readState)).statusCode.isGood()).eql(true);
                const thumbprintOf = () =>
                    (client as unknown as { _secureChannel: { channelThumbprint: Buffer } })._secureChannel.channelThumbprint;
                const thumbprintBefore = Buffer.from(thumbprintOf());
                should(thumbprintBefore.length).eql(64);
                const reestablished = waitForEvent(client as unknown as EventEmitter, "connection_reestablished", 30000);
                for (const endpoint of server.endpoints) {
                    endpoint.abruptlyInterruptChannels();
                }
                await reestablished;
                should((await session.read(readState)).statusCode.isGood()).eql(true);
                should(securityPolicyOfChannel(client)).eql(policy);
                const thumbprintAfter = Buffer.from(thumbprintOf());
                should(thumbprintAfter.equals(thumbprintBefore)).eql(false);
            } finally {
                await session.close();
            }
        } finally {
            await client.disconnect();
        }
    });

    it("CHACHA-9 the user changes on the same session, each time with a new ephemeral key of the server", async () => {
        const user = { type: UserTokenType.UserName as const, userName: "user1", password: "password1" };
        await withSession("change-user", MessageSecurityMode.SignAndEncrypt, user, async (session) => {
            should((await session.changeUser({ type: UserTokenType.Anonymous })).isGood()).eql(true);
            should((await session.changeUser(user)).isGood()).eql(true);
            should((await session.read(readState)).statusCode.isGood()).eql(true);
        });
    });

    it("CHACHA-10 the endpoints of the policy offer the same user tokens as those of ECC_nistP256_AesGcm", async () => {
        const client = makeClient({});
        await client.connect(endpointUrl);
        try {
            const endpoints = await client.getEndpoints();
            const ofPolicy = endpoints.filter((endpoint) => endpoint.securityPolicyUri === policy);
            const ofAesGcm = endpoints.filter((endpoint) => endpoint.securityPolicyUri === SecurityPolicy.ECC_nistP256_AesGcm);
            should(ofPolicy.length).eql(2);
            should(ofPolicy.map((endpoint) => endpoint.securityMode).sort()).eql(
                [MessageSecurityMode.Sign, MessageSecurityMode.SignAndEncrypt].sort()
            );
            const tokensOf = (endpoint: (typeof endpoints)[number]) =>
                (endpoint.userIdentityTokens || []).map((token) => ({
                    tokenType: token.tokenType,
                    securityPolicyUri:
                        token.securityPolicyUri === SecurityPolicy.ECC_nistP256_AesGcm ? policy : token.securityPolicyUri
                }));
            for (const endpoint of ofPolicy) {
                const twin = ofAesGcm.find((candidate) => candidate.securityMode === endpoint.securityMode);
                should(twin).not.eql(undefined);
                should(tokensOf(endpoint)).eql(tokensOf(twin as (typeof endpoints)[number]));
                const userName = (endpoint.userIdentityTokens || []).find((token) => token.tokenType === UserTokenType.UserName);
                should(userName?.securityPolicyUri).eql(policy);
                // the certificate of the endpoint is the one with the key on the curve
                should(endpoint.serverCertificate).eql(twin?.serverCertificate);
            }
        } finally {
            await client.disconnect();
        }
    });
});

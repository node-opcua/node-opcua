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

const port = 5882;
const portOfServerWithNoAnonymous = 5883;

const userManager = {
    isValidUser(userName: string, password: string) {
        return userName === "user1" && password === "password1";
    }
};

/** a self-signed application certificate with a key on the curve P-256, in two files of `folder` */
async function makeCurveIdentity(folder: string, name: string) {
    const applicationUri = `urn:ecc-aesgcm-user-test:${name}`;
    const cryptoKey = await generatePrivateKey({ type: "ec", namedCurve: "prime256v1" } as never);
    const { privPem } = await privateKeyToPEM(cryptoKey);
    const { cert } = await createSelfSignedCertificate({
        privateKey: cryptoKey,
        subject: `CN=ecc-aesgcm-user-test-${name}`,
        applicationUri,
        purpose: CertificatePurpose.ForApplication
    });
    const certificateFile = `${folder}/${name}_certificate.pem`;
    const privateKeyFile = `${folder}/${name}_private_key.pem`;
    fs.writeFileSync(certificateFile, cert);
    fs.writeFileSync(privateKeyFile, privPem);
    return { applicationUri, certificateFile, privateKeyFile };
}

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
const curve = { type: "ec" as const, namedCurve: "prime256v1" as const };

describe("user identity tokens on a SecureChannel with ECC_nistP256_AesGcm (experimental)", function (this: Mocha.Suite) {
    this.timeout(120 * 1000);

    const tmpFolder = scratch("tmp_ecc_aesgcm_user_tokens");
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
        server = new OPCUAServer({
            port,
            nodeset_filename: [nodesets.standard],
            serverCertificateManager,
            userCertificateManager,
            userManager,
            securityPolicies: [SecurityPolicy.Basic256Sha256, SecurityPolicy.ECC_nistP256_AesGcm]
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
            securityPolicy: SecurityPolicy.ECC_nistP256_AesGcm
        };
    }
    async function withSession<T>(
        name: string,
        securityMode: MessageSecurityMode,
        userIdentity: UserIdentityInfo,
        action: (session: ClientSession) => Promise<T>
    ): Promise<T> {
        const client = OPCUAClient.create({
            clientCertificateManager,
            connectionStrategy: { maxRetry: 0 },
            endpointMustExist: false,
            ...(await curveClientOptions(name, securityMode))
        });
        await client.connect(endpointUrl);
        try {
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
    const readState = { nodeId: "i=2259", attributeId: AttributeIds.Value };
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

        it(`AGU-1 a user name and a password open a session: ${mode}`, async () => {
            const state = await readServerState(`user-name-${securityMode}`, securityMode, {
                type: UserTokenType.UserName,
                userName: "user1",
                password: "password1"
            });
            should(state).eql(0);
        });

        it(`AGU-2 a wrong password is refused: ${mode}`, async () => {
            const message = await errorOf(() =>
                readServerState(`wrong-password-${securityMode}`, securityMode, {
                    type: UserTokenType.UserName,
                    userName: "user1",
                    password: "wrong"
                })
            );
            should(message).match(/BadUserAccessDenied/);
        });

        it(`AGU-3 a user certificate with a key on the curve that the server trusts opens a session: ${mode}`, async () => {
            const user = await makeUser(curve, `ecc-user-${securityMode}`);
            await userCertificateManager.trustCertificate(user.certificateData);
            const state = await readServerState(`user-certificate-${securityMode}`, securityMode, {
                type: UserTokenType.Certificate,
                ...user
            });
            should(state).eql(0);
        });

        it(`AGU-4 a user certificate that the server does not trust is refused: ${mode}`, async () => {
            const user = await makeUser(curve, `ecc-user-unknown-${securityMode}`);
            const message = await errorOf(() =>
                readServerState(`user-unknown-${securityMode}`, securityMode, { type: UserTokenType.Certificate, ...user })
            );
            should(message).match(/BadIdentityTokenRejected/);
        });

        it(`AGU-5 a user certificate signed with the key of another user is refused: ${mode}`, async () => {
            const user = await makeUser(curve, `ecc-user-a-${securityMode}`);
            const other = await makeUser(curve, `ecc-user-b-${securityMode}`);
            await userCertificateManager.trustCertificate(user.certificateData);
            const message = await errorOf(() =>
                readServerState(`user-wrong-key-${securityMode}`, securityMode, {
                    type: UserTokenType.Certificate,
                    certificateData: user.certificateData,
                    privateKey: other.privateKey
                })
            );
            should(message).match(/BadUserSignatureInvalid/);
        });
    }

    it("AGU-6 a user certificate with an RSA key opens a session", async () => {
        const user = await makeUser(2048, "rsa-user");
        await userCertificateManager.trustCertificate(user.certificateData);
        const state = await readServerState("user-certificate-rsa", MessageSecurityMode.SignAndEncrypt, {
            type: UserTokenType.Certificate,
            ...user
        });
        should(state).eql(0);
    });

    it("AGU-7 the user changes on the same session, each time with a new ephemeral key of the server", async () => {
        await withSession(
            "change-user",
            MessageSecurityMode.SignAndEncrypt,
            { type: UserTokenType.UserName, userName: "user1", password: "password1" },
            async (session) => {
                const user = { type: UserTokenType.UserName as const, userName: "user1", password: "password1" };
                should((await session.changeUser(user)).isGood()).eql(true);
                should((await session.changeUser({ type: UserTokenType.Anonymous })).isGood()).eql(true);
                should((await session.changeUser(user)).isGood()).eql(true);
                should((await session.read(readState)).statusCode.isGood()).eql(true);
            }
        );
    });

    it("AGU-8 the endpoints of the policy offer the anonymous, the user name and the certificate tokens", async () => {
        const client = OPCUAClient.create({
            clientCertificateManager,
            connectionStrategy: { maxRetry: 0 },
            endpointMustExist: false
        });
        await client.connect(endpointUrl);
        try {
            const endpoints = await client.getEndpoints();
            const ofPolicy = endpoints.filter((endpoint) => endpoint.securityPolicyUri === SecurityPolicy.ECC_nistP256_AesGcm);
            should(ofPolicy.length).eql(2);
            for (const endpoint of ofPolicy) {
                const tokens = endpoint.userIdentityTokens || [];
                should(tokens.map((token) => token.tokenType).sort()).eql(
                    [UserTokenType.Anonymous, UserTokenType.UserName, UserTokenType.Certificate, UserTokenType.Certificate].sort()
                );
                for (const token of tokens.filter((t) => t.tokenType !== UserTokenType.Anonymous)) {
                    should(
                        [SecurityPolicy.ECC_nistP256_AesGcm, SecurityPolicy.Basic256Sha256].includes(
                            token.securityPolicyUri as SecurityPolicy
                        )
                    ).eql(true);
                }
                const userName = tokens.find((token) => token.tokenType === UserTokenType.UserName);
                should(userName?.securityPolicyUri).eql(SecurityPolicy.ECC_nistP256_AesGcm);
            }
        } finally {
            await client.disconnect();
        }
    });

    it("AGU-9 a server that does not allow anonymous sessions offers the policy with user name and certificate tokens", async () => {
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
            securityPolicies: [SecurityPolicy.Basic256Sha256, SecurityPolicy.ECC_nistP256_AesGcm]
        });
        try {
            await strict.initialize();
            await strict.start();
            const options = await curveClientOptions("client-strict", MessageSecurityMode.SignAndEncrypt);
            const client = OPCUAClient.create({
                clientCertificateManager,
                connectionStrategy: { maxRetry: 0 },
                endpointMustExist: false,
                ...options
            });
            await client.connect(`opc.tcp://localhost:${portOfServerWithNoAnonymous}`);
            try {
                const endpoints = await client.getEndpoints();
                const ofPolicy = endpoints.filter((endpoint) => endpoint.securityPolicyUri === SecurityPolicy.ECC_nistP256_AesGcm);
                should(ofPolicy.length).eql(2);
                for (const endpoint of ofPolicy) {
                    const types = (endpoint.userIdentityTokens || []).map((token) => token.tokenType);
                    should(types.includes(UserTokenType.Anonymous)).eql(false);
                    should(types.includes(UserTokenType.UserName)).eql(true);
                }
                const session = await client.createSession({
                    type: UserTokenType.UserName,
                    userName: "user1",
                    password: "password1"
                });
                try {
                    should((await session.read(readState)).statusCode.isGood()).eql(true);
                } finally {
                    await session.close();
                }
            } finally {
                await client.disconnect();
            }
        } finally {
            await strict.shutdown();
            strictCertificateManager.dispose();
        }
    });
});

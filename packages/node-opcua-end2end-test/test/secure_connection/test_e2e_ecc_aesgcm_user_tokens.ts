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
    ecKeyOperationsFromPrivateKey,
    generatePrivateKey,
    keyOperationsFromPrivateKey,
    makePrivateKeyFromPem,
    privateKeyToPEM,
    split_der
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

/**
 * The key of a user, wrapped so that a test sees the bytes that the client signs and can change them
 * before they are signed. The signature is made with the right key.
 */
function spyOnUserKey(privateKeyPem: string, onKeyOnCurve: boolean, change?: (data: Buffer) => Buffer) {
    const privateKey = makePrivateKeyFromPem(privateKeyPem);
    const keyOperations = onKeyOnCurve ? ecKeyOperationsFromPrivateKey(privateKey) : keyOperationsFromPrivateKey(privateKey);
    const signed: Buffer[] = [];
    const proxy = new Proxy(keyOperations, {
        get(target, property) {
            if (property === "sign") {
                return async (data: Uint8Array, params: unknown) => {
                    signed.push(Buffer.from(data));
                    const changed = change ? change(Buffer.from(data)) : data;
                    return await (target as unknown as { sign(d: Uint8Array, p: unknown): Promise<Buffer> }).sign(changed, params);
                };
            }
            // no synchronous form: the test sees each signature
            if (property === "signSync") {
                return undefined;
            }
            const value = Reflect.get(target, property);
            return typeof value === "function" ? value.bind(target) : value;
        }
    });
    return { keyOperations: proxy as unknown as import("node-opcua-crypto").IKeyOperations, signed };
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

    /** the leaf of the certificate that the server gives for the policy: the one that a legacy signature starts with */
    async function serverCertificateOfPolicy(): Promise<Buffer> {
        const client = OPCUAClient.create({
            clientCertificateManager,
            connectionStrategy: { maxRetry: 0 },
            endpointMustExist: false
        });
        await client.connect(endpointUrl);
        try {
            const endpoint = (await client.getEndpoints()).find(
                (candidate) => candidate.securityPolicyUri === SecurityPolicy.ECC_nistP256_AesGcm
            );
            return split_der(endpoint?.serverCertificate as Buffer)[0];
        } finally {
            await client.disconnect();
        }
    }

    it("AGU-6 a user certificate with an RSA key opens a session, and signs the certificate of the server and its nonce", async () => {
        // OPC 10000-4, 6.1.8: the policy of the user token policy decides. The RSA policy of the user
        // certificate has no SecureChannelEnhancements, so the data is ServerCertificate | ServerNonce.
        const user = await makeUser(2048, "rsa-user");
        await userCertificateManager.trustCertificate(user.certificateData);
        const { keyOperations, signed } = spyOnUserKey(user.privateKey, false);
        const state = await readServerState("user-certificate-rsa", MessageSecurityMode.SignAndEncrypt, {
            type: UserTokenType.Certificate,
            certificateData: user.certificateData,
            keyOperations
        });
        should(state).eql(0);
        const serverCertificate = await serverCertificateOfPolicy();
        should(signed.length).eql(1);
        should(signed[0].subarray(0, serverCertificate.length)).eql(serverCertificate);
        should(signed[0].length).eql(serverCertificate.length + 32);
    });

    it("AGU-10 a user certificate with a key on the curve signs the data bound to the SecureChannel", async () => {
        // OPC 10000-4, 6.1.8, Table 101: ChannelThumbprint (64) | ServerNonce (32) | four hashes (4 x 32) | ClientNonce (32)
        const user = await makeUser(curve, "ecc-user-layout");
        await userCertificateManager.trustCertificate(user.certificateData);
        const { keyOperations, signed } = spyOnUserKey(user.privateKey, true);
        const state = await readServerState("user-certificate-layout", MessageSecurityMode.SignAndEncrypt, {
            type: UserTokenType.Certificate,
            certificateData: user.certificateData,
            keyOperations
        });
        should(state).eql(0);
        should(signed.length).eql(1);
        should(signed[0].length).eql(64 + 32 + 4 * 32 + 32);
        const serverCertificate = await serverCertificateOfPolicy();
        should(signed[0].subarray(0, serverCertificate.length).equals(serverCertificate)).eql(false);
    });

    // the signature is made with the right key, over data that another channel or another session would give
    const wrongBindings: [string, (data: Buffer) => Buffer][] = [
        ["the ChannelThumbprint", (data) => Buffer.concat([Buffer.alloc(64, 0x5a), data.subarray(64)])],
        ["the nonce of the server", (data) => Buffer.concat([data.subarray(0, 64), Buffer.alloc(32, 0x5a), data.subarray(96)])],
        ["the nonce of the client", (data) => Buffer.concat([data.subarray(0, data.length - 32), Buffer.alloc(32, 0x5a)])],
        [
            "the hash of the certificate of the client",
            (data) => Buffer.concat([data.subarray(0, 96 + 64), Buffer.alloc(32, 0x5a), data.subarray(96 + 96)])
        ]
    ];
    for (const [index, [name, change]] of wrongBindings.entries()) {
        it(`AGU-11 a user signature made over another value for ${name} is refused, with the right key`, async () => {
            const user = await makeUser(curve, `ecc-user-binding-${index}`);
            await userCertificateManager.trustCertificate(user.certificateData);
            const { keyOperations } = spyOnUserKey(user.privateKey, true, change);
            const message = await errorOf(() =>
                readServerState(`user-binding-${index}`, MessageSecurityMode.SignAndEncrypt, {
                    type: UserTokenType.Certificate,
                    certificateData: user.certificateData,
                    keyOperations
                })
            );
            should(message).match(/BadUserSignatureInvalid/);
        });
    }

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

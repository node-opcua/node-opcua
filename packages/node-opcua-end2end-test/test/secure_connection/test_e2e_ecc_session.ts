import fs from "node:fs";
import {
    AttributeIds,
    MessageSecurityMode,
    nodesets,
    OPCUACertificateManager,
    OPCUAClient,
    OPCUAServer,
    SecurityPolicy,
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

const port = 2611;
const portOfRsaServer = 2612;
const portOfCurveServer = 2613;

/** a self-signed application certificate with a key on the curve P-256, in two files of `folder` */
async function makeCurveIdentity(folder: string, name: string) {
    const applicationUri = `urn:ecc-session-test:${name}`;
    const cryptoKey = await generatePrivateKey({ type: "ec", namedCurve: "prime256v1" } as never);
    const { privPem } = await privateKeyToPEM(cryptoKey);
    const { cert } = await createSelfSignedCertificate({
        privateKey: cryptoKey,
        subject: `CN=ecc-session-test-${name}`,
        applicationUri,
        purpose: CertificatePurpose.ForApplication
    });
    const certificateFile = `${folder}/${name}_certificate.pem`;
    const privateKeyFile = `${folder}/${name}_private_key.pem`;
    fs.writeFileSync(certificateFile, cert);
    fs.writeFileSync(privateKeyFile, privPem);
    return { applicationUri, certificate: convertPEMtoDER(cert), certificateFile, privateKeyFile };
}

describe("a session on a SecureChannel with ECC_nistP256 (experimental)", function (this: Mocha.Suite) {
    this.timeout(120 * 1000);

    const tmpFolder = scratch("tmp_ecc_session");
    let server: OPCUAServer;
    let serverCertificateManager: OPCUACertificateManager;
    let clientCertificateManager: OPCUACertificateManager;
    let serverIdentity: Awaited<ReturnType<typeof makeCurveIdentity>>;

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
        // Given a server whose one certificate has a key on the curve P-256
        serverIdentity = await makeCurveIdentity(tmpFolder, "server");
        server = new OPCUAServer({
            port,
            nodeset_filename: [nodesets.standard],
            serverInfo: { applicationUri: serverIdentity.applicationUri },
            certificateFile: serverIdentity.certificateFile,
            privateKeyFile: serverIdentity.privateKeyFile,
            serverCertificateManager,
            securityPolicies: [SecurityPolicy.ECC_nistP256],
            securityModes: [MessageSecurityMode.Sign, MessageSecurityMode.SignAndEncrypt]
        });
        await server.initialize();
        await server.start();
    });
    after(async () => {
        await server.shutdown();
        serverCertificateManager.dispose();
        clientCertificateManager.dispose();
    });

    for (const securityMode of [MessageSecurityMode.Sign, MessageSecurityMode.SignAndEncrypt]) {
        it(`ECS-1 a client with a certificate on the curve creates a session and reads a value: ${MessageSecurityMode[securityMode]}`, async () => {
            // Given a client whose one certificate has a key on the curve P-256
            const clientIdentity = await makeCurveIdentity(tmpFolder, `client-${securityMode}`);
            const client = OPCUAClient.create({
                applicationUri: clientIdentity.applicationUri,
                certificateFile: clientIdentity.certificateFile,
                privateKeyFile: clientIdentity.privateKeyFile,
                clientCertificateManager,
                connectionStrategy: { maxRetry: 0 },
                endpointMustExist: false,
                securityMode,
                securityPolicy: SecurityPolicy.ECC_nistP256
            });

            // When it connects, creates a session with the anonymous token and reads the server state
            await client.connect(`opc.tcp://localhost:${port}`);
            try {
                const session = await client.createSession({ type: UserTokenType.Anonymous });
                const dataValue = await session.read({ nodeId: "i=2259", attributeId: AttributeIds.Value });
                await session.close();

                // Then the session works
                should(dataValue.statusCode.isGood()).eql(true);
                should(dataValue.value.value).eql(0);
            } finally {
                await client.disconnect();
            }
        });
    }

    it("ECS-7 a second ActivateSession on the same session is signed and accepted", async () => {
        const clientIdentity = await makeCurveIdentity(tmpFolder, "client-second-activation");
        const client = OPCUAClient.create({
            applicationUri: clientIdentity.applicationUri,
            certificateFile: clientIdentity.certificateFile,
            privateKeyFile: clientIdentity.privateKeyFile,
            clientCertificateManager,
            connectionStrategy: { maxRetry: 0 },
            endpointMustExist: false,
            securityMode: MessageSecurityMode.SignAndEncrypt,
            securityPolicy: SecurityPolicy.ECC_nistP256
        });
        await client.connect(`opc.tcp://localhost:${port}`);
        try {
            const session = await client.createSession({ type: UserTokenType.Anonymous });
            // When the client activates the session again: it signs the new nonce of the server
            const statusCode = await session.changeUser({ type: UserTokenType.Anonymous });
            const dataValue = await session.read({ nodeId: "i=2259", attributeId: AttributeIds.Value });
            await session.close();

            should(statusCode.isGood()).eql(true);
            should(dataValue.statusCode.isGood()).eql(true);
        } finally {
            await client.disconnect();
        }
    });

    it("ECS-3 a session with a user name that the server does not know is refused", async () => {
        // this server has no user manager: no user name is good
        const clientIdentity = await makeCurveIdentity(tmpFolder, "client-username");
        const client = OPCUAClient.create({
            applicationUri: clientIdentity.applicationUri,
            certificateFile: clientIdentity.certificateFile,
            privateKeyFile: clientIdentity.privateKeyFile,
            clientCertificateManager,
            connectionStrategy: { maxRetry: 0 },
            endpointMustExist: false,
            securityMode: MessageSecurityMode.SignAndEncrypt,
            securityPolicy: SecurityPolicy.ECC_nistP256
        });
        await client.connect(`opc.tcp://localhost:${port}`);
        try {
            let error: Error | undefined;
            try {
                await client.createSession({ type: UserTokenType.UserName, userName: "user1", password: "password1" });
            } catch (err) {
                error = err as Error;
            }
            should(error?.message).match(/BadUserAccessDenied/);
        } finally {
            await client.disconnect();
        }
    });

    it("ECS-4 a client whose certificate has an RSA key gets a certificate on the curve for ECC_nistP256", async () => {
        // the default certificate of a client has an RSA key
        const rsaClientStore = new OPCUACertificateManager({
            rootFolder: `${tmpFolder}/rsa-client-pki`,
            automaticallyAcceptUnknownCertificate: true
        });
        const client = OPCUAClient.create({
            clientCertificateManager: rsaClientStore,
            connectionStrategy: { maxRetry: 0 },
            endpointMustExist: false,
            securityMode: MessageSecurityMode.SignAndEncrypt,
            securityPolicy: SecurityPolicy.ECC_nistP256
        });
        try {
            await client.connect(`opc.tcp://localhost:${port}`);
            const session = await client.createSession({ type: UserTokenType.Anonymous });
            const dataValue = await session.read({ nodeId: "i=2259", attributeId: AttributeIds.Value });
            await session.close();
            should(dataValue.statusCode.isGood()).eql(true);
            // Then its certificate store has one more slot, with a self-signed certificate
            should(await rsaClientStore.getSlot("EccNistP256")?.getStatus()).eql("selfSigned");
        } finally {
            await client.disconnect();
            rsaClientStore.dispose();
        }
    });

    it("ECS-5 a server whose certificate has an RSA key gets a certificate on the curve for ECC_nistP256", async () => {
        // the default certificate of a server has an RSA key
        const rsaCertificateManager = new OPCUACertificateManager({
            rootFolder: `${tmpFolder}/rsa-server-pki`,
            automaticallyAcceptUnknownCertificate: true
        });
        const rsaServer = new OPCUAServer({
            port: portOfRsaServer,
            nodeset_filename: [nodesets.standard],
            serverCertificateManager: rsaCertificateManager,
            securityPolicies: [SecurityPolicy.ECC_nistP256]
        });
        try {
            await rsaServer.initialize();
            // Then its certificate store has one more slot, with a self-signed certificate
            should(await rsaCertificateManager.getSlot("EccNistP256")?.getStatus()).eql("selfSigned");
        } finally {
            await rsaServer.shutdown();
            rsaCertificateManager.dispose();
        }
    });

    it("ECS-6 a server whose certificate has a key on a curve gets an RSA certificate for an RSA policy", async () => {
        const curveCertificateManager = new OPCUACertificateManager({
            rootFolder: `${tmpFolder}/curve-server-pki`,
            automaticallyAcceptUnknownCertificate: true
        });
        const curveServer = new OPCUAServer({
            port: portOfCurveServer,
            nodeset_filename: [nodesets.standard],
            serverInfo: { applicationUri: serverIdentity.applicationUri },
            certificateFile: serverIdentity.certificateFile,
            privateKeyFile: serverIdentity.privateKeyFile,
            serverCertificateManager: curveCertificateManager,
            securityPolicies: [SecurityPolicy.Basic256Sha256]
        });
        try {
            await curveServer.initialize();
            // Then the RSA key that the store always had has a self-signed certificate
            should(await curveCertificateManager.getSlot("RsaSha256")?.getStatus()).eql("selfSigned");
        } finally {
            await curveServer.shutdown();
            curveCertificateManager.dispose();
        }
    });

    it("ECS-2 the endpoints of the server give its certificate on the curve, and user tokens that name the policy", async () => {
        const client = OPCUAClient.create({
            clientCertificateManager,
            connectionStrategy: { maxRetry: 0 },
            endpointMustExist: false
        });
        await client.connect(`opc.tcp://localhost:${port}`);
        try {
            const endpoints = await client.getEndpoints();
            const curveEndpoints = endpoints.filter((endpoint) => endpoint.securityPolicyUri === SecurityPolicy.ECC_nistP256);
            should(curveEndpoints.length).eql(2);
            for (const endpoint of curveEndpoints) {
                should(endpoint.serverCertificate).eql(serverIdentity.certificate);
                const tokens = endpoint.userIdentityTokens || [];
                should(tokens.map((token) => token.tokenType).sort()).eql(
                    [UserTokenType.Anonymous, UserTokenType.UserName, UserTokenType.Certificate].sort()
                );
                for (const token of tokens.filter((t) => t.tokenType !== UserTokenType.Anonymous)) {
                    should(token.securityPolicyUri).eql(SecurityPolicy.ECC_nistP256);
                }
            }
        } finally {
            await client.disconnect();
        }
    });
});

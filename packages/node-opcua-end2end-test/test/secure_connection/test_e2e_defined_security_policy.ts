import fs from "node:fs";
import {
    AttributeIds,
    definePolicy,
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

const port = 2651;
const portOfCoreOnlyServer = 2652;
const portOfUnavailableServer = 2653;

// a policy that this test defines: it takes the algorithms of ECC_nistP256_AesGcm
const definedPolicy = definePolicy({
    uri: "urn:node-opcua:test:SecurityPolicy#DefinedCopyOfEccAesGcm",
    extends: SecurityPolicy.ECC_nistP256_AesGcm
});
const unavailablePolicy = definePolicy({
    uri: "urn:node-opcua:test:SecurityPolicy#UnavailableCopyOfEccAesGcm",
    extends: SecurityPolicy.ECC_nistP256_AesGcm,
    cryptoFactory: { isAvailable: () => "test reason" }
});

/** a self-signed application certificate with a key on the curve P-256, in two files of `folder` */
async function makeCurveIdentity(folder: string, name: string) {
    const applicationUri = `urn:defined-policy-test:${name}`;
    const cryptoKey = await generatePrivateKey({ type: "ec", namedCurve: "prime256v1" } as never);
    const { privPem } = await privateKeyToPEM(cryptoKey);
    const { cert } = await createSelfSignedCertificate({
        privateKey: cryptoKey,
        subject: `CN=defined-policy-test-${name}`,
        applicationUri,
        purpose: CertificatePurpose.ForApplication
    });
    const certificateFile = `${folder}/${name}_certificate.pem`;
    const privateKeyFile = `${folder}/${name}_private_key.pem`;
    fs.writeFileSync(certificateFile, cert);
    fs.writeFileSync(privateKeyFile, privPem);
    return { applicationUri, certificate: convertPEMtoDER(cert), certificateFile, privateKeyFile };
}

describe("a SecurityPolicy that the application defines", function (this: Mocha.Suite) {
    this.timeout(120 * 1000);

    const tmpFolder = scratch("tmp_defined_security_policy");
    let server: OPCUAServer;
    let coreOnlyServer: OPCUAServer;
    let serverCertificateManager: OPCUACertificateManager;
    let coreOnlyCertificateManager: OPCUACertificateManager;
    let clientCertificateManager: OPCUACertificateManager;

    async function makeServer(
        serverPort: number,
        name: string,
        certificateManager: OPCUACertificateManager,
        securityPolicies: (SecurityPolicy | typeof definedPolicy)[]
    ) {
        const identity = await makeCurveIdentity(tmpFolder, name);
        const aServer = new OPCUAServer({
            port: serverPort,
            nodeset_filename: [nodesets.standard],
            serverInfo: { applicationUri: identity.applicationUri },
            certificateFile: identity.certificateFile,
            privateKeyFile: identity.privateKeyFile,
            serverCertificateManager: certificateManager,
            securityPolicies,
            securityModes: [MessageSecurityMode.SignAndEncrypt],
            userManager: { isValidUser: (userName: string, password: string) => userName === "user1" && password === "password1" }
        });
        await aServer.initialize();
        await aServer.start();
        return aServer;
    }

    async function makeClient(name: string, securityPolicy: SecurityPolicy | typeof definedPolicy) {
        const identity = await makeCurveIdentity(tmpFolder, name);
        return OPCUAClient.create({
            applicationUri: identity.applicationUri,
            certificateFile: identity.certificateFile,
            privateKeyFile: identity.privateKeyFile,
            clientCertificateManager,
            connectionStrategy: { maxRetry: 0 },
            endpointMustExist: false,
            securityMode: MessageSecurityMode.SignAndEncrypt,
            securityPolicy
        });
    }

    before(async () => {
        fs.rmSync(tmpFolder, { recursive: true, force: true });
        fs.mkdirSync(tmpFolder, { recursive: true });
        serverCertificateManager = new OPCUACertificateManager({
            rootFolder: `${tmpFolder}/server-pki`,
            automaticallyAcceptUnknownCertificate: true
        });
        coreOnlyCertificateManager = new OPCUACertificateManager({
            rootFolder: `${tmpFolder}/core-only-server-pki`,
            automaticallyAcceptUnknownCertificate: true
        });
        clientCertificateManager = new OPCUACertificateManager({
            rootFolder: `${tmpFolder}/client-pki`,
            automaticallyAcceptUnknownCertificate: true
        });
        server = await makeServer(port, "server", serverCertificateManager, [SecurityPolicy.ECC_nistP256_AesGcm, definedPolicy]);
        coreOnlyServer = await makeServer(portOfCoreOnlyServer, "core-only-server", coreOnlyCertificateManager, [
            SecurityPolicy.ECC_nistP256_AesGcm
        ]);
    });
    after(async () => {
        await server.shutdown();
        await coreOnlyServer.shutdown();
        serverCertificateManager.dispose();
        coreOnlyCertificateManager.dispose();
        clientCertificateManager.dispose();
    });

    it("E-1 a client with the defined policy connects, creates a session and reads a value", async () => {
        const client = await makeClient("client-e1", definedPolicy);
        await client.connect(`opc.tcp://localhost:${port}`);
        try {
            const session = await client.createSession({ type: UserTokenType.Anonymous });
            const dataValue = await session.read({ nodeId: "i=2258", attributeId: AttributeIds.Value });
            await session.close();
            should(dataValue.statusCode.isGood()).eql(true);
            should(dataValue.value.value instanceof Date).eql(true);
        } finally {
            await client.disconnect();
        }
    });

    it("E-2 the endpoints of the server have the uri of the defined policy", async () => {
        const client = OPCUAClient.create({
            clientCertificateManager,
            connectionStrategy: { maxRetry: 0 },
            endpointMustExist: false
        });
        await client.connect(`opc.tcp://localhost:${port}`);
        try {
            const endpoints = await client.getEndpoints();
            const uris = endpoints.map((endpoint) => endpoint.securityPolicyUri);
            should(uris.includes(definedPolicy.uri)).eql(true);
            should(uris.includes(SecurityPolicy.ECC_nistP256_AesGcm)).eql(true);
        } finally {
            await client.disconnect();
        }
    });

    it("E-3 a server that does not list the defined policy does not offer it", async () => {
        const client = OPCUAClient.create({
            clientCertificateManager,
            connectionStrategy: { maxRetry: 0 },
            endpointMustExist: false
        });
        await client.connect(`opc.tcp://localhost:${portOfCoreOnlyServer}`);
        try {
            const endpoints = await client.getEndpoints();
            should(endpoints.map((endpoint) => endpoint.securityPolicyUri).includes(definedPolicy.uri)).eql(false);
        } finally {
            await client.disconnect();
        }
        const clientWithDefinedPolicy = await makeClient("client-e3", definedPolicy);
        let error: Error | undefined;
        try {
            await clientWithDefinedPolicy.connect(`opc.tcp://localhost:${portOfCoreOnlyServer}`);
        } catch (err) {
            error = err as Error;
        } finally {
            await clientWithDefinedPolicy.disconnect();
        }
        should(error).be.instanceof(Error);
    });

    it("E-4 a policy that is not available throws, for a server and for a client", () => {
        should(() => new OPCUAServer({ port: portOfUnavailableServer, securityPolicies: [unavailablePolicy] })).throw(
            /test reason/
        );
        should(() =>
            OPCUAClient.create({ securityPolicy: unavailablePolicy, securityMode: MessageSecurityMode.SignAndEncrypt })
        ).throw(/test reason/);
    });

    it("E-5 a session with a user name and a password on the defined policy", async () => {
        const client = await makeClient("client-e5", definedPolicy);
        await client.connect(`opc.tcp://localhost:${port}`);
        try {
            const session = await client.createSession({ type: UserTokenType.UserName, userName: "user1", password: "password1" });
            const dataValue = await session.read({ nodeId: "i=2258", attributeId: AttributeIds.Value });
            await session.close();
            should(dataValue.statusCode.isGood()).eql(true);
        } finally {
            await client.disconnect();
        }
    });
});

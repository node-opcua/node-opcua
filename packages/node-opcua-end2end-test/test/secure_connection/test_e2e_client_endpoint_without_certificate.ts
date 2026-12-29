import fs from "node:fs";
import {
    InMemoryCertificateKeyPairProvider,
    InMemoryCertificateStore,
    MessageSecurityMode,
    nodesets,
    OPCUACertificateManager,
    OPCUAClient,
    type OPCUAClientOptions,
    OPCUAServer,
    SecurityPolicy
} from "node-opcua";
import { describeWithLeakDetector as describe } from "node-opcua-leak-detector";
import should from "should";
import "mocha";
import { scratch } from "../../test_helpers/paths.js";

const port = 5906;

type ServerCertificate = Buffer | null;

const unreadableCertificates: Record<string, (certificate: Buffer) => ServerCertificate> = {
    "a null certificate": () => null,
    "an empty certificate": () => Buffer.alloc(0),
    "a text": () => Buffer.from("this is not a certificate"),
    "half of a certificate": (certificate) => certificate.subarray(0, certificate.length >> 1),
    "a certificate and a cut block": (certificate) => Buffer.concat([certificate, Buffer.from([0x30, 0x82, 0x7f])])
};

describe("a client and an endpoint description without a certificate that it can read", function (this: Mocha.Suite) {
    this.timeout(60 * 1000);

    const tmpFolder = scratch("tmp_client_endpoint_without_certificate");
    const endpointUrl = `opc.tcp://localhost:${port}`;
    let certificateKeyPairProvider: InMemoryCertificateKeyPairProvider;
    let server: OPCUAServer | undefined;
    let given: (certificate: Buffer) => ServerCertificate;

    /** a server that gives `given(certificate)` in its endpoint descriptions */
    async function startServer(name: string): Promise<OPCUAServer> {
        const newServer = new OPCUAServer({
            port,
            nodeset_filename: [nodesets.standard],
            serverCertificateManager: new OPCUACertificateManager({
                rootFolder: `${tmpFolder}/${name}`,
                automaticallyAcceptUnknownCertificate: true
            }),
            userCertificateManager: new OPCUACertificateManager({ rootFolder: `${tmpFolder}/${name}-users` }),
            securityModes: [MessageSecurityMode.Sign, MessageSecurityMode.SignAndEncrypt],
            securityPolicies: [SecurityPolicy.Basic256Sha256]
        });
        await newServer.start();
        const certificate = Buffer.concat(newServer.getCertificateChain());
        for (const endpoint of newServer.endpoints[0].endpointDescriptions()) {
            Object.defineProperty(endpoint, "serverCertificate", { configurable: true, get: () => given(certificate) });
        }
        return newServer;
    }

    before(async () => {
        fs.rmSync(tmpFolder, { recursive: true, force: true });
        fs.mkdirSync(tmpFolder, { recursive: true });
        certificateKeyPairProvider = new InMemoryCertificateKeyPairProvider();
        await certificateKeyPairProvider.ensureCertificateExists({
            applicationUri: "urn:client-endpoint-without-certificate",
            subject: "/CN=client-endpoint-without-certificate",
            dns: []
        });
        given = (certificate) => certificate;
        server = await startServer("server1");
    });
    after(async () => {
        await server?.shutdown();
    });

    const stores = {
        "a store on disk": () =>
            new OPCUACertificateManager({ rootFolder: `${tmpFolder}/client`, automaticallyAcceptUnknownCertificate: false }),
        "a store in memory": () => new InMemoryCertificateStore({ autoAcceptUnknown: false }),
        "a store in memory that accepts all": () => new InMemoryCertificateStore({ autoAcceptUnknown: true })
    };

    function makeClient(options: Partial<OPCUAClientOptions>): OPCUAClient {
        return OPCUAClient.create({
            applicationUri: "urn:client-endpoint-without-certificate",
            certificateKeyPairProvider,
            securityMode: MessageSecurityMode.SignAndEncrypt,
            securityPolicy: SecurityPolicy.Basic256Sha256,
            endpointMustExist: false,
            connectionStrategy: { maxRetry: 0 },
            ...options
        });
    }

    for (const [storeName, makeStore] of Object.entries(stores)) {
        for (const [certificateName, makeCertificate] of Object.entries(unreadableCertificates)) {
            it(`connect() ends with BadCertificateInvalid: ${certificateName}, ${storeName}`, async function (this: Mocha.Context) {
                this.timeout(10 * 1000); // do not wait long when connect() does not answer
                given = makeCertificate;
                for (const securityMode of [MessageSecurityMode.Sign, MessageSecurityMode.SignAndEncrypt]) {
                    const client = makeClient({ clientCertificateManager: makeStore(), securityMode });
                    try {
                        await should(client.connect(endpointUrl)).be.rejectedWith(/BadCertificateInvalid/);
                    } finally {
                        await client.disconnect();
                    }
                }
            });
        }
    }

    it("a certificate that is not trusted still gives BadCertificateUntrusted", async () => {
        given = (certificate) => certificate;
        const client = makeClient({ clientCertificateManager: stores["a store on disk"]() });
        try {
            await should(client.connect(endpointUrl)).be.rejectedWith(/BadCertificateUntrusted/);
        } finally {
            await client.disconnect();
        }
    });

    it("a client continues its reconnection until the endpoint has a certificate again", async () => {
        given = (certificate) => certificate;
        const client = makeClient({
            clientCertificateManager: stores["a store in memory that accepts all"](),
            connectionStrategy: { maxRetry: -1, initialDelay: 100, maxDelay: 200 }
        });
        try {
            await client.connect(endpointUrl);
            const failed = new Promise<Error>((resolve) => {
                client.on("reconnection_attempt_has_failed", (err: Error) => {
                    if (err.message.match(/BadCertificateInvalid/)) {
                        given = (certificate) => certificate;
                        resolve(err);
                    }
                });
            });
            const reconnected = new Promise<void>((resolve) => {
                client.once("connection_reestablished", () => resolve());
            });
            await server?.shutdown();
            server = undefined;
            given = () => null;
            server = await startServer("server2"); // another certificate: the client asks for the endpoints again
            await failed;
            await reconnected;
        } finally {
            await client.disconnect();
        }
    });
});

import fs from "node:fs";
import {
    AttributeIds,
    MessageSecurityMode,
    nodesets,
    OPCUACertificateManager,
    OPCUAClient,
    OPCUAServer,
    SecurityPolicy
} from "node-opcua";
import { describeWithLeakDetector as describe } from "node-opcua-leak-detector";
import should from "should";
import "mocha";
import { scratch } from "../../test_helpers/paths.js";

const port = 2661;

type ServerWithSignature = { computeServerSignatureAsync: (...args: unknown[]) => Promise<unknown> };

describe("a CreateSession handler that fails after it started to wait", function (this: Mocha.Suite) {
    this.timeout(60 * 1000);

    const tmpFolder = scratch("tmp_create_session_handler_error");
    let server: OPCUAServer;
    let serverCertificateManager: OPCUACertificateManager;
    let clientCertificateManager: OPCUACertificateManager;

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
        server = new OPCUAServer({
            port,
            nodeset_filename: [nodesets.standard],
            serverCertificateManager
        });
        await server.initialize();
        await server.start();
    });
    after(async () => {
        await server.shutdown();
        serverCertificateManager.dispose();
        clientCertificateManager.dispose();
    });

    it("HE-1 the client gets a BadInternalError at once, and the server stays usable", async () => {
        const client = OPCUAClient.create({
            clientCertificateManager,
            connectionStrategy: { maxRetry: 0 },
            endpointMustExist: false,
            securityMode: MessageSecurityMode.None,
            securityPolicy: SecurityPolicy.None
        });
        const serverWithSignature = server as unknown as ServerWithSignature;
        const original = serverWithSignature.computeServerSignatureAsync;

        // Given a server whose CreateSession handler fails after its first await
        serverWithSignature.computeServerSignatureAsync = async () => {
            throw new Error("the handler failed on purpose");
        };

        await client.connect(`opc.tcp://localhost:${port}`);
        try {
            // When a client creates a session
            let error: Error | undefined;
            const start = Date.now();
            try {
                await client.createSession();
            } catch (err) {
                error = err as Error;
            }
            const elapsed = Date.now() - start;

            // Then it gets a ServiceFault with BadInternalError, and not a timeout
            should(error?.message).match(/BadInternalError/);
            should(elapsed < 5000).eql(true);

            // And when the handler works again, a new session can be created and read
            serverWithSignature.computeServerSignatureAsync = original;
            const session = await client.createSession();
            const dataValue = await session.read({ nodeId: "i=2259", attributeId: AttributeIds.Value });
            await session.close();
            should(dataValue.statusCode.isGood()).eql(true);
        } finally {
            serverWithSignature.computeServerSignatureAsync = original;
            await client.disconnect();
        }
    });
});

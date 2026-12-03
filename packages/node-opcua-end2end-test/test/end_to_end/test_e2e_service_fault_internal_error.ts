import fs from "node:fs";
import { MessageSecurityMode, nodesets, OPCUACertificateManager, OPCUAClient, OPCUAServer, SecurityPolicy } from "node-opcua";
import { describeWithLeakDetector as describe } from "node-opcua-leak-detector";
import should from "should";
import "mocha";
import { scratch } from "../../test_helpers/paths.js";

const port = 5899;

type ServerWithSignature = { computeServerSignatureAsync: (...args: unknown[]) => Promise<unknown> };

describe("the ServiceFault for an internal error", function (this: Mocha.Suite) {
    this.timeout(60 * 1000);

    const tmpFolder = scratch("tmp_service_fault_internal_error");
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

    it("SF-1 carries the status code BadInternalError and an empty stringTable", async () => {
        const client = OPCUAClient.create({
            clientCertificateManager,
            connectionStrategy: { maxRetry: 0 },
            endpointMustExist: false,
            securityMode: MessageSecurityMode.None,
            securityPolicy: SecurityPolicy.None
        });
        const serverWithSignature = server as unknown as ServerWithSignature;
        const original = serverWithSignature.computeServerSignatureAsync;

        // Given a server whose CreateSession handler throws an Error with a recognisable message
        serverWithSignature.computeServerSignatureAsync = async () => {
            throw new Error("recognisable-handler-failure");
        };

        await client.connect(`opc.tcp://localhost:${port}`);
        try {
            // When a client creates a session
            let error:
                | (Error & { response?: { responseHeader: { serviceResult: { name: string }; stringTable: string[] | null } } })
                | undefined;
            try {
                await client.createSession();
            } catch (err) {
                error = err as typeof error;
            }

            // Then the ServiceFault has the status code BadInternalError
            should(error?.message).match(/BadInternalError/);
            const header = error?.response?.responseHeader;
            should(header?.serviceResult.name).eql("BadInternalError");

            // And its stringTable is empty: no message, no stack, no file path
            should(header?.stringTable ?? []).eql([]);
            should(JSON.stringify(error?.response)).not.match(/recognisable-handler-failure/);
            should(JSON.stringify(error?.response)).not.match(/base_server/);
        } finally {
            serverWithSignature.computeServerSignatureAsync = original;
            await client.disconnect();
        }
    });
});

import { randomBytes } from "node:crypto";
import os from "node:os";
import path from "node:path";
import {
    MessageSecurityMode,
    type Nonce,
    OPCUACertificateManager,
    OPCUAClient,
    OPCUAServer,
    SecurityPolicy,
    type ServerSecureChannelLayer,
    type SignatureData
} from "node-opcua";
import type { Certificate } from "node-opcua-crypto";
import { describeWithLeakDetector as describe } from "node-opcua-leak-detector";
import should from "should";
import { createServerCertificateManager } from "../../test_helpers/createServerCertificateManager.js";

const port = 5879;

/**
 * A server that can sign the wrong data in its CreateSession response:
 * the signature is made with its own key, but over another client nonce.
 */
class ServerWithWrongSignature extends OPCUAServer {
    public signOverWrongNonce = false;
    protected override async computeServerSignatureAsync(
        channel: ServerSecureChannelLayer,
        clientCertificate: Certificate,
        clientNonce: Nonce
    ): Promise<SignatureData | undefined> {
        const nonce = this.signOverWrongNonce ? randomBytes(clientNonce.length) : clientNonce;
        return await super.computeServerSignatureAsync(channel, clientCertificate, nonce);
    }
}

// OPC 10000-4 §5.7.2.2 and §6.1.8: the client checks the server signature of the CreateSession response
describe("client checks the server signature in the CreateSession response", () => {
    let server: ServerWithWrongSignature;
    let endpointUrl: string;
    let clientCertificateManager: OPCUACertificateManager;

    before(async () => {
        clientCertificateManager = new OPCUACertificateManager({
            automaticallyAcceptUnknownCertificate: true,
            rootFolder: path.join(os.tmpdir(), "node-opcua-tmp", `client${port}`)
        });
        await clientCertificateManager.initialize();
        const serverCertificateManager = await createServerCertificateManager(port);
        server = new ServerWithWrongSignature({
            port,
            serverCertificateManager,
            securityPolicies: [SecurityPolicy.Basic256Sha256],
            securityModes: [MessageSecurityMode.SignAndEncrypt]
        });
        await server.start();
        endpointUrl = server.getEndpointUrl();
    });

    after(async () => {
        await server.shutdown();
        await clientCertificateManager.dispose();
    });

    async function tryCreateSession(): Promise<Error | null> {
        const client = OPCUAClient.create({
            securityMode: MessageSecurityMode.SignAndEncrypt,
            securityPolicy: SecurityPolicy.Basic256Sha256,
            clientCertificateManager,
            connectionStrategy: { maxRetry: 0 },
            endpointMustExist: false
        });
        await client.connect(endpointUrl);
        try {
            const session = await client.createSession();
            await session.close();
            return null;
        } catch (err) {
            return err as Error;
        } finally {
            await client.disconnect();
        }
    }

    it("creates the session when the server signature is good", async () => {
        server.signOverWrongNonce = false;
        should(await tryCreateSession()).eql(null);
    });

    it("refuses the session when the server signature is wrong", async () => {
        server.signOverWrongNonce = true;
        try {
            const err = await tryCreateSession();
            should(err).be.instanceOf(Error);
            should(err?.message).match(/BadApplicationSignatureInvalid/);
        } finally {
            server.signOverWrongNonce = false;
        }
    });
});

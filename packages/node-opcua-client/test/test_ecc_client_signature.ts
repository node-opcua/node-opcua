import "mocha";
import { InMemoryCertificateKeyPairProvider } from "node-opcua-common";
import "node-opcua-security-ecc";
import should from "should";

import { OPCUAClient, SecurityPolicy } from "../dist/index.js";

describe("OPCUAClient and the signature of a session with a policy for a key on an elliptic curve", () => {
    it("says that its key is not on a curve, and makes no request without a signature", async () => {
        // Given a client whose certificate has an RSA key
        const applicationUri = "urn:test:ecc-client-signature";
        const certificateKeyPairProvider = new InMemoryCertificateKeyPairProvider();
        await certificateKeyPairProvider.ensureCertificateExists({
            applicationUri,
            subject: "/CN=ecc-client-signature-test",
            dns: []
        });
        const client = OPCUAClient.create({ applicationUri, certificateKeyPairProvider });
        const computeClientSignature = (
            client as unknown as {
                computeClientSignature(
                    channel: { securityPolicy: SecurityPolicy },
                    serverCertificate: Buffer,
                    serverNonce: Buffer
                ): Promise<unknown>;
            }
        ).computeClientSignature.bind(client);

        // When it signs a session for a channel with ECC_nistP256
        const signature = computeClientSignature(
            { securityPolicy: SecurityPolicy.ECC_nistP256 },
            Buffer.alloc(16, 1),
            Buffer.alloc(32, 2)
        );

        // Then it fails with the reason
        await should(signature).be.rejectedWith(/needs a private key on an elliptic curve to sign the session/);
    });
});

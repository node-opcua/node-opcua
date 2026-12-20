import "mocha";
import "../source/index.js";
import {
    CertificatePurpose,
    convertPEMtoDER,
    createSelfSignedCertificate,
    ecKeyOperationsFromPrivateKey,
    generatePrivateKey,
    makePrivateKeyFromPem,
    privateKeyToPEM
} from "node-opcua-crypto";
import { computeSignature, computeSignatureAsync, SecurityPolicy, verifySignature } from "node-opcua-secure-channel";
import should from "should";

const policy = SecurityPolicy.ECC_nistP256;

async function makeIdentity(algorithm: number | { type: "ec"; namedCurve: "prime256v1" | "secp384r1" }, name: string) {
    const cryptoKey = await generatePrivateKey(algorithm as never);
    const { privPem } = await privateKeyToPEM(cryptoKey);
    const { cert } = await createSelfSignedCertificate({
        privateKey: cryptoKey,
        subject: `CN=session-signature-test-${name}`,
        applicationUri: `urn:session-signature-test:${name}`,
        purpose: CertificatePurpose.ForApplication
    });
    return { certificate: convertPEMtoDER(cert), privateKey: makePrivateKeyFromPem(privPem) };
}

describe("the application signatures of a session with ECC_nistP256", function (this: Mocha.Suite) {
    this.timeout(60 * 1000);
    const nonce = Buffer.alloc(32, 7);

    it("ESS-1 computeSignatureAsync gives an ECDSA signature that verifySignature takes, with no algorithm", async () => {
        // Given the certificate of a peer, and an application with a key on the curve P-256
        const peer = await makeIdentity({ type: "ec", namedCurve: "prime256v1" }, "peer");
        const signer = await makeIdentity({ type: "ec", namedCurve: "prime256v1" }, "signer");

        for (const key of [signer.privateKey, ecKeyOperationsFromPrivateKey(signer.privateKey)]) {
            // When the application signs the certificate of the peer and its nonce
            const signatureData = await computeSignatureAsync(peer.certificate, nonce, key, policy);

            // Then the signature is r and s of 32 bytes each, and the algorithm is null (OPC 10000-4 7.36)
            should(signatureData?.signature?.length).eql(64);
            should(signatureData?.algorithm ?? null).eql(null);
            // and it is good for the certificate of the signer, and for no other data
            if (!signatureData) {
                throw new Error("no signature");
            }
            should(verifySignature(peer.certificate, nonce, signatureData, signer.certificate, policy)).eql(true);
            should(verifySignature(peer.certificate, Buffer.alloc(32, 8), signatureData, signer.certificate, policy)).eql(false);
            should(verifySignature(peer.certificate, nonce, signatureData, peer.certificate, policy)).eql(false);
        }
    });

    it("ESS-2 computeSignature, the form with the private key, gives the same kind of signature", async () => {
        const peer = await makeIdentity({ type: "ec", namedCurve: "prime256v1" }, "peer");
        const signer = await makeIdentity({ type: "ec", namedCurve: "prime256v1" }, "signer");

        const signatureData = computeSignature(peer.certificate, nonce, signer.privateKey, policy);

        should(signatureData?.algorithm ?? null).eql(null);
        if (!signatureData) {
            throw new Error("no signature");
        }
        should(verifySignature(peer.certificate, nonce, signatureData, signer.certificate, policy)).eql(true);
    });

    it("ESS-3 computeSignatureAsync refuses an RSA key for ECC_nistP256", async () => {
        const peer = await makeIdentity({ type: "ec", namedCurve: "prime256v1" }, "peer");
        const signer = await makeIdentity(2048, "rsa-signer");

        await should(computeSignatureAsync(peer.certificate, nonce, signer.privateKey, policy)).be.rejectedWith(
            /signs with a private key on an elliptic curve/
        );
    });

    it("ESS-4 computeSignatureAsync refuses a key on a curve that the policy does not take", async () => {
        const peer = await makeIdentity({ type: "ec", namedCurve: "prime256v1" }, "peer");
        const signer = await makeIdentity({ type: "ec", namedCurve: "secp384r1" }, "p384-signer");

        await should(computeSignatureAsync(peer.certificate, nonce, signer.privateKey, policy)).be.rejectedWith(
            /the private key is on the curve secp384r1/
        );
    });

    it("ESS-5 computeSignatureAsync refuses the operations of a key on a curve for an RSA policy", async () => {
        const peer = await makeIdentity(2048, "rsa-peer");
        const signer = await makeIdentity({ type: "ec", namedCurve: "prime256v1" }, "signer");

        await should(
            computeSignatureAsync(
                peer.certificate,
                nonce,
                ecKeyOperationsFromPrivateKey(signer.privateKey),
                SecurityPolicy.Basic256Sha256
            )
        ).be.rejectedWith(/signs with an RSA key/);
    });

    it("ESS-6 computeSignatureAsync refuses a private key on a curve for an RSA policy", async () => {
        const peer = await makeIdentity(2048, "rsa-peer");
        const signer = await makeIdentity({ type: "ec", namedCurve: "prime256v1" }, "signer");

        await should(
            computeSignatureAsync(peer.certificate, nonce, signer.privateKey, SecurityPolicy.Basic256Sha256)
        ).be.rejectedWith(/signs with an RSA key/);
    });
});

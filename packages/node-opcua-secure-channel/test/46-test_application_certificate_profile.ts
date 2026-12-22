import "reflect-metadata";
import { webcrypto } from "node:crypto";
import * as x509 from "@peculiar/x509";
import type { Certificate } from "node-opcua-crypto";
import { StatusCodes } from "node-opcua-status-code";
import should from "should";
import { SecurityPolicy } from "../source/index.js";
import { checkApplicationCertificateProfile } from "../source/server/check_application_certificate_profile.js";

x509.cryptoProvider.set(webcrypto as unknown as Crypto);

interface CertificateOptions {
    keyUsage?: number | null;
    extendedKeyUsage?: string[] | null;
    modulusLength?: number;
    hash?: "SHA-1" | "SHA-256" | "SHA-384" | "SHA-512";
    curve?: "P-256";
}

const fullKeyUsage =
    x509.KeyUsageFlags.digitalSignature |
    x509.KeyUsageFlags.nonRepudiation |
    x509.KeyUsageFlags.keyEncipherment |
    x509.KeyUsageFlags.dataEncipherment;
const clientAuth = "1.3.6.1.5.5.7.3.2";
const serverAuth = "1.3.6.1.5.5.7.3.1";
const codeSigning = "1.3.6.1.5.5.7.3.3";

async function makeCertificate(options: CertificateOptions = {}): Promise<Certificate> {
    const hash = options.hash ?? "SHA-256";
    const algorithm = options.curve
        ? { name: "ECDSA", namedCurve: options.curve, hash }
        : {
              name: "RSASSA-PKCS1-v1_5",
              hash,
              publicExponent: new Uint8Array([1, 0, 1]),
              modulusLength: options.modulusLength ?? 2048
          };
    const keys = (await webcrypto.subtle.generateKey(algorithm, true, ["sign", "verify"])) as CryptoKeyPair;
    const keyUsage = options.keyUsage === undefined ? fullKeyUsage : options.keyUsage;
    const extendedKeyUsage = options.extendedKeyUsage === undefined ? [clientAuth, serverAuth] : options.extendedKeyUsage;
    const extensions: x509.Extension[] = [new x509.BasicConstraintsExtension(false, undefined, true)];
    if (keyUsage !== null) {
        extensions.push(new x509.KeyUsagesExtension(keyUsage, true));
    }
    if (extendedKeyUsage !== null) {
        extensions.push(new x509.ExtendedKeyUsageExtension(extendedKeyUsage, false));
    }
    const certificate = await x509.X509CertificateGenerator.createSelfSigned({
        serialNumber: "01",
        name: "CN=test client",
        notBefore: new Date(Date.now() - 3600 * 1000),
        notAfter: new Date(Date.now() + 3600 * 1000),
        signingAlgorithm: algorithm,
        keys,
        extensions
    });
    return Buffer.from(certificate.rawData);
}

describe("checkApplicationCertificateProfile - the profile of the certificate of an application", function () {
    this.timeout(60000);

    const sameStatus = (actual: { name: string }, expected: { name: string }) => should(actual.name).eql(expected.name);

    it("CP1 accepts a correct RSA 2048 SHA-256 certificate, with or without a security policy", async () => {
        const certificate = await makeCertificate();
        sameStatus(checkApplicationCertificateProfile(certificate, SecurityPolicy.Basic256Sha256), StatusCodes.Good);
        sameStatus(checkApplicationCertificateProfile(certificate), StatusCodes.Good);
    });

    it("CP2 refuses an RSA certificate without keyEncipherment", async () => {
        const certificate = await makeCertificate({
            keyUsage: x509.KeyUsageFlags.digitalSignature | x509.KeyUsageFlags.dataEncipherment
        });
        sameStatus(
            checkApplicationCertificateProfile(certificate, SecurityPolicy.Basic256Sha256),
            StatusCodes.BadCertificateUseNotAllowed
        );
    });

    it("CP3 refuses a certificate without digitalSignature", async () => {
        const certificate = await makeCertificate({
            keyUsage: x509.KeyUsageFlags.keyEncipherment | x509.KeyUsageFlags.dataEncipherment
        });
        sameStatus(
            checkApplicationCertificateProfile(certificate, SecurityPolicy.Basic256Sha256),
            StatusCodes.BadCertificateUseNotAllowed
        );
    });

    it("CP4 refuses a certificate whose extended key usage has no clientAuth", async () => {
        const certificate = await makeCertificate({ extendedKeyUsage: [codeSigning] });
        sameStatus(
            checkApplicationCertificateProfile(certificate, SecurityPolicy.Basic256Sha256),
            StatusCodes.BadCertificateUseNotAllowed
        );
    });

    it("CP5 accepts a certificate without an extended key usage", async () => {
        const certificate = await makeCertificate({ extendedKeyUsage: null });
        sameStatus(checkApplicationCertificateProfile(certificate, SecurityPolicy.Basic256Sha256), StatusCodes.Good);
    });

    it("CP5b refuses a certificate without a key usage extension", async () => {
        const certificate = await makeCertificate({ keyUsage: null });
        sameStatus(
            checkApplicationCertificateProfile(certificate, SecurityPolicy.Basic256Sha256),
            StatusCodes.BadCertificateUseNotAllowed
        );
    });

    it("CP6 refuses a SHA-1 signature for Basic256Sha256 and accepts it for Basic256", async () => {
        const certificate = await makeCertificate({ hash: "SHA-1" });
        sameStatus(
            checkApplicationCertificateProfile(certificate, SecurityPolicy.Basic256Sha256),
            StatusCodes.BadCertificatePolicyCheckFailed
        );
        sameStatus(checkApplicationCertificateProfile(certificate, SecurityPolicy.Basic256), StatusCodes.Good);
    });

    it("CP7 refuses an RSA 1024 key for the 2048 bit policies and accepts it for Basic128Rsa15", async () => {
        const certificate = await makeCertificate({ modulusLength: 1024 });
        sameStatus(
            checkApplicationCertificateProfile(certificate, SecurityPolicy.Basic256Sha256),
            StatusCodes.BadCertificatePolicyCheckFailed
        );
        sameStatus(
            checkApplicationCertificateProfile(certificate, SecurityPolicy.Aes128_Sha256_RsaOaep),
            StatusCodes.BadCertificatePolicyCheckFailed
        );
        sameStatus(checkApplicationCertificateProfile(certificate, SecurityPolicy.Basic128Rsa15), StatusCodes.Good);
    });

    it("CP8 accepts an RSA 4096 key", async () => {
        const certificate = await makeCertificate({ modulusLength: 4096 });
        sameStatus(checkApplicationCertificateProfile(certificate, SecurityPolicy.Basic256Sha256), StatusCodes.Good);
    });

    it("CP9 accepts an elliptic curve certificate that has digitalSignature only", async () => {
        const certificate = await makeCertificate({
            curve: "P-256",
            keyUsage: x509.KeyUsageFlags.digitalSignature,
            extendedKeyUsage: [clientAuth]
        });
        sameStatus(checkApplicationCertificateProfile(certificate, SecurityPolicy.ECC_nistP256), StatusCodes.Good);
        sameStatus(checkApplicationCertificateProfile(certificate), StatusCodes.Good);
    });

    it("CP10 does not check the key size or the hash when the policy is None or unknown", async () => {
        const certificate = await makeCertificate({ modulusLength: 1024, hash: "SHA-1" });
        sameStatus(checkApplicationCertificateProfile(certificate, SecurityPolicy.None), StatusCodes.Good);
        sameStatus(checkApplicationCertificateProfile(certificate, SecurityPolicy.Invalid), StatusCodes.Good);
    });
});

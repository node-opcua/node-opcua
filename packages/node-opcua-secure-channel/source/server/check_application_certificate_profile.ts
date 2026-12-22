import { type Certificate, exploreCertificate } from "node-opcua-crypto";
import { type StatusCode, StatusCodes } from "node-opcua-status-code";
import { SecurityPolicy } from "../security_policy.js";

interface RsaPolicyProfile {
    /** smallest RSA key, in bits */
    minimumKeyBits: number;
    /** hash functions allowed in the signature of the certificate */
    hashes: ReadonlySet<string>;
}

const sha1AndAbove = new Set(["sha1", "sha256", "sha384", "sha512"]);
const sha2 = new Set(["sha256", "sha384", "sha512"]);

/**
 * The certificate profile of each RSA security policy (OPC 10000-7, the profile of the policy).
 * The key size is in bits. The maximum key size is not enforced.
 */
const rsaPolicyProfiles: Partial<Record<SecurityPolicy, RsaPolicyProfile>> = {
    [SecurityPolicy.Basic128Rsa15]: { minimumKeyBits: 1024, hashes: sha1AndAbove },
    [SecurityPolicy.Basic256]: { minimumKeyBits: 1024, hashes: sha1AndAbove },
    [SecurityPolicy.Basic256Sha256]: { minimumKeyBits: 2048, hashes: sha2 },
    [SecurityPolicy.Aes128_Sha256_RsaOaep]: { minimumKeyBits: 2048, hashes: sha2 },
    [SecurityPolicy.Aes256_Sha256_RsaPss]: { minimumKeyBits: 2048, hashes: sha2 }
};

/**
 * The hash of a signature algorithm of a certificate: a name, "refused" or "unknown".
 * The algorithm is given by its name or by its OID.
 */
function hashOfSignatureAlgorithm(identifier: string): string {
    switch (identifier) {
        case "md2WithRSAEncryption":
        case "1.2.840.113549.1.1.2":
        case "md4WithRSAEncryption":
        case "1.2.840.113549.1.1.3":
        case "md5WithRSAEncryption":
        case "1.2.840.113549.1.1.4":
            return "refused";
        case "sha1WithRSAEncryption":
        case "1.2.840.113549.1.1.5":
            return "sha1";
        case "sha256WithRSAEncryption":
        case "1.2.840.113549.1.1.11":
            return "sha256";
        case "sha384WithRSAEncryption":
        case "1.2.840.113549.1.1.12":
            return "sha384";
        case "sha512WithRSAEncryption":
        case "1.2.840.113549.1.1.13":
            return "sha512";
        default:
            // RSASSA-PSS keeps its hash in the parameters, and an unlisted algorithm has no rule here:
            // both are accepted so that an unusual certificate keeps working
            return "unknown";
    }
}

/**
 * Checks that the certificate of an application fits the profile of OPC UA.
 *
 * - Key usage (OPC 10000-6, 6.2.2): `digitalSignature` for every key. For an RSA key also
 *   `keyEncipherment` and `dataEncipherment`.
 * - Extended key usage (OPC 10000-6, 6.2.2): when the certificate has the extension, it has `clientAuth`.
 * - Key size and signature hash (OPC 10000-7, the profile of the security policy): checked for an RSA
 *   key with an RSA security policy.
 *
 * @param certificate the certificate of the application (DER)
 * @param securityPolicy the security policy of the channel, when it is known
 * @returns Good, or the Bad status code that describes the first rule that fails
 */
export function checkApplicationCertificateProfile(certificate: Certificate, securityPolicy?: SecurityPolicy): StatusCode {
    const { tbsCertificate, signatureAlgorithm } = exploreCertificate(certificate);
    const keyUsage = tbsCertificate.extensions?.keyUsage;
    const keyInfo = tbsCertificate.subjectPublicKeyInfo;
    // keyType is optional: a key without it is an RSA key
    const isRsa = keyInfo.keyType !== "ec";

    if (!keyUsage?.digitalSignature) {
        return StatusCodes.BadCertificateUseNotAllowed;
    }
    if (isRsa && !(keyUsage.dataEncipherment && keyUsage.keyEncipherment)) {
        return StatusCodes.BadCertificateUseNotAllowed;
    }

    const extKeyUsage = tbsCertificate.extensions?.extKeyUsage;
    if (extKeyUsage && !extKeyUsage.clientAuth) {
        return StatusCodes.BadCertificateUseNotAllowed;
    }

    const profile = securityPolicy ? rsaPolicyProfiles[securityPolicy] : undefined;
    if (isRsa) {
        const hash = hashOfSignatureAlgorithm(signatureAlgorithm.identifier);
        if (hash === "refused") {
            return StatusCodes.BadCertificatePolicyCheckFailed;
        }
        if (profile) {
            // keyLength is in bytes
            if (keyInfo.keyLength * 8 < profile.minimumKeyBits) {
                return StatusCodes.BadCertificatePolicyCheckFailed;
            }
            if (hash !== "unknown" && !profile.hashes.has(hash)) {
                return StatusCodes.BadCertificatePolicyCheckFailed;
            }
        }
    }
    return StatusCodes.Good;
}

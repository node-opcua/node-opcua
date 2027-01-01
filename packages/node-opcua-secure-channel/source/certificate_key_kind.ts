/**
 * @module node-opcua-secure-channel
 *
 * Which certificate of an application serves a SecurityPolicy. A policy for an RSA key takes any
 * RSA certificate; a policy for a key on an elliptic curve takes a certificate on one of its
 * curves (`CryptoFactory.certificateCurves`). A client and a server with several certificates
 * use these functions to choose one.
 */
import { X509Certificate } from "node:crypto";
import type { ICertificateKeyPairProvider } from "node-opcua-common";
import type { IEcKeyOperations } from "node-opcua-crypto";
import { type Certificate, split_der } from "node-opcua-crypto/web";
import { ecKeyOperationsOfProvider } from "./key_agreement.js";
import { type CryptoFactory, getAsymmetricKeyType } from "./security_policy.js";

/**
 * The kind of the key of a certificate: `"rsa"`, or the OpenSSL name of its curve, such as
 * `"prime256v1"` or `"secp384r1"`. `"ec"` is a key on a curve whose name is not known.
 * @internal
 */
export type CertificateKeyKind = string;

/** The name of the curve of the leaf of `certificate` ("ec" when it has no name), or null for another key. */
function curveOfCertificate(certificate: Certificate): string | null {
    try {
        const { asymmetricKeyType, asymmetricKeyDetails } = new X509Certificate(split_der(certificate)[0]).publicKey;
        return asymmetricKeyType === "ec" ? (asymmetricKeyDetails?.namedCurve ?? "ec") : null;
    } catch {
        return null;
    }
}

/**
 * The kind of the key of a user or application certificate.
 * @internal
 */
export function keyKindOfCertificate(certificate: Certificate): CertificateKeyKind {
    return curveOfCertificate(certificate) ?? "rsa";
}

/**
 * The name of the curve of a key on an elliptic curve. The key says it when it can without a
 * wait, and its certificate says it for the others, such as a key in an HSM.
 * @internal
 */
export function keyKindOfCurveKey(
    keyOperations: IEcKeyOperations,
    certificate: Certificate | null | undefined
): CertificateKeyKind {
    return keyOperations.getKeyMetadataSync?.().namedCurve ?? ((certificate && curveOfCertificate(certificate)) || "ec");
}

/**
 * The kind of the key of a provider. It throws the error of a provider that cannot give its key.
 * @internal
 */
export function keyKindOfProvider(provider: ICertificateKeyPairProvider): CertificateKeyKind {
    const keyOperations = ecKeyOperationsOfProvider(provider);
    return keyOperations ? keyKindOfCurveKey(keyOperations, provider.getCertificateChain()[0]) : "rsa";
}

/**
 * true when a certificate with a key of this kind serves the policy of `cryptoFactory`. A curve
 * that is not known, on either side, is accepted here: the signature checks the curve again.
 * @internal
 */
export function policyAcceptsKeyKind(cryptoFactory: CryptoFactory, keyKind: CertificateKeyKind): boolean {
    if (getAsymmetricKeyType(cryptoFactory) === "rsa" || keyKind === "rsa") {
        return getAsymmetricKeyType(cryptoFactory) === "rsa" && keyKind === "rsa";
    }
    return keyKind === "ec" || !cryptoFactory.certificateCurves || cryptoFactory.certificateCurves.includes(keyKind);
}

/** the slots of a certificate store for the curves of `eccSecurityPolicies` */
const slotOfCurve = { prime256v1: "EccNistP256", secp384r1: "EccNistP384" } as const;

/**
 * The slot of a certificate store that holds the certificate for a policy for a key on an
 * elliptic curve: the slot of the first curve of the policy that has one, and null when none has.
 * @internal
 */
export function certificateSlotOfCurvePolicy(cryptoFactory: CryptoFactory): "EccNistP256" | "EccNistP384" | null {
    for (const curve of cryptoFactory.certificateCurves ?? ["prime256v1"]) {
        if (Object.hasOwn(slotOfCurve, curve)) {
            return slotOfCurve[curve as keyof typeof slotOfCurve];
        }
    }
    return null;
}

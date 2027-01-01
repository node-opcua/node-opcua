/**
 * @module node-opcua-server
 *
 * The choice of the endpoint of a discovery server that a server registers with.
 *
 * This module is for the RegisterServerManager. It is not part of the API of the package.
 */
import type { UAString } from "node-opcua-basic-types";
import { type Certificate, exploreCertificate } from "node-opcua-crypto/web";
import {
    type CertificateKeyKind,
    fromURI,
    getCryptoFactory,
    getSecurityPolicyKeyType,
    getSecurityPolicyLevel,
    MessageSecurityMode,
    policyAcceptsKeyKind,
    SecurityPolicy
} from "node-opcua-secure-channel";
import type { EndpointDescription } from "node-opcua-types";

/** The family of the key of a certificate: an RSA key or a key on an elliptic curve. */
export type KeyFamily = "rsa" | "ec";

/** The family of the key of `certificate`: "ec" for a key on an elliptic curve, and "rsa" for the others. */
export function keyFamilyOfCertificate(certificate: Certificate): KeyFamily {
    return exploreCertificate(certificate).tbsCertificate.subjectPublicKeyInfo.keyType === "ec" ? "ec" : "rsa";
}

const uaBinaryTransportProfileUri = "http://opcfoundation.org/UA-Profile/Transport/uatcp-uasc-uabinary";

/** The order of preference of two policies of the same family: the higher one first. */
export function securityPolicyLevel(securityPolicy: UAString): number {
    switch (securityPolicy) {
        case SecurityPolicy.None:
            return 0;
        case SecurityPolicy.Basic128:
            return 1;
        case SecurityPolicy.Basic128Rsa15:
            return 2;
        case SecurityPolicy.Basic192:
            return 3;
        case SecurityPolicy.Basic192Rsa15:
            return 4;
        case SecurityPolicy.Basic256:
            return 5;
        case SecurityPolicy.Basic256Rsa15:
            return 6;
        case SecurityPolicy.Aes128_Sha256_RsaOaep:
        case SecurityPolicy.ECC_nistP256:
        case SecurityPolicy.ECC_nistP256_AesGcm:
        case SecurityPolicy.ECC_nistP256_ChaChaPoly:
            return 7;
        case SecurityPolicy.Basic256Sha256:
            return 8;
        case SecurityPolicy.Aes256_Sha256_RsaPss:
            return 9;
        default:
            // a policy that an application defined gives its level in its CryptoFactory
            return getSecurityPolicyLevel(securityPolicy) ?? 0;
    }
}

/**
 * The family of the key that the policy of an endpoint needs: "ec" for a policy for a key on an
 * elliptic curve, "rsa" for the other policies, and null for the policy None or a policy
 * that node-opcua does not know.
 */
export function keyFamilyOfPolicy(securityPolicyUri: UAString): KeyFamily | null {
    const securityPolicy = fromURI(securityPolicyUri);
    if (securityPolicy === SecurityPolicy.Invalid || securityPolicy === SecurityPolicy.None) {
        return null;
    }
    // a policy of node-opcua that has no CryptoFactory (Basic128, Basic192, ...) is "rsa"
    return getSecurityPolicyKeyType(securityPolicy) ?? "rsa";
}

/** The strongest first: the higher mode, then the higher policy, then the higher securityLevel. */
function sortEndpointBySecurityLevel(endpoints: EndpointDescription[]): EndpointDescription[] {
    endpoints.sort((a: EndpointDescription, b: EndpointDescription) => {
        if (a.securityMode !== b.securityMode) {
            return b.securityMode - a.securityMode;
        }
        if (a.securityPolicyUri !== b.securityPolicyUri) {
            return securityPolicyLevel(b.securityPolicyUri) - securityPolicyLevel(a.securityPolicyUri);
        }
        return b.securityLevel - a.securityLevel;
    });
    return endpoints;
}

/**
 * The endpoint of a discovery server that a server with a certificate of the key family `keyFamily`
 * registers with: an endpoint of the UA binary transport whose policy is for that family of key,
 * with SignAndEncrypt, then Sign, then None, and the strongest policy of that mode.
 *
 * An endpoint whose policy is for the other family is never chosen: the registration uses the
 * certificate of the server, and that policy cannot use its key. With `keyKind`, the kind of the
 * key of that certificate, an endpoint whose policy is for another curve is not chosen either.
 */
export function findSecureEndpoint(
    endpoints: EndpointDescription[],
    keyFamily: KeyFamily,
    keyKind: CertificateKeyKind = keyFamily
): EndpointDescription | null {
    // we only care about binary tcp transport endpoints whose policy can use the key of the server
    endpoints = endpoints.filter((e: EndpointDescription) => {
        if (e.transportProfileUri !== uaBinaryTransportProfileUri) {
            return false;
        }
        const family = keyFamilyOfPolicy(e.securityPolicyUri);
        if (family === null || family !== keyFamily) {
            return family === null;
        }
        const cryptoFactory = getCryptoFactory(fromURI(e.securityPolicyUri));
        return !cryptoFactory || policyAcceptsKeyKind(cryptoFactory, keyKind);
    });

    // prefer SignAndEncrypt, then Sign, then None: filter the full list at each step,
    // not the (already empty) result of the previous step
    const byMode = (securityMode: MessageSecurityMode) =>
        endpoints.filter((e: EndpointDescription) => e.securityMode === securityMode);

    let candidates = byMode(MessageSecurityMode.SignAndEncrypt);
    if (candidates.length === 0) {
        candidates = byMode(MessageSecurityMode.Sign);
    }
    if (candidates.length === 0) {
        candidates = byMode(MessageSecurityMode.None);
    }
    candidates = sortEndpointBySecurityLevel(candidates);
    return candidates[0] ?? null;
}

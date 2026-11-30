import { exploreCertificate } from "node-opcua-crypto";
import { NodeId, resolveNodeId, sameNodeId } from "node-opcua-nodeid";
import { eccCertificateTypes, rsaCertificateTypesArray } from "../../clientTools/certificate_types.js";

/** The part of a key description that decides its certificate type. */
export interface KeyKind {
    type: string;
    namedCurve?: string;
}

// OPC UA Part 12, 7.8.4.11 to 7.8.4.14: each type takes a key on one curve.
// secp521r1 and brainpoolP512r1 have no certificate type.
const certificateTypeOfCurve: { [namedCurve: string]: NodeId } = {
    prime256v1: eccCertificateTypes.EccNistP256ApplicationCertificateType,
    secp384r1: eccCertificateTypes.EccNistP384ApplicationCertificateType,
    brainpoolP256r1: eccCertificateTypes.EccBrainpoolP256r1ApplicationCertificateType,
    brainpoolP384r1: eccCertificateTypes.EccBrainpoolP384r1ApplicationCertificateType
};
const curveCertificateTypes = Object.values(certificateTypeOfCurve);

/**
 * The certificate types of a group that gives no list of its own: the RSA
 * types, or for a key on a curve the one type of that curve, if it has one.
 */
export function certificateTypesForKey(key: KeyKind): NodeId[] {
    if (key.type !== "ec") {
        return rsaCertificateTypesArray;
    }
    const curveType = certificateTypeOfCurve[key.namedCurve ?? ""];
    return curveType ? [curveType] : [];
}

/**
 * false when the certificate type is for another kind of key: an RSA type for
 * a key on a curve, an ECC type for an RSA key, or the type of another curve.
 */
export function certificateTypeMatchesKey(certificateTypeId: NodeId | string | undefined | null, key: KeyKind): boolean {
    if (!certificateTypeId || (key.type !== "rsa" && key.type !== "ec")) {
        return true;
    }
    let typeNodeId: NodeId;
    try {
        typeNodeId = resolveNodeId(certificateTypeId);
    } catch {
        return true; // the caller answers for a type that cannot be resolved
    }
    if (sameNodeId(typeNodeId, NodeId.nullNodeId)) {
        return true;
    }
    const isOneOf = (types: NodeId[]) => types.some((t) => sameNodeId(t, typeNodeId));
    if (isOneOf(rsaCertificateTypesArray)) {
        return key.type === "rsa";
    }
    if (isOneOf(curveCertificateTypes)) {
        const curveType = certificateTypeOfCurve[key.namedCurve ?? ""];
        return key.type === "ec" && !!curveType && sameNodeId(curveType, typeNodeId);
    }
    if (sameNodeId(typeNodeId, eccCertificateTypes.EccApplicationCertificateType)) {
        return key.type === "ec";
    }
    if (isOneOf(Object.values(eccCertificateTypes))) {
        return false; // the types of Curve25519 and Curve448: not an RSA key, not a key on a NIST or brainpool curve
    }
    return true;
}

/** The kind of the public key of a certificate, or undefined when it cannot be read. */
export function keyKindOfCertificate(certificate: Buffer): KeyKind | undefined {
    try {
        const info = exploreCertificate(certificate).tbsCertificate.subjectPublicKeyInfo;
        return info.keyType ? { type: info.keyType, namedCurve: info.namedCurve } : undefined;
    } catch {
        return undefined;
    }
}

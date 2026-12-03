import { exploreCertificate } from "node-opcua-crypto";
import { NodeId, resolveNodeId, sameNodeId } from "node-opcua-nodeid";
import type { ApplicationCertificateType } from "node-opcua-pki";
import { eccCertificateTypes, rsaCertificateTypes, rsaCertificateTypesArray } from "../../clientTools/certificate_types.js";

/** The part of a key description that decides its certificate type. */
export interface KeyKind {
    type: string;
    namedCurve?: string;
}

/** One certificate type: its NodeId, the name of its slot in a certificate store, and the kind of its key. */
export interface CertificateTypeEntry {
    certificateTypeId: NodeId;
    /** the name of the slot of this type in a certificate store of node-opcua-pki */
    slotName: ApplicationCertificateType;
    key: KeyKind;
}

/**
 * The certificate types that a slot of a certificate store can hold, with the
 * name of the slot and the kind of the key (OPC UA Part 12, 7.8.4.8 to 7.8.4.14).
 * secp521r1 and brainpoolP512r1 have no certificate type.
 */
export const certificateTypeTable: readonly CertificateTypeEntry[] = [
    { certificateTypeId: rsaCertificateTypes.RsaMinApplicationCertificateType, slotName: "RsaMin", key: { type: "rsa" } },
    { certificateTypeId: rsaCertificateTypes.RsaSha256ApplicationCertificateType, slotName: "RsaSha256", key: { type: "rsa" } },
    {
        certificateTypeId: eccCertificateTypes.EccNistP256ApplicationCertificateType,
        slotName: "EccNistP256",
        key: { type: "ec", namedCurve: "prime256v1" }
    },
    {
        certificateTypeId: eccCertificateTypes.EccNistP384ApplicationCertificateType,
        slotName: "EccNistP384",
        key: { type: "ec", namedCurve: "secp384r1" }
    },
    {
        certificateTypeId: eccCertificateTypes.EccBrainpoolP256r1ApplicationCertificateType,
        slotName: "EccBrainpoolP256r1",
        key: { type: "ec", namedCurve: "brainpoolP256r1" }
    },
    {
        certificateTypeId: eccCertificateTypes.EccBrainpoolP384r1ApplicationCertificateType,
        slotName: "EccBrainpoolP384r1",
        key: { type: "ec", namedCurve: "brainpoolP384r1" }
    }
];

/** The entry of a certificate type, or undefined when no slot holds that type. */
export function certificateTypeEntryOf(certificateTypeId: NodeId): CertificateTypeEntry | undefined {
    return certificateTypeTable.find((e) => sameNodeId(e.certificateTypeId, certificateTypeId));
}

/** The entry of a slot name, or undefined for a name that is not in the table. */
export function certificateTypeEntryOfSlot(slotName: string): CertificateTypeEntry | undefined {
    return certificateTypeTable.find((e) => e.slotName === slotName);
}

// Each ECC type of the table takes a key on one curve.
const certificateTypeOfCurve: { [namedCurve: string]: NodeId } = Object.fromEntries(
    certificateTypeTable.filter((e) => e.key.type === "ec").map((e) => [e.key.namedCurve, e.certificateTypeId])
);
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

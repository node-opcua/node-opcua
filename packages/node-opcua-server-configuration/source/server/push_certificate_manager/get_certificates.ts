import fs from "node:fs";
import path from "node:path";
import { type Certificate, readCertificateChain } from "node-opcua-crypto";
import { type NodeId, sameNodeId } from "node-opcua-nodeid";
import { StatusCodes } from "node-opcua-status-code";
import { rsaCertificateTypesArray } from "../../clientTools/certificate_types.js";
import type { GetCertificatesResult } from "../../push_certificate_manager.js";
import type { PushCertificateManagerInternalContext } from "./internal_context.js";
import { certificateTypesForKey, keyKindOfCertificate } from "./key_certificate_types.js";
import { resolveCertificateGroupContext } from "./util.js";

/** The first certificate of a file (the leaf, without its issuers), or undefined when the file is missing or cannot be read. */
function readLeafCertificate(filename: string): Certificate | undefined {
    if (!fs.existsSync(filename)) {
        return undefined;
    }
    try {
        return readCertificateChain(filename)[0];
    } catch {
        return undefined;
    }
}

/**
 * The certificate type of a certificate, from its public key.
 * For an RSA key, the first RSA type that the group allows, or the SHA-256 RSA type.
 * Gives undefined when the key has no certificate type.
 */
function certificateTypeOfCertificate(certificate: Certificate, allowedTypes: NodeId[] | undefined): NodeId | undefined {
    const keyKind = keyKindOfCertificate(certificate);
    if (!keyKind) {
        return undefined;
    }
    const types = certificateTypesForKey(keyKind);
    if (types.length === 0) {
        return undefined;
    }
    if (types.length === 1) {
        return types[0];
    }
    return types.find((t) => allowedTypes?.some((a) => sameNodeId(a, t))) ?? rsaCertificateTypesArray[0];
}

/**
 * ServerConfiguration.GetCertificates (OPC 10000-12, 7.10.8).
 * One entry for each certificate that the group has now: the first certificate,
 * then the certificate of each other slot of the certificate manager.
 * Each certificate is the DER of the leaf only.
 */
export async function executeGetCertificates(
    context: PushCertificateManagerInternalContext,
    certificateGroupId: NodeId | string
): Promise<GetCertificatesResult> {
    const groupContext = resolveCertificateGroupContext(context, certificateGroupId);
    if (groupContext.statusCode.isNotGood() || !groupContext.certificateManager) {
        return { statusCode: groupContext.statusCode };
    }
    const { certificateManager, allowedTypes } = groupContext;

    // The server serves, and UpdateCertificate replaces, this file.
    const firstFile = path.resolve(certificateManager.rootDir, "own/certs/certificate.pem");
    const files = [firstFile];
    for (const slot of certificateManager.slots) {
        if (slot.isDefault) {
            continue;
        }
        const file = path.resolve(slot.certificateFile);
        if (!files.includes(file)) {
            files.push(file);
        }
    }

    const certificateTypeIds: NodeId[] = [];
    const certificates: Buffer[] = [];
    for (const file of files) {
        const certificate = readLeafCertificate(file);
        if (!certificate) {
            continue;
        }
        const certificateTypeId = certificateTypeOfCertificate(certificate, allowedTypes);
        if (!certificateTypeId) {
            continue;
        }
        certificateTypeIds.push(certificateTypeId);
        certificates.push(certificate);
    }
    return { statusCode: StatusCodes.Good, certificateTypeIds, certificates };
}

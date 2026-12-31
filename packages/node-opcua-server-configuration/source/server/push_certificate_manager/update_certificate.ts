import { createPublicKey } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { assert } from "node-opcua-assert";
import type { ByteString } from "node-opcua-basic-types";
import {
    type CertificateManager,
    type OPCUACertificateManager,
    reportEllipticCurveKeyIsExperimental
} from "node-opcua-certificate-manager";
import { _toExportableKeyObject, exploreCertificate } from "node-opcua-crypto";
import {
    type Certificate,
    certificateMatchesPrivateKey,
    coercePEMorDerToPrivateKey,
    coercePrivateKeyPem,
    combine_der,
    extractPublicKeyFromCertificateSync,
    makeSHA1Thumbprint,
    type PrivateKey,
    toPem
} from "node-opcua-crypto/web";
import { checkDebugFlag, make_debugLog, make_errorLog, make_warningLog } from "node-opcua-debug";
import { NodeId, resolveNodeId, sameNodeId } from "node-opcua-nodeid";
import { type StatusCode, StatusCodes } from "node-opcua-status-code";

import type { UpdateCertificateResult } from "../../push_certificate_manager.js";
import { validateCertificateAndChain } from "../certificate_validation.js";
import {
    passphraseForNewPrivateKey,
    resolveCertificateTarget,
    type SlotCertificateTarget,
    slotHasPlainKeyFile
} from "./certificate_target.js";
import type { PushCertificateManagerInternalContext } from "./internal_context.js";
import { certificateTypeMatchesKey, certificateTypesForKey, keyKindOfCertificate } from "./key_certificate_types.js";
import { findCertificateGroupName, resolveCertificateGroupContext, validateCertificateType } from "./util.js";

const errorLog = make_errorLog("ServerConfiguration");
const warningLog = make_warningLog("ServerConfiguration");
const debugLog = make_debugLog("ServerConfiguration");
const doDebug = checkDebugFlag("ServerConfiguration");

function certificateHasApplicationUri(certificate: Certificate, applicationUri: string): boolean {
    try {
        const uris = exploreCertificate(certificate).tbsCertificate.extensions?.subjectAltName?.uniformResourceIdentifier ?? [];
        return uris.includes(applicationUri);
    } catch {
        return false;
    }
}

// Helper: Stage issuer certificates to temporary files
async function preInstallIssuerCertificates(
    serverImpl: PushCertificateManagerInternalContext,
    certificateManager: CertificateManager,
    issuerCertificates: ByteString[] | undefined
): Promise<void> {
    if (issuerCertificates && issuerCertificates.length > 0) {
        const issuerFolder = certificateManager.issuersCertFolder;
        await fs.promises.mkdir(issuerFolder, { recursive: true });

        for (let i = 0; i < issuerCertificates.length; i++) {
            const issuerCert = issuerCertificates[i];
            const thumbprint = makeSHA1Thumbprint(issuerCert).toString("hex");

            const finalIssuerFileDER = path.join(issuerFolder, `issuer_${thumbprint}.der`);
            const finalIssuerFilePEM = path.join(issuerFolder, `issuer_${thumbprint}.pem`);
            const issuerCertPEM = toPem(issuerCert, "CERTIFICATE");

            await serverImpl.fileTransactionManager.stageFile(finalIssuerFileDER, issuerCert);
            await serverImpl.fileTransactionManager.stageFile(finalIssuerFilePEM, issuerCertPEM, "utf-8");

            doDebug && debugLog(`Staged issuer certificate ${i + 1}/${issuerCertificates.length}: ${thumbprint}`);
        }
    }
}

// Helper: Stage main certificate to temporary files
//
// The PEM file contains the full chain (leaf + issuer CAs) so that
// getCertificateChain() returns the complete chain.  This allows
// OpenSecureChannel and CreateSession to present the full chain to
// connecting clients, enabling them to build and verify the trust
// path without needing all CA certificates pre-installed.
async function preInstallCertificate(
    serverImpl: PushCertificateManagerInternalContext,
    certificateManager: CertificateManager,
    certificate: Certificate,
    issuerCertificates?: Certificate[]
): Promise<void> {
    const certFolder = certificateManager.ownCertFolder;
    const destPEM = path.join(certFolder, "certificate.pem");

    // Build the full chain: leaf first, then issuer CAs
    const certificateChain: Certificate[] = [certificate, ...(issuerCertificates ?? [])];
    const certificatePEM = toPem(combine_der(certificateChain), "CERTIFICATE");

    await serverImpl.fileTransactionManager.stageFile(destPEM, certificatePEM, "utf-8");

    // Clean up any leftover certificate.der from previous installations.
    // Since DER is no longer written, a stale file would be misleading.
    const legacyDER = path.join(certFolder, "certificate.der");
    if (fs.existsSync(legacyDER)) {
        serverImpl.fileTransactionManager.stageFileRemoval(legacyDER);
    }
}

/**
 * Encode `privateKeyObj` as a PKCS#8 PEM string, encrypted with `passphrase`
 * (aes-256-cbc — same cipher `writePrivateKeyFile` uses) when given, plaintext
 * otherwise. Never touches disk — the caller stages the resulting string via
 * `FileTransactionManager.stagePrivateKeyFile()`, so an encrypted key is the only form
 * that is ever written, whether to the staging temp file or the final
 * destination.
 */
function encodePrivateKeyPem(privateKeyObj: PrivateKey, passphrase: string | undefined): string {
    if (passphrase === undefined) {
        return coercePrivateKeyPem(privateKeyObj);
    }
    const keyObject = _toExportableKeyObject(privateKeyObj);
    return keyObject.export({ type: "pkcs8", format: "pem", cipher: "aes-256-cbc", passphrase }) as string;
}

// Helper: Stage private key to temporary file. False when the store cannot take a new key.
async function preInstallPrivateKey(
    serverImpl: PushCertificateManagerInternalContext,
    certificateManager: CertificateManager,
    privateKeyFormat: string,
    privateKey: Buffer | string | undefined
): Promise<boolean> {
    assert(privateKeyFormat.toUpperCase() === "PEM");

    if (privateKey) {
        const privateKeyObj = coercePEMorDerToPrivateKey(privateKey as string | Buffer);
        // If the certificate manager is configured with a privateKeyPassphrase,
        // the staged (and later applied) key must be encrypted with it — never
        // written back to disk in clear.
        const { supported, passphrase } = await passphraseForNewPrivateKey(certificateManager);
        if (!supported) {
            return false;
        }
        const privateKeyPEM = encodePrivateKeyPem(privateKeyObj, passphrase);
        await serverImpl.fileTransactionManager.stagePrivateKeyFile(certificateManager.privateKey, privateKeyPEM);
    }
    return true;
}

/** The certificate type as a NodeId, or undefined when none is given (empty, null NodeId) or it is not a NodeId. */
function certificateTypeNodeIdOrUndefined(certificateTypeId: NodeId | string): NodeId | undefined {
    if (!certificateTypeId) {
        return undefined;
    }
    try {
        const typeNodeId = resolveNodeId(certificateTypeId);
        return sameNodeId(typeNodeId, NodeId.nullNodeId) ? undefined : typeNodeId;
    } catch {
        return undefined;
    }
}

function isGiven(value: Buffer | string | undefined | null): boolean {
    return value !== undefined && value !== null && value !== "" && !(value instanceof Buffer && value.length === 0);
}

/**
 * UpdateCertificate for the certificate of another slot of the store. The checks of the
 * first certificate that do not depend on the slot (type, chain, ApplicationUri) are done
 * by the caller. The certificate is checked against the new key of this slot that the
 * transaction made, else the key of the slot; the chain goes to the certificate file of the
 * slot, a given private key to its key file. Issuers go to the issuers folder of the store.
 */
async function updateSlotCertificate(
    serverImpl: PushCertificateManagerInternalContext,
    target: SlotCertificateTarget,
    certificateGroupId: NodeId | string,
    certificate: Certificate,
    issuerCertificates: ByteString[],
    privateKeyFormat?: string,
    privateKey?: Buffer | string
): Promise<UpdateCertificateResult> {
    const fail = async (statusCode: StatusCode): Promise<UpdateCertificateResult> => {
        await serverImpl.fileTransactionManager.abortTransaction();
        return { statusCode, applyChangesRequired: false };
    };
    const hasPrivateKeyFormat = isGiven(privateKeyFormat);
    const hasPrivateKey = isGiven(privateKey);
    if (hasPrivateKeyFormat !== hasPrivateKey) {
        warningLog("privateKeyFormat and privateKey must both be provided or both be omitted");
        return await fail(StatusCodes.BadInvalidArgument);
    }
    // the key of the certificate is the kind of key of the slot
    const certificateKey = keyKindOfCertificate(certificate);
    if (!certificateKey || !certificateTypeMatchesKey(target.entry.certificateTypeId, certificateKey)) {
        warningLog(`updateCertificate: the key of the certificate is not the kind of key of the slot ${target.id}`);
        return await fail(StatusCodes.BadCertificateInvalid);
    }

    if (!hasPrivateKey) {
        const pendingKeyManager = serverImpl.tmpCertificateManagers.get(target.id);
        // The certificate is checked against the public half of the key: the new key of this
        // slot that the transaction made, else the key of the slot (opaque or not).
        // (the slot of the key of the store of the new key: it gives the operations of a key on a curve too)
        const keySlot = pendingKeyManager ? pendingKeyManager.slots.find((slot) => slot.isDefault) : target.slot;
        const keyOperations = keySlot?.getKeyOperations();
        if (!keyOperations?.getPublicKey) {
            warningLog(`updateCertificate: the key of the slot ${target.id} cannot give its public key`);
            return await fail(StatusCodes.BadNotSupported);
        }
        let keySpki: Buffer;
        try {
            keySpki = Buffer.from(await keyOperations.getPublicKey());
        } catch (err) {
            warningLog(`updateCertificate: cannot read the key of the slot ${target.id}:`, (err as Error).message);
            return await fail(StatusCodes.BadNotSupported);
        }
        const certificateSpki = createPublicKey(extractPublicKeyFromCertificateSync(certificate)).export({
            type: "spki",
            format: "der"
        });
        if (!keySpki.equals(certificateSpki)) {
            warningLog(`certificate doesn't match the private key of the slot ${target.id}`);
            return await fail(StatusCodes.BadSecurityChecksFailed);
        }
    } else {
        if (!(await slotHasPlainKeyFile(target))) {
            warningLog(
                `updateCertificate: a private key for the slot ${target.id} needs a plain key file: the key is opaque, or protected by a passphrase`
            );
            return await fail(StatusCodes.BadNotSupported);
        }
        if (privateKeyFormat !== "PEM") {
            warningLog(`in NodeOPCUA we only support PEM for the moment privateKeyFormat =${privateKeyFormat}`);
            return await fail(StatusCodes.BadNotSupported);
        }
        let privateKeyObj: PrivateKey;
        try {
            const pem = privateKey instanceof Buffer ? privateKey.toString("utf-8") : (privateKey as string);
            privateKeyObj = coercePEMorDerToPrivateKey(pem);
        } catch {
            return await fail(StatusCodes.BadNotSupported);
        }
        if (!certificateMatchesPrivateKey(certificate, privateKeyObj)) {
            warningLog(`certificate doesn't match privateKey (slot ${target.id})`);
            return await fail(StatusCodes.BadSecurityChecksFailed);
        }
        await serverImpl.fileTransactionManager.stagePrivateKeyFile(target.privateKeyFile, coercePrivateKeyPem(privateKeyObj));
    }
    if (target.key.type === "ec") {
        reportEllipticCurveKeyIsExperimental();
    }

    await preInstallIssuerCertificates(serverImpl, target.certificateManager, issuerCertificates);
    const certificateChain: Certificate[] = [certificate, ...(issuerCertificates ?? [])];
    await serverImpl.fileTransactionManager.stageFile(
        target.certificateFile,
        toPem(combine_der(certificateChain), "CERTIFICATE"),
        "utf-8"
    );
    serverImpl.changedSlots.set(target.id, target.slot);
    serverImpl.fileTransactionManager.addCleanupTask(async () => {
        serverImpl.changedSlots.delete(target.id);
    });
    serverImpl.emit("certificateUpdated", certificateGroupId, certificate);
    return { statusCode: StatusCodes.Good, applyChangesRequired: true };
}

// Main Execute Function
export async function executeUpdateCertificate(
    serverImpl: PushCertificateManagerInternalContext,
    certificateGroupId: NodeId | string,
    certificateTypeId: NodeId | string,
    certificate: Buffer,
    issuerCertificates: ByteString[],
    privateKeyFormat?: string,
    privateKey?: Buffer | string
): Promise<UpdateCertificateResult> {
    if (serverImpl.operationInProgress) {
        return { statusCode: StatusCodes.BadTooManyOperations, applyChangesRequired: false };
    }

    serverImpl.operationInProgress = true;
    try {
        const context = resolveCertificateGroupContext(serverImpl, certificateGroupId);
        if (context.statusCode.isNotGood() || !context.certificateManager) {
            /* c8 ignore next */
            doDebug && debugLog(" cannot find group ", certificateGroupId);
            return { statusCode: StatusCodes.BadInvalidArgument, applyChangesRequired: false };
        }

        const { certificateManager } = context;
        // A group that was given no list of certificate types takes the types of the key of the certificate.
        const certificateKey = keyKindOfCertificate(certificate);
        const allowedTypes =
            context.allowedTypesFollowKey && certificateKey ? certificateTypesForKey(certificateKey) : context.allowedTypes;
        const keyIsOnCurve = certificateKey?.type === "ec";

        if (!validateCertificateType(certificate, certificateTypeId, allowedTypes ?? [], warningLog)) {
            try {
                const info = exploreCertificate(certificate);
                const groupName = findCertificateGroupName(certificateGroupId);
                const certInfoStr = `subject: ${info.tbsCertificate.subject.commonName}, issuer: ${info.tbsCertificate.issuer.commonName}, validFrom: ${info.tbsCertificate.validity.notBefore.toISOString()}, validTo: ${info.tbsCertificate.validity.notAfter.toISOString()}`;

                warningLog(
                    `Certificate type ${certificateTypeId} does not match expected certificateTypeId for group '${groupName}' (${certificateGroupId.toString()})\n allowed types: ${allowedTypes?.map((t) => t.toString()).join(", ")} \n provided certificate: ${certInfoStr}`
                );
            } catch (err) {
                // Fallback if certificate parsing fails
                warningLog(
                    `Certificate type ${certificateTypeId} does not match expected certificateTypeId for group '${certificateGroupId.toString()}'\n allowed types: ${allowedTypes?.map((t) => t.toString()).join(", ")} \n certificate could not be explored. ${(err as Error).message}`
                );
            }
            return { statusCode: StatusCodes.BadCertificateInvalid, applyChangesRequired: false };
        }

        // The certificate of the group that the type names: the first one, or the one of another slot.
        // Without a private key, a certificate of a type the group has no certificate for cannot match
        // any key of the group: push never adds a slot.
        const target = await resolveCertificateTarget(context, certificateTypeNodeIdOrUndefined(certificateTypeId));
        if (!target && !isGiven(privateKey)) {
            warningLog(`updateCertificate: the group has no certificate of type ${certificateTypeId?.toString()}`);
            return { statusCode: StatusCodes.BadNotSupported, applyChangesRequired: false };
        }

        const isApplicationGroup = certificateManager === serverImpl.applicationGroup;
        const validationResult = await validateCertificateAndChain(
            certificateManager as OPCUACertificateManager,
            isApplicationGroup,
            certificate,
            issuerCertificates
        );

        if (validationResult.statusCode !== StatusCodes.Good) {
            await serverImpl.fileTransactionManager.abortTransaction();
            return { statusCode: validationResult.statusCode, applyChangesRequired: false };
        }

        // OPC 10000-12 §7.10.5 validates an application certificate with the OPC 10000-4
        // process, whose URI step (Table 100) may not be suppressed: the certificate's
        // URI shall match the application's own ApplicationUri.
        if (
            isApplicationGroup &&
            serverImpl.applicationUri &&
            !certificateHasApplicationUri(certificate, serverImpl.applicationUri)
        ) {
            warningLog(
                `updateCertificate: the certificate's URI does not match the server's applicationUri ${serverImpl.applicationUri}`
            );
            await serverImpl.fileTransactionManager.abortTransaction();
            return { statusCode: StatusCodes.BadCertificateUriInvalid, applyChangesRequired: false };
        }

        doDebug && debugLog(" updateCertificate ", makeSHA1Thumbprint(certificate).toString("hex"));

        if (target?.kind === "slot") {
            return await updateSlotCertificate(
                serverImpl,
                target,
                certificateGroupId,
                certificate,
                issuerCertificates,
                privateKeyFormat,
                privateKey
            );
        }

        const hasPrivateKeyFormat = privateKeyFormat !== undefined && privateKeyFormat !== null && privateKeyFormat !== "";
        const hasPrivateKey =
            privateKey !== undefined &&
            privateKey !== null &&
            privateKey !== "" &&
            !(privateKey instanceof Buffer && privateKey.length === 0);

        if (hasPrivateKeyFormat !== hasPrivateKey) {
            warningLog("privateKeyFormat and privateKey must both be provided or both be omitted");
            await serverImpl.fileTransactionManager.abortTransaction();
            return { statusCode: StatusCodes.BadInvalidArgument, applyChangesRequired: false };
        }

        if (!hasPrivateKeyFormat && !hasPrivateKey) {
            if (!serverImpl.tmpCertificateManager && certificateManager.isPrivateKeyOpaque()) {
                // Opaque (HSM/KMS-held) key: there is no material to compare, so the
                // certificate is checked against the provider's public half (SPKI)
                // instead. A provider without getPublicKey could not have produced
                // the CSR in the first place (the opaque CSR path needs the public
                // key), so an unverifiable certificate is refused rather than
                // installed blind - a mismatched pair would break every handshake.
                const keyOperations = certificateManager.getKeyOperations();
                if (!keyOperations.getPublicKey) {
                    warningLog(
                        "updateCertificate: the key-operations provider does not implement getPublicKey():" +
                            " cannot verify that the certificate matches the (opaque) private key"
                    );
                    await serverImpl.fileTransactionManager.abortTransaction();
                    return { statusCode: StatusCodes.BadNotSupported, applyChangesRequired: false };
                }
                const providerSpki = Buffer.from(await keyOperations.getPublicKey());
                const certificateSpki = createPublicKey(extractPublicKeyFromCertificateSync(certificate)).export({
                    type: "spki",
                    format: "der"
                });
                if (!providerSpki.equals(certificateSpki)) {
                    warningLog("certificate doesn't match the (opaque) private key");
                    await serverImpl.fileTransactionManager.abortTransaction();
                    return { statusCode: StatusCodes.BadSecurityChecksFailed, applyChangesRequired: false };
                }

                await preInstallIssuerCertificates(serverImpl, certificateManager, issuerCertificates);
                await preInstallCertificate(serverImpl, certificateManager, certificate, issuerCertificates);
                serverImpl.emit("certificateUpdated", certificateGroupId, certificate);
                return { statusCode: StatusCodes.Good, applyChangesRequired: true };
            }
            // Resolve via getPrivateKey(), for two independent reasons:
            // - CertificateManager.getPrivateKey() caches the decoded key for the lifetime of the
            //   instance (see node-opcua-pki). createCertificateRequest()/createSelfSignedCertificate()
            //   both go through that cache, so the CSR that produced `certificate` was necessarily
            //   signed with the *cached* key. Comparing against a fresh disk read (readPrivateKey
            //   on the file path) would compare against whatever is currently on disk instead — which
            //   can differ right after a previous updateCertificate() call replaced the private key
            //   file directly (bypassing the cache), causing a spurious BadSecurityChecksFailed.
            // - the on-disk file may be an encrypted PKCS#8 key (privateKeyPassphrase); a raw
            //   readPrivateKey without the manager's passphrase would fail on it.
            const privateKeyObj = await (serverImpl.tmpCertificateManager ?? certificateManager).getPrivateKey();

            if (!certificateMatchesPrivateKey(certificate, privateKeyObj)) {
                warningLog("certificate doesn't match privateKey");
                await serverImpl.fileTransactionManager.abortTransaction();
                return { statusCode: StatusCodes.BadSecurityChecksFailed, applyChangesRequired: false };
            }
            if (keyIsOnCurve) {
                reportEllipticCurveKeyIsExperimental();
            }

            await preInstallIssuerCertificates(serverImpl, certificateManager, issuerCertificates);
            await preInstallCertificate(serverImpl, certificateManager, certificate, issuerCertificates);
            serverImpl.emit("certificateUpdated", certificateGroupId, certificate);
            return { statusCode: StatusCodes.Good, applyChangesRequired: true };
        } else {
            if (certificateManager.isPrivateKeyOpaque()) {
                // The server's key is inside an HSM/KMS: private-key material
                // cannot be installed, only certificates over the existing key.
                warningLog("updateCertificate: cannot install a private key when the server's key is opaque (HSM/KMS-held)");
                await serverImpl.fileTransactionManager.abortTransaction();
                return { statusCode: StatusCodes.BadNotSupported, applyChangesRequired: false };
            }
            if (privateKeyFormat !== "PEM" && privateKeyFormat !== "PFX") {
                warningLog(` the private key format is invalid privateKeyFormat =${privateKeyFormat}`);
                await serverImpl.fileTransactionManager.abortTransaction();
                return { statusCode: StatusCodes.BadNotSupported, applyChangesRequired: false };
            }
            if (privateKeyFormat !== "PEM") {
                warningLog(`in NodeOPCUA we only support PEM for the moment privateKeyFormat =${privateKeyFormat}`);
                await serverImpl.fileTransactionManager.abortTransaction();
                return { statusCode: StatusCodes.BadNotSupported, applyChangesRequired: false };
            }

            let privateKeyObj: PrivateKey | undefined;
            let tempPrivateKey = privateKey;

            if (tempPrivateKey instanceof Buffer || typeof tempPrivateKey === "string") {
                if (tempPrivateKey instanceof Buffer) {
                    assert(privateKeyFormat === "PEM");
                    tempPrivateKey = tempPrivateKey.toString("utf-8");
                }
                privateKeyObj = coercePEMorDerToPrivateKey(tempPrivateKey);
            }

            if (!privateKeyObj) {
                await serverImpl.fileTransactionManager.abortTransaction();
                return { statusCode: StatusCodes.BadNotSupported, applyChangesRequired: false };
            }

            if (!certificateMatchesPrivateKey(certificate, privateKeyObj)) {
                warningLog("certificate doesn't match privateKey");
                await serverImpl.fileTransactionManager.abortTransaction();
                return { statusCode: StatusCodes.BadSecurityChecksFailed, applyChangesRequired: false };
            }
            // A private key on an elliptic curve is an Experimental feature, off by default:
            // it enters a store only when the store was created to generate such a key.
            // the certificate matches the private key: its key says what the private key is
            if (keyIsOnCurve) {
                if (certificateManager.keyAlgorithm.type !== "ec") {
                    warningLog("updateCertificate: the private key is on an elliptic curve and the store generates an RSA key");
                    await serverImpl.fileTransactionManager.abortTransaction();
                    return { statusCode: StatusCodes.BadNotSupported, applyChangesRequired: false };
                }
                reportEllipticCurveKeyIsExperimental();
            }

            let installed: boolean;
            try {
                installed = await preInstallPrivateKey(serverImpl, certificateManager, privateKeyFormat, tempPrivateKey);
            } catch (err) {
                errorLog("updateCertificate: cannot stage the private key:", (err as Error).message);
                await serverImpl.fileTransactionManager.abortTransaction();
                return { statusCode: StatusCodes.BadInternalError, applyChangesRequired: false };
            }
            if (!installed) {
                warningLog("updateCertificate: the private key file is encrypted and the store does not give its passphrase");
                await serverImpl.fileTransactionManager.abortTransaction();
                return { statusCode: StatusCodes.BadNotSupported, applyChangesRequired: false };
            }
            await preInstallIssuerCertificates(serverImpl, certificateManager, issuerCertificates);
            await preInstallCertificate(serverImpl, certificateManager, certificate, issuerCertificates);

            serverImpl.emit("certificateUpdated", certificateGroupId, certificate);
            return { statusCode: StatusCodes.Good, applyChangesRequired: true };
        }
    } finally {
        serverImpl.operationInProgress = false;
    }
}

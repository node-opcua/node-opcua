import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { CertificateManager, reportEllipticCurveKeyIsExperimental } from "node-opcua-certificate-manager";
import { convertPEMtoDER, type DirectoryName, exploreCertificate, readCertificateChain } from "node-opcua-crypto";
import { checkDebugFlag, make_debugLog, make_errorLog, make_warningLog } from "node-opcua-debug";
import { NodeId, resolveNodeId, sameNodeId } from "node-opcua-nodeid";
import type { CertificateManagerOptions, SubjectOptions } from "node-opcua-pki";
import { StatusCodes } from "node-opcua-status-code";
import type { CreateSigningRequestResult } from "../../push_certificate_manager.js";
import {
    newKeyOptionsOfSlot,
    passphraseForNewPrivateKey,
    resolveCertificateTarget,
    type SlotCertificateTarget,
    slotHasPlainKeyFile
} from "./certificate_target.js";
import type { PushCertificateManagerInternalContext } from "./internal_context.js";
import { certificateTypeMatchesKey, certificateTypesForKey, type KeyKind } from "./key_certificate_types.js";
import { subjectToString } from "./subject_to_string.js";
import { resolveCertificateGroupContext } from "./util.js";

const warningLog = make_warningLog("ServerConfiguration");
const errorLog = make_errorLog("ServerConfiguration");
const debugLog = make_debugLog("ServerConfiguration");
const doDebug = checkDebugFlag("ServerConfiguration");

export async function executeCreateSigningRequest(
    serverImpl: PushCertificateManagerInternalContext,
    certificateGroupId: NodeId | string,
    certificateTypeId: NodeId | string,
    subjectName: string | SubjectOptions | null,
    regeneratePrivateKey?: boolean,
    nonce?: Buffer
): Promise<CreateSigningRequestResult> {
    // Resolve context using our util
    const context = resolveCertificateGroupContext(serverImpl, certificateGroupId);
    if (context.statusCode.isNotGood() || !context.certificateManager) {
        doDebug && debugLog(" cannot find group ", certificateGroupId);
        return { statusCode: StatusCodes.BadInvalidArgument };
    }

    const { certificateManager } = context;

    // The certificate type, if one is given. An empty string and the null NodeId give none.
    let typeNodeId: NodeId | undefined;
    if (certificateTypeId) {
        try {
            typeNodeId = resolveNodeId(certificateTypeId);
        } catch {
            warningLog("Invalid certificateTypeId string:", certificateTypeId);
            return { statusCode: StatusCodes.BadInvalidArgument };
        }
        if (sameNodeId(typeNodeId, NodeId.nullNodeId)) {
            typeNodeId = undefined;
        }
    }

    // The certificate of another slot of the store, when the type is the one of that slot.
    // A type of no certificate of the group goes on below, where it is refused as before.
    const target = await resolveCertificateTarget(context, typeNodeId);
    if (target?.kind === "slot") {
        return await createSigningRequestForSlot(serverImpl, target, subjectName, regeneratePrivateKey, nonce);
    }

    // The key that signs the request: the new one, or the one in use. The key in use
    // is described by its provider when it is opaque.
    let signingKey: KeyKind | undefined;
    if (regeneratePrivateKey) {
        signingKey = certificateManager.keyAlgorithm;
    } else {
        try {
            signingKey = await certificateManager.getPrivateKeyDescription();
        } catch {
            // a key that cannot be described: the group keeps its list, and the request
            // fails below, as before, if the key cannot be used
        }
    }
    if (signingKey?.type === "ec") {
        reportEllipticCurveKeyIsExperimental();
    }

    if (typeNodeId) {
        // A group that was given no list of certificate types takes the types of its key.
        const allowedTypes =
            context.allowedTypesFollowKey && signingKey ? certificateTypesForKey(signingKey) : context.allowedTypes;
        const givenType = typeNodeId;
        if (!allowedTypes?.some((t) => sameNodeId(t, givenType))) {
            warningLog("certificateTypeId is not in the allowed types for this certificate group:", certificateTypeId);
            return { statusCode: StatusCodes.BadNotSupported };
        }
        if (signingKey && !certificateTypeMatchesKey(givenType, signingKey)) {
            warningLog("certificateTypeId is for another kind of key than the private key:", certificateTypeId);
            return { statusCode: StatusCodes.BadNotSupported };
        }
    }

    // Resolve Subject Name
    if (!subjectName) {
        const currentCertificateFilename = path.join(certificateManager.rootDir, "own/certs/certificate.pem");
        try {
            const certificate = readCertificateChain(currentCertificateFilename);
            const e = exploreCertificate(certificate[0]);
            subjectName = subjectToString(e.tbsCertificate.subject as SubjectOptions & DirectoryName);
            warningLog("reusing existing certificate subjectName = ", subjectName);
        } catch (err) {
            errorLog(
                "Cannot find existing certificate to extract subjectName",
                currentCertificateFilename,
                ":",
                (err as Error).message
            );
            return { statusCode: StatusCodes.BadInvalidState };
        }
    }

    if (typeof subjectName !== "string") {
        return { statusCode: StatusCodes.BadInternalError };
    }

    // Regenerate Private Key Logic
    if (regeneratePrivateKey) {
        if (certificateManager.isPrivateKeyOpaque()) {
            // The key lives in an HSM/KMS behind IKeyOperations: the server can
            // neither generate nor install private-key material. Certificate
            // renewal over the EXISTING key (regeneratePrivateKey=false) stays
            // supported; key rotation belongs to the key store itself.
            warningLog(
                "createSigningRequest: regeneratePrivateKey is not supported when the private key is opaque (HSM/KMS-held);" +
                    " renew the certificate over the existing key instead"
            );
            return { statusCode: StatusCodes.BadNotSupported };
        }
        if (!nonce || nonce.length < 32) {
            warningLog("nonce should be provided when regeneratePrivateKey is set, and length shall be at least 32 bytes");
            return { statusCode: StatusCodes.BadInvalidArgument };
        }

        // Resolved once, before anything is staged: the new key has the form of the key it replaces.
        let privateKeyPassphrase: string | undefined;
        try {
            const { supported, passphrase } = await passphraseForNewPrivateKey(certificateManager);
            if (!supported) {
                warningLog("createSigningRequest: the private key file is encrypted and the store does not give its passphrase");
                return { statusCode: StatusCodes.BadNotSupported };
            }
            privateKeyPassphrase = passphrase;
        } catch (err) {
            errorLog("createSigningRequest: cannot get the passphrase of the private key:", (err as Error).message);
            return { statusCode: StatusCodes.BadInternalError };
        }

        const volatileTmp = await serverImpl.fileTransactionManager.getTmpDir();
        const tmpPKI = path.join(volatileTmp, `pki${crypto.randomUUID()}`);

        // The new key is the one the store generates. An RSA length goes through keySize,
        // which takes a length that an older store was created with as it is. A curve goes
        // through keyAlgorithm: keySize throws on a store that generates a key on a curve.
        const storeKeyAlgorithm = certificateManager.keyAlgorithm;
        const keyOption: Pick<CertificateManagerOptions, "keyAlgorithm" | "keySize"> =
            storeKeyAlgorithm.type === "rsa"
                ? { keySize: storeKeyAlgorithm.modulusLength as CertificateManagerOptions["keySize"] }
                : { keyAlgorithm: storeKeyAlgorithm };
        const tempCertificateManager = new CertificateManager({
            ...keyOption,
            privateKeyPassphrase,
            location: tmpPKI
        });

        doDebug && debugLog("generating a new private key ...");
        await tempCertificateManager.initialize();

        serverImpl.tmpCertificateManager = tempCertificateManager;

        const generatedPrivateKeyPEM = await fs.promises.readFile(tempCertificateManager.privateKey, "utf8");
        await serverImpl.fileTransactionManager.stagePrivateKeyFile(certificateManager.privateKey, generatedPrivateKeyPEM);

        serverImpl.fileTransactionManager.addCleanupTask(async () => {
            await tempCertificateManager.dispose();
            serverImpl.tmpCertificateManager = undefined;
        });
    }

    try {
        const options = {
            applicationUri: serverImpl.applicationUri,
            subject: subjectName,
            // Without these, the CSR only ever carries the ApplicationUri in
            // its SAN. Some GDS/CA implementations then refuse a connection
            // reaching the server by hostname with BadCertificateHostNameInvalid,
            // since the issued certificate lists no DNS/IP to match against.
            dns: serverImpl.dns,
            ip: serverImpl.ip
        };

        const activeCertificateManager = serverImpl.tmpCertificateManager || certificateManager;

        await activeCertificateManager.initialize();
        const csrFile = await activeCertificateManager.createCertificateRequest(options);
        const csrPEM = await fs.promises.readFile(csrFile, "utf8");
        const certificateSigningRequest = convertPEMtoDER(csrPEM);

        return {
            certificateSigningRequest,
            statusCode: StatusCodes.Good
        };
    } catch (err) {
        errorLog(
            "CreateSigningRequest failed during CSR generation:",
            (err as Error).message,
            "subject=",
            subjectName,
            "applicationUri=",
            serverImpl.applicationUri
        );
        return { statusCode: StatusCodes.BadInternalError };
    }
}

/** The subject of the certificate in a file, or undefined when the file cannot be read. */
function subjectOfCertificateFile(filename: string): string | undefined {
    try {
        const certificate = readCertificateChain(filename);
        const e = exploreCertificate(certificate[0]);
        return subjectToString(e.tbsCertificate.subject as SubjectOptions & DirectoryName);
    } catch {
        return undefined;
    }
}

/**
 * CreateSigningRequest for the certificate of another slot of the store. The request is
 * signed with the key of the slot, or with a new key of the same kind
 * (regeneratePrivateKey), which goes to the key file of the slot at ApplyChanges.
 * A new key needs a plain key file (no opaque key, no passphrase).
 */
async function createSigningRequestForSlot(
    serverImpl: PushCertificateManagerInternalContext,
    target: SlotCertificateTarget,
    subjectName: string | SubjectOptions | null,
    regeneratePrivateKey?: boolean,
    nonce?: Buffer
): Promise<CreateSigningRequestResult> {
    if (target.key.type === "ec") {
        reportEllipticCurveKeyIsExperimental();
    }
    if (!subjectName) {
        // the subject of the certificate of the slot, else the one of the first certificate
        const existingSubject =
            subjectOfCertificateFile(target.certificateFile) ??
            subjectOfCertificateFile(path.join(target.certificateManager.rootDir, "own/certs/certificate.pem"));
        if (!existingSubject) {
            errorLog("Cannot find an existing certificate to extract the subjectName of slot", target.id);
            return { statusCode: StatusCodes.BadInvalidState };
        }
        subjectName = existingSubject;
    }
    if (typeof subjectName !== "string") {
        return { statusCode: StatusCodes.BadInternalError };
    }

    if (regeneratePrivateKey) {
        if (!(await slotHasPlainKeyFile(target))) {
            warningLog(
                `createSigningRequest: a new key for the slot ${target.id} needs a plain key file: the key is opaque, or protected by a passphrase`
            );
            return { statusCode: StatusCodes.BadNotSupported };
        }
        if (!nonce || nonce.length < 32) {
            warningLog("nonce should be provided when regeneratePrivateKey is set, and length shall be at least 32 bytes");
            return { statusCode: StatusCodes.BadInvalidArgument };
        }
        const volatileTmp = await serverImpl.fileTransactionManager.getTmpDir();
        const tempCertificateManager = new CertificateManager({
            ...(await newKeyOptionsOfSlot(target)),
            location: path.join(volatileTmp, `pki${crypto.randomUUID()}`)
        });
        doDebug && debugLog("generating a new private key for slot", target.id);
        await tempCertificateManager.initialize();
        serverImpl.tmpCertificateManagers.set(target.id, tempCertificateManager);

        const generatedPrivateKeyPEM = await fs.promises.readFile(tempCertificateManager.privateKey, "utf8");
        await serverImpl.fileTransactionManager.stagePrivateKeyFile(target.privateKeyFile, generatedPrivateKeyPEM);
        serverImpl.changedSlots.set(target.id, target.slot);

        serverImpl.fileTransactionManager.addCleanupTask(async () => {
            await tempCertificateManager.dispose();
            if (serverImpl.tmpCertificateManagers.get(target.id) === tempCertificateManager) {
                serverImpl.tmpCertificateManagers.delete(target.id);
            }
            serverImpl.changedSlots.delete(target.id);
        });
    }

    const options = {
        applicationUri: serverImpl.applicationUri,
        subject: subjectName,
        dns: serverImpl.dns,
        ip: serverImpl.ip
    };
    // the new key of this slot when the transaction made one, else the key of the slot
    const pendingKeyManager = serverImpl.tmpCertificateManagers.get(target.id);
    try {
        let csrFile: string;
        if (pendingKeyManager) {
            await pendingKeyManager.initialize();
            csrFile = await pendingKeyManager.createCertificateRequest(options);
        } else {
            csrFile = await target.slot.createCertificateRequest(options);
        }
        const csrPEM = await fs.promises.readFile(csrFile, "utf8");
        return { certificateSigningRequest: convertPEMtoDER(csrPEM), statusCode: StatusCodes.Good };
    } catch (err) {
        errorLog("CreateSigningRequest failed during CSR generation for slot", target.id, ":", (err as Error).message);
        // a key that the slot cannot use to sign a request here (an opaque key, a passphrase)
        return { statusCode: pendingKeyManager ? StatusCodes.BadInternalError : StatusCodes.BadNotSupported };
    }
}

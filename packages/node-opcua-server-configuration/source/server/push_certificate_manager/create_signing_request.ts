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
            location: tmpPKI
        });

        doDebug && debugLog("generating a new private key ...");
        await tempCertificateManager.initialize();

        serverImpl.tmpCertificateManager = tempCertificateManager;

        const generatedPrivateKeyPEM = await fs.promises.readFile(tempCertificateManager.privateKey, "utf8");
        await serverImpl.fileTransactionManager.stageFile(certificateManager.privateKey, generatedPrivateKeyPEM, "utf8");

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

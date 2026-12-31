import { createPublicKey } from "node:crypto";
import fs from "node:fs";
import type { CertificateManager, OPCUACertificateManager } from "node-opcua-certificate-manager";
import { type NodeId, sameNodeId } from "node-opcua-nodeid";
import type { CertificateManagerOptions, CertificateSlot } from "node-opcua-pki";
import { defaultTargetId } from "./internal_context.js";
import {
    type CertificateTypeEntry,
    certificateTypeEntryOf,
    certificateTypeMatchesKey,
    type KeyKind
} from "./key_certificate_types.js";
import type { ResolvedGroupContext } from "./util.js";

/** The first certificate of a group: `own/certs/certificate.pem` and the key of the store. */
export interface FirstCertificateTarget {
    kind: "first";
    id: typeof defaultTargetId;
}

/** The certificate of another slot of the certificate store of a group: one slot for each certificate type. */
export interface SlotCertificateTarget {
    kind: "slot";
    /** the name of the slot */
    id: string;
    entry: CertificateTypeEntry;
    certificateManager: CertificateManager;
    slot: CertificateSlot;
    /** the file of the certificate chain of the slot */
    certificateFile: string;
    /** the file of the private key of the slot */
    privateKeyFile: string;
    /** the kind of the key of the slot */
    key: KeyKind;
}

/** The certificate that CreateSigningRequest and UpdateCertificate act on. */
export type CertificateTarget = FirstCertificateTarget | SlotCertificateTarget;

const firstCertificateTarget: FirstCertificateTarget = { kind: "first", id: defaultTargetId };

/**
 * The certificate of a group for a certificate type:
 * - the first certificate, when no type is given, when the type is the one of the key
 *   of the first certificate, or when that key cannot be described now (as before);
 * - else the slot of the store that holds that type (never the slot of the first key);
 * - else undefined: the group has no certificate of that type. A group that was given
 *   a list of certificate types has no certificate of a type that is not in its list.
 */
export async function resolveCertificateTarget(
    context: ResolvedGroupContext,
    typeNodeId: NodeId | undefined
): Promise<CertificateTarget | undefined> {
    const certificateManager = context.certificateManager;
    if (!typeNodeId || !certificateManager) {
        return firstCertificateTarget;
    }
    let firstKey: KeyKind;
    try {
        firstKey = await certificateManager.getPrivateKeyDescription();
    } catch {
        return firstCertificateTarget;
    }
    if (certificateTypeMatchesKey(typeNodeId, firstKey)) {
        return firstCertificateTarget;
    }
    const entry = certificateTypeEntryOf(typeNodeId);
    if (!entry) {
        return undefined;
    }
    const slot = certificateManager.getSlot(entry.slotName);
    if (!slot || slot.isDefault) {
        return undefined;
    }
    if (!context.allowedTypesFollowKey && !context.allowedTypes?.some((t) => sameNodeId(t, typeNodeId))) {
        return undefined;
    }
    return {
        kind: "slot",
        id: entry.slotName,
        entry,
        certificateManager,
        slot: slot as CertificateSlot,
        certificateFile: slot.certificateFile,
        privateKeyFile: slot.privateKey,
        key: entry.key
    };
}

function spkiOf(key: string): Buffer {
    return createPublicKey(key).export({ type: "spki", format: "der" });
}

/**
 * True when the key of the slot is a plain key file that push can replace: the key is
 * not opaque, the store has no private key passphrase, and the key file is not
 * encrypted and holds the key that the slot uses.
 */
export async function slotHasPlainKeyFile(target: SlotCertificateTarget): Promise<boolean> {
    if (target.slot.isPrivateKeyOpaque()) {
        return false;
    }
    const passphrase = await (target.certificateManager as OPCUACertificateManager).getPrivateKeyPassphrase?.();
    if (passphrase !== undefined) {
        return false;
    }
    try {
        const pem = await fs.promises.readFile(target.privateKeyFile, "utf8");
        if (pem.includes("ENCRYPTED")) {
            return false;
        }
        const keyOperations = target.slot.getKeyOperations();
        if (!keyOperations.getPublicKey) {
            return false;
        }
        return spkiOf(pem).equals(Buffer.from(await keyOperations.getPublicKey()));
    } catch {
        return false;
    }
}

/**
 * The passphrase that a new first private key of the store is written with (undefined: none).
 *
 * `supported` is false when the key file is encrypted and the store cannot tell its passphrase
 * (a plain CertificateManager has no accessor for it): a new key could not be written in the
 * same form. An empty string is a passphrase.
 */
export async function passphraseForNewPrivateKey(
    certificateManager: CertificateManager
): Promise<{ supported: boolean; passphrase?: string }> {
    // the accessor is absent on a plain CertificateManager
    const store = certificateManager as CertificateManager & Pick<Partial<OPCUACertificateManager>, "getPrivateKeyPassphrase">;
    const passphrase = await store.getPrivateKeyPassphrase?.();
    if (passphrase !== undefined) {
        return { supported: true, passphrase };
    }
    try {
        const pem = await fs.promises.readFile(certificateManager.privateKey, "utf8");
        return { supported: !pem.includes("ENCRYPTED") };
    } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") {
            // no key file to look at: only the accessor can tell that there is no passphrase
            return { supported: store.getPrivateKeyPassphrase !== undefined };
        }
        throw err;
    }
}

/** The options of a certificate store that generates a new key of the kind of the key of the slot. */
export async function newKeyOptionsOfSlot(
    target: SlotCertificateTarget
): Promise<Pick<CertificateManagerOptions, "keyAlgorithm" | "keySize">> {
    if (target.key.type === "ec") {
        return { keyAlgorithm: { type: "ec", namedCurve: target.key.namedCurve } as CertificateManagerOptions["keyAlgorithm"] };
    }
    // a new RSA key has the length of the key in use
    let modulusLength = 2048;
    try {
        const description = await target.slot.getPrivateKeyDescription();
        if (description.type === "rsa") {
            modulusLength = description.modulusLength;
        }
    } catch {
        // the default length
    }
    return { keySize: modulusLength as CertificateManagerOptions["keySize"] };
}

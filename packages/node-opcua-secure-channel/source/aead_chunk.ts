/**
 * @module node-opcua-secure-channel
 *
 * The chunks of a SecureChannel with a policy of authenticated encryption (AES-128-GCM), for the
 * writer and for the reader. A chunk is sealed in one step: the tag takes the place of the signature,
 * there is no padding, and the initialization vector is made for each chunk
 * (OPC 10000-6, 6.7.2 and 6.8.1).
 *
 * This module is for the two ends of the chunks. It is not part of the API of the package.
 */
import { createCipheriv, createDecipheriv } from "node:crypto";
import type { DerivedKeys } from "node-opcua-crypto";

/** The symmetric algorithm of the keys of a policy of authenticated encryption. */
export const aes128Gcm = "aes-128-gcm" as const;

/** The length of the tag, which is the "signature" of a chunk. */
export const aeadTagLength = 16;

/** The message header (12 bytes) and the security header of a symmetric message (the TokenId, 4 bytes). */
const additionalDataLength = 16;

/**
 * Seals a chunk in place. The chunk is complete: its headers (the MessageSize includes the tag), its
 * sequence header and its body, with 16 bytes left at the end for the tag.
 *
 * - `signAndEncrypt`: the first 16 bytes are the additional data, and the bytes from the sequence header
 *   to the tag are encrypted;
 * - otherwise nothing is encrypted and the additional data is the whole chunk before the tag.
 *
 * `previousSequenceNumber` is the number of the last chunk sent in the same direction on the channel.
 */
export type SealChunkFunc = (chunk: Buffer, previousSequenceNumber: number) => void;

/** true when the keys of a token are the keys of an authenticated encryption. */
export function isAuthenticatedEncryptionKeys(derivedKeys: DerivedKeys): boolean {
    return derivedKeys.algorithm === aes128Gcm;
}

/**
 * The initialization vector of one chunk: the one of the keys with its bytes 0 to 3 changed by the
 * TokenId and its bytes 4 to 7 by the sequence number of the previous chunk of the same direction, each
 * a little-endian UInt32 and an exclusive or. The bytes 8 to 11 stay as they are.
 */
export function computeChunkInitializationVector(
    initializationVector: Buffer,
    tokenId: number,
    previousSequenceNumber: number
): Buffer {
    if (initializationVector.length !== 12) {
        throw new Error(`an initialization vector of 12 bytes is expected, and not ${initializationVector.length}`);
    }
    const iv = Buffer.from(initializationVector);
    iv.writeUInt32LE((iv.readUInt32LE(0) ^ tokenId) >>> 0, 0);
    iv.writeUInt32LE((iv.readUInt32LE(4) ^ previousSequenceNumber) >>> 0, 4);
    return iv;
}

/** the number that a chunk of sequence number `sequenceNumber` has to name as its previous one */
export function previousSequenceNumberOf(sequenceNumber: number): number {
    return (sequenceNumber - 1) >>> 0;
}

function checkKeys(derivedKeys: DerivedKeys): void {
    if (derivedKeys.encryptingKey.length !== 16 || derivedKeys.initializationVector.length !== 12) {
        throw new Error(
            "the keys of an authenticated encryption need an encrypting key of 16 bytes and an initialization vector of 12 bytes"
        );
    }
}

/** Makes a {@link SealChunkFunc} for the keys of the sender, in one of the two security modes. */
export function makeSealChunkFunc(derivedKeys: DerivedKeys, signAndEncrypt: boolean): SealChunkFunc {
    checkKeys(derivedKeys);
    const key = derivedKeys.encryptingKey;
    const baseIv = derivedKeys.initializationVector;
    return (chunk, previousSequenceNumber) => {
        const tagStart = chunk.length - aeadTagLength;
        if (tagStart < additionalDataLength + 8) {
            throw new Error("a chunk of authenticated encryption has no room for its headers and its tag");
        }
        const tokenId = chunk.readUInt32LE(12);
        const iv = computeChunkInitializationVector(baseIv, tokenId, previousSequenceNumber);
        const cipher = createCipheriv(aes128Gcm, key, iv, { authTagLength: aeadTagLength });
        if (signAndEncrypt) {
            cipher.setAAD(chunk.subarray(0, additionalDataLength));
            const encrypted = Buffer.concat([cipher.update(chunk.subarray(additionalDataLength, tagStart)), cipher.final()]);
            encrypted.copy(chunk, additionalDataLength);
        } else {
            cipher.setAAD(chunk.subarray(0, tagStart));
            cipher.final();
        }
        cipher.getAuthTag().copy(chunk, tagStart);
    };
}

/**
 * Opens a chunk of the sender: checks the tag and, with `signAndEncrypt`, decrypts the chunk in place.
 * `chunk` is the whole chunk as it was received, with the keys of the TokenId in its header.
 * `previousSequenceNumber` is the number of the last chunk received in this direction.
 *
 * @returns false when the tag is not the one of this chunk, with these keys and this previous number.
 */
export function openChunk(
    chunk: Buffer,
    derivedKeys: DerivedKeys,
    signAndEncrypt: boolean,
    previousSequenceNumber: number
): boolean {
    checkKeys(derivedKeys);
    const tagStart = chunk.length - aeadTagLength;
    if (tagStart < additionalDataLength + 8) {
        return false;
    }
    try {
        const tokenId = chunk.readUInt32LE(12);
        const iv = computeChunkInitializationVector(derivedKeys.initializationVector, tokenId, previousSequenceNumber);
        const decipher = createDecipheriv(aes128Gcm, derivedKeys.encryptingKey, iv, { authTagLength: aeadTagLength });
        decipher.setAuthTag(chunk.subarray(tagStart));
        if (signAndEncrypt) {
            decipher.setAAD(chunk.subarray(0, additionalDataLength));
            const plain = decipher.update(chunk.subarray(additionalDataLength, tagStart));
            decipher.final();
            plain.copy(chunk, additionalDataLength);
        } else {
            decipher.setAAD(chunk.subarray(0, tagStart));
            decipher.final();
        }
        return true;
    } catch {
        return false;
    }
}

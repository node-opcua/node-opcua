/**
 * @module node-opcua-secure-channel
 *
 * The chunks of a SecureChannel with a policy of authenticated encryption (AES-128-GCM, AES-256-GCM or
 * ChaCha20-Poly1305), for the writer and for the reader. A chunk is sealed in one step: the tag takes the place of the signature,
 * there is no padding, and the initialization vector is made for each chunk
 * (OPC 10000-6, 6.7.2 and 6.8.1).
 *
 * This module is for the two ends of the chunks. It is not part of the API of the package.
 */
import { createCipheriv, createDecipheriv } from "node:crypto";
import type { DerivedKeys } from "node-opcua-crypto";

/** The symmetric algorithm of the keys of ECC_nistP256_AesGcm. */
export const aes128Gcm = "aes-128-gcm" as const;

/** The symmetric algorithm of a policy of authenticated encryption with a key of 32 bytes. */
export const aes256Gcm = "aes-256-gcm" as const;

/** The symmetric algorithm of the keys of ECC_nistP256_ChaChaPoly (RFC 8439). */
export const chacha20Poly1305 = "chacha20-poly1305" as const;

/** The symmetric algorithms of the policies of authenticated encryption. */
export type AeadAlgorithm = typeof aes128Gcm | typeof aes256Gcm | typeof chacha20Poly1305;

/** The length in bytes of the key of each algorithm of authenticated encryption. */
const aeadKeyLengths: Readonly<Record<AeadAlgorithm, number>> = {
    [aes128Gcm]: 16,
    [aes256Gcm]: 32,
    [chacha20Poly1305]: 32
};

/** true when `algorithm` is the name of an algorithm of authenticated encryption. */
export function isAeadAlgorithm(algorithm: string | null | undefined): algorithm is AeadAlgorithm {
    return algorithm === aes128Gcm || algorithm === aes256Gcm || algorithm === chacha20Poly1305;
}

/** The length of the tag, which is the "signature" of a chunk. */
export const aeadTagLength = 16;

// one call for each algorithm: the typings of node:crypto take the name of the algorithm as a literal
function createAeadCipher(algorithm: AeadAlgorithm, key: Buffer, iv: Buffer) {
    switch (algorithm) {
        case chacha20Poly1305:
            return createCipheriv(chacha20Poly1305, key, iv, { authTagLength: aeadTagLength });
        case aes256Gcm:
            return createCipheriv(aes256Gcm, key, iv, { authTagLength: aeadTagLength });
        default:
            return createCipheriv(aes128Gcm, key, iv, { authTagLength: aeadTagLength });
    }
}

function createAeadDecipher(algorithm: AeadAlgorithm, key: Buffer, iv: Buffer) {
    switch (algorithm) {
        case chacha20Poly1305:
            return createDecipheriv(chacha20Poly1305, key, iv, { authTagLength: aeadTagLength });
        case aes256Gcm:
            return createDecipheriv(aes256Gcm, key, iv, { authTagLength: aeadTagLength });
        default:
            return createDecipheriv(aes128Gcm, key, iv, { authTagLength: aeadTagLength });
    }
}

/**
 * Seals `plaintext` with `algorithm`: the ciphertext (as long as the plaintext) and the tag.
 * `additionalData` is authenticated and not encrypted. The plaintext can be empty: the tag then
 * only signs the additional data.
 */
export function aeadSeal(
    algorithm: AeadAlgorithm,
    key: Buffer,
    iv: Buffer,
    additionalData: Buffer,
    plaintext: Buffer
): { ciphertext: Buffer; tag: Buffer } {
    const cipher = createAeadCipher(algorithm, key, iv);
    cipher.setAAD(additionalData);
    const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    return { ciphertext, tag: cipher.getAuthTag() };
}

/** The reverse of {@link aeadSeal}: the plaintext, or null when the tag is not the one of these values. */
export function aeadOpen(
    algorithm: AeadAlgorithm,
    key: Buffer,
    iv: Buffer,
    additionalData: Buffer,
    ciphertext: Buffer,
    tag: Buffer
): Buffer | null {
    try {
        const decipher = createAeadDecipher(algorithm, key, iv);
        decipher.setAAD(additionalData);
        decipher.setAuthTag(tag);
        return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    } catch {
        return null;
    }
}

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
    return isAeadAlgorithm(derivedKeys.algorithm);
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

/** The algorithm of the keys, after a check of the lengths of the key and of the initialization vector. */
function checkKeys(derivedKeys: DerivedKeys): AeadAlgorithm {
    const algorithm = derivedKeys.algorithm;
    if (!isAeadAlgorithm(algorithm)) {
        throw new Error(
            `the keys of an authenticated encryption need an algorithm of authenticated encryption, and not ${algorithm}`
        );
    }
    const keyLength = aeadKeyLengths[algorithm];
    if (derivedKeys.encryptingKey.length !== keyLength || derivedKeys.initializationVector.length !== 12) {
        throw new Error(
            `the keys of ${algorithm} need an encrypting key of ${keyLength} bytes and an initialization vector of 12 bytes`
        );
    }
    return algorithm;
}

/** Makes a {@link SealChunkFunc} for the keys of the sender, in one of the two security modes. */
export function makeSealChunkFunc(derivedKeys: DerivedKeys, signAndEncrypt: boolean): SealChunkFunc {
    const algorithm = checkKeys(derivedKeys);
    const key = derivedKeys.encryptingKey;
    const baseIv = derivedKeys.initializationVector;
    return (chunk, previousSequenceNumber) => {
        const tagStart = chunk.length - aeadTagLength;
        if (tagStart < additionalDataLength + 8) {
            throw new Error("a chunk of authenticated encryption has no room for its headers and its tag");
        }
        const tokenId = chunk.readUInt32LE(12);
        const iv = computeChunkInitializationVector(baseIv, tokenId, previousSequenceNumber);
        if (signAndEncrypt) {
            const { ciphertext, tag } = aeadSeal(
                algorithm,
                key,
                iv,
                chunk.subarray(0, additionalDataLength),
                chunk.subarray(additionalDataLength, tagStart)
            );
            ciphertext.copy(chunk, additionalDataLength);
            tag.copy(chunk, tagStart);
        } else {
            aeadSeal(algorithm, key, iv, chunk.subarray(0, tagStart), Buffer.alloc(0)).tag.copy(chunk, tagStart);
        }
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
    const algorithm = checkKeys(derivedKeys);
    const tagStart = chunk.length - aeadTagLength;
    if (tagStart < additionalDataLength + 8) {
        return false;
    }
    const tokenId = chunk.readUInt32LE(12);
    const iv = computeChunkInitializationVector(derivedKeys.initializationVector, tokenId, previousSequenceNumber);
    const tag = chunk.subarray(tagStart);
    if (signAndEncrypt) {
        const plain = aeadOpen(
            algorithm,
            derivedKeys.encryptingKey,
            iv,
            chunk.subarray(0, additionalDataLength),
            chunk.subarray(additionalDataLength, tagStart),
            tag
        );
        if (!plain) {
            return false;
        }
        plain.copy(chunk, additionalDataLength);
        return true;
    }
    return aeadOpen(algorithm, derivedKeys.encryptingKey, iv, chunk.subarray(0, tagStart), Buffer.alloc(0), tag) !== null;
}

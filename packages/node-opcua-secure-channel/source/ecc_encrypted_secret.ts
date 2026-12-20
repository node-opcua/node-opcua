/**
 * @module node-opcua-secure-channel
 *
 * The secret of a user identity token (a password) for a SecurityPolicy with a key on an elliptic
 * curve: the `EccEncryptedSecret` of OPC 10000-4, 7.40.2.5, and the signed ephemeral key
 * (`EphemeralKeyType`, 7.15) that the receiver of the secret gives first (OPC 10000-6, 6.8.2).
 *
 * Such a policy cannot encrypt with the public key of a certificate. The receiver gives the
 * public key of an ephemeral key, signed with its application certificate. The sender makes its
 * own ephemeral key, and the key that encrypts the secret comes from ECDH and HKDF.
 *
 * Part of an Experimental feature: see `eccSecurityPolicies`.
 */

import { createCipheriv, createDecipheriv, timingSafeEqual } from "node:crypto";
import {
    type Certificate,
    deriveEccKeyData,
    type IEcKeyOperations,
    type IKeyOperations,
    makeEccKeyDerivationSalt,
    type PrivateKey,
    split_der
} from "node-opcua-crypto";
import { type StatusCode, StatusCodes } from "node-opcua-status-code";
import { AdditionalParametersType, EphemeralKeyType } from "node-opcua-types";
import { DataType, Variant } from "node-opcua-variant";
import { type AeadAlgorithm, aeadOpen, aeadSeal, aeadTagLength, isAeadAlgorithm } from "./aead_chunk.js";
import type { KeyEstablishment } from "./key_establishment.js";
import {
    type CryptoFactory,
    ecdsaSignatureLengthOfCertificate,
    ecdsaSignatureLengthOfKey,
    getAsymmetricKeyType,
    getCryptoFactory,
    type SecurityPolicy,
    signWithKeyOnCurve,
    usesAuthenticatedEncryption
} from "./security_policy.js";

/** the numeric identifier of the DataType EccEncryptedSecret, in the namespace 0 */
const eccEncryptedSecretDataTypeId = 17546;
/** 100 ns ticks between 1601-01-01 and 1970-01-01 */
const ticksAtUnixEpoch = 116444736000000000n;
/** the name of the key of the secret, in the salt of its derivation */
const secretLabel = "opcua-secret";

/** The factory of a policy with a key agreement, or an error that says what is missing. */
function cryptoFactoryWithKeyAgreement(securityPolicy: SecurityPolicy): CryptoFactory & {
    keyEstablishment: KeyEstablishment;
    keyDerivationHash: NonNullable<CryptoFactory["keyDerivationHash"]>;
} {
    const cryptoFactory = getCryptoFactory(securityPolicy);
    if (
        !cryptoFactory ||
        getAsymmetricKeyType(cryptoFactory) !== "ec" ||
        !cryptoFactory.keyEstablishment ||
        !cryptoFactory.keyDerivationHash
    ) {
        throw new Error(`the security policy ${securityPolicy} has no key agreement to protect a secret`);
    }
    return cryptoFactory as ReturnType<typeof cryptoFactoryWithKeyAgreement>;
}

/**
 * true when a secret for `securityPolicy` is an `EccEncryptedSecret`
 *
 * @unstable The shape of this function can change in any release: it is an Unstable API of
 * EXPERIMENTAL.md. It is on when you use it, there is no switch and it logs no warning.
 */
export function usesEccEncryptedSecret(securityPolicy: SecurityPolicy): boolean {
    const cryptoFactory = getCryptoFactory(securityPolicy);
    return !!cryptoFactory && getAsymmetricKeyType(cryptoFactory) === "ec" && !!cryptoFactory.keyEstablishment;
}

// ---------------------------------------------------------------------------------------------
// the ephemeral key that the receiver of a secret gives
// ---------------------------------------------------------------------------------------------

/** An ephemeral key and what its owner sends: its public key, signed with its application certificate. */
export interface SignedEphemeralKey {
    /**
     * It stays with its owner: it gives the shared secret from the public key of the sender of
     * the secret.
     */
    finish: (senderPublicKey: Buffer) => Buffer;
    publicKey: Buffer;
    signature: Buffer;
}

/**
 * Makes a new ephemeral key for `securityPolicy` and signs its public key with the key of the
 * application certificate (`EphemeralKeyType`, OPC 10000-4, 7.15).
 *
 * @unstable The shape of this function can change in any release: it is an Unstable API of
 * EXPERIMENTAL.md. It is on when you use it, there is no switch and it logs no warning.
 */
export async function makeSignedEphemeralKey(
    securityPolicy: SecurityPolicy,
    signingKey: PrivateKey | IKeyOperations | IEcKeyOperations
): Promise<SignedEphemeralKey> {
    const cryptoFactory = cryptoFactoryWithKeyAgreement(securityPolicy);
    const { nonce, finish } = cryptoFactory.keyEstablishment.initiate();
    const signature = await signWithKeyOnCurve(cryptoFactory, nonce, signingKey);
    return { finish, publicKey: nonce, signature };
}

/**
 * true when `signature` is the signature of `publicKey` by the key of `certificate`, with the
 * algorithm of `securityPolicy`.
 *
 * @unstable The shape of this function can change in any release: it is an Unstable API of
 * EXPERIMENTAL.md. It is on when you use it, there is no switch and it logs no warning.
 */
export function verifySignedEphemeralKey(
    securityPolicy: SecurityPolicy,
    publicKey: Buffer | null | undefined,
    signature: Buffer | null | undefined,
    certificate: Certificate
): boolean {
    const cryptoFactory = getCryptoFactory(securityPolicy);
    if (!cryptoFactory || getAsymmetricKeyType(cryptoFactory) !== "ec" || !publicKey?.length || !signature?.length) {
        return false;
    }
    return cryptoFactory.asymmetricVerify(publicKey, signature, certificate);
}

// ---------------------------------------------------------------------------------------------
// the secret
// ---------------------------------------------------------------------------------------------

function int32(value: number): Buffer {
    const buffer = Buffer.allocUnsafe(4);
    buffer.writeInt32LE(value, 0);
    return buffer;
}
function uint16(value: number): Buffer {
    const buffer = Buffer.allocUnsafe(2);
    buffer.writeUInt16LE(value, 0);
    return buffer;
}
/** a ByteString or a String of the OPC UA binary encoding: the length, then the bytes; -1 for null */
function byteString(value: Buffer | null): Buffer {
    return value ? Buffer.concat([int32(value.length), value]) : int32(-1);
}

/** The block of the padding of a secret with an authenticated encryption (OPC 10000-4, 7.40.2.5). */
const aeadPaddingBlockSize = 16;

/**
 * The unit of the padding of a secret: 16 bytes for an authenticated encryption, and the
 * initialization vector length (the block size of the cipher) for the other policies
 * (OPC 10000-4, 7.40.2.5).
 */
function paddingBlockSize(cryptoFactory: CryptoFactory): number {
    return usesAuthenticatedEncryption(cryptoFactory) ? aeadPaddingBlockSize : cryptoFactory.encryptingBlockSize;
}

/** The length of the initialization vector of a secret: 12 bytes for AES-GCM and ChaCha20-Poly1305, 16 for AES-CBC. */
function initializationVectorLength(cryptoFactory: CryptoFactory): number {
    return cryptoFactory.encryptingBlockSize;
}

/** The length of the authentication tag that follows the payload, and 0 when the policy has none. */
function authenticationTagLength(cryptoFactory: CryptoFactory): number {
    return usesAuthenticatedEncryption(cryptoFactory) ? aeadTagLength : 0;
}

/** The algorithm of authenticated encryption of a policy whose secret has a tag. */
function aeadAlgorithmOf(cryptoFactory: CryptoFactory): AeadAlgorithm {
    const algorithm = cryptoFactory.symmetricEncryptionAlgorithm;
    if (!isAeadAlgorithm(algorithm)) {
        throw new Error(`the security policy ${cryptoFactory.securityPolicy} has no algorithm of authenticated encryption`);
    }
    return algorithm;
}

/** The key and the initialization vector of a secret (OPC 10000-6, 6.8.3). */
function deriveSecretKeys(
    cryptoFactory: ReturnType<typeof cryptoFactoryWithKeyAgreement>,
    sharedSecret: Buffer,
    senderPublicKey: Buffer,
    receiverPublicKey: Buffer
): { encryptingKey: Buffer; initializationVector: Buffer } {
    const keyLength = cryptoFactory.derivedEncryptionKeyLength;
    const ivLength = initializationVectorLength(cryptoFactory);
    const salt = makeEccKeyDerivationSalt(secretLabel, keyLength + ivLength, senderPublicKey, receiverPublicKey);
    const keyData = deriveEccKeyData(sharedSecret, salt, cryptoFactory.keyDerivationHash, keyLength + ivLength);
    return {
        encryptingKey: keyData.subarray(0, keyLength),
        initializationVector: keyData.subarray(keyLength, keyLength + ivLength)
    };
}

export interface MakeEccEncryptedSecretOptions {
    securityPolicy: SecurityPolicy;
    /** what to protect: the password, as UTF-8 bytes */
    secret: Buffer;
    /** the last nonce of the receiver: the server nonce of CreateSession or ActivateSession */
    nonce: Buffer;
    /** the public key of the ephemeral key that the receiver gave */
    receiverPublicKey: Buffer;
    /** the key of the certificate of the sender: the application certificate of the client */
    signingKey: PrivateKey | IKeyOperations | IEcKeyOperations;
    /**
     * The certificate chain to write in the secret. Leave it out when the receiver knows the
     * signing certificate: a client that sends a user identity token on its SecureChannel.
     */
    signingCertificateChain?: Buffer | null;
    /** for a test with a known answer: the key establishment of the sender, in place of the one of the policy */
    senderKeyEstablishment?: KeyEstablishment;
    /** for a test with a known answer */
    signingTime?: Date;
}

/**
 * Makes an `EccEncryptedSecret`: the value of the `password` of a UserNameIdentityToken for a
 * SecurityPolicy with a key on an elliptic curve.
 *
 * @unstable The shape of this function can change in any release: it is an Unstable API of
 * EXPERIMENTAL.md. It is on when you use it, there is no switch and it logs no warning.
 */
export async function makeEccEncryptedSecret(options: MakeEccEncryptedSecretOptions): Promise<Buffer> {
    const cryptoFactory = cryptoFactoryWithKeyAgreement(options.securityPolicy);
    const blockSize = paddingBlockSize(cryptoFactory);
    const tagLength = authenticationTagLength(cryptoFactory);

    // throws when the key of the receiver is not a point of the curve
    const { nonce: senderPublicKey, secret: sharedSecret } = (
        options.senderKeyEstablishment ?? cryptoFactory.keyEstablishment
    ).respond(options.receiverPublicKey);
    const { encryptingKey, initializationVector } = deriveSecretKeys(
        cryptoFactory,
        sharedSecret,
        senderPublicKey,
        options.receiverPublicKey
    );
    let payload: Buffer | undefined;
    try {
        // the payload: Nonce, Secret, PayloadPadding, PayloadPaddingSize
        const dataLength = 4 + options.nonce.length + 4 + options.secret.length + 2;
        let paddingSize = dataLength % blockSize === 0 ? 0 : blockSize - (dataLength % blockSize);
        if (paddingSize + options.secret.length < blockSize) {
            paddingSize += blockSize;
        }
        payload = Buffer.concat([
            byteString(options.nonce),
            byteString(options.secret),
            Buffer.alloc(paddingSize, paddingSize & 0xff),
            uint16(paddingSize)
        ]);
        const signingTime = Buffer.allocUnsafe(8);
        signingTime.writeBigInt64LE(BigInt((options.signingTime ?? new Date()).getTime()) * 10000n + ticksAtUnixEpoch, 0);

        const keyData = Buffer.concat([byteString(senderPublicKey), byteString(options.receiverPublicKey)]);
        const signatureLength = await ecdsaSignatureLengthOfKey(cryptoFactory, options.signingKey);
        const policyHeader = Buffer.concat([
            byteString(Buffer.from(options.securityPolicy, "utf-8")),
            byteString(options.signingCertificateChain?.length ? options.signingCertificateChain : null),
            signingTime,
            uint16(keyData.length),
            keyData
        ]);
        // TypeId (a NodeId with four bytes), EncodingMask, Length
        const typeId = Buffer.from([0x01, 0x00, eccEncryptedSecretDataTypeId & 0xff, eccEncryptedSecretDataTypeId >> 8]);
        const header = Buffer.concat([
            typeId,
            Buffer.from([0x01]),
            int32(policyHeader.length + payload.length + tagLength + signatureLength),
            policyHeader
        ]);

        let encryptedPayload: Buffer;
        if (tagLength > 0) {
            // authenticated encryption: the headers are the additional data, and the tag follows the payload
            const { ciphertext, tag } = aeadSeal(
                aeadAlgorithmOf(cryptoFactory),
                encryptingKey,
                initializationVector,
                header,
                payload
            );
            encryptedPayload = Buffer.concat([ciphertext, tag]);
        } else {
            const cipher = createCipheriv(cryptoFactory.symmetricEncryptionAlgorithm, encryptingKey, initializationVector);
            cipher.setAutoPadding(false);
            encryptedPayload = Buffer.concat([cipher.update(payload), cipher.final()]);
        }

        // the signature covers the data after the encryption, the tag included
        const toSign = Buffer.concat([header, encryptedPayload]);
        const signature = await signWithKeyOnCurve(cryptoFactory, toSign, options.signingKey);
        return Buffer.concat([toSign, signature]);
    } finally {
        // the working buffers are cleared on every path
        payload?.fill(0);
        sharedSecret.fill(0);
        encryptingKey.fill(0);
        initializationVector.fill(0);
    }
}

export interface ReadEccEncryptedSecretOptions {
    /** the SecurityPolicy of the user token policy */
    securityPolicy: SecurityPolicy;
    /** the public key that this receiver gave to the sender */
    receiverPublicKey: Buffer;
    /** the function that {@link makeSignedEphemeralKey} returned with that public key */
    finish: (senderPublicKey: Buffer) => Buffer;
    /** the certificate of the sender that this receiver knows: the client certificate of the SecureChannel */
    senderCertificate: Certificate;
    /** the last nonce that this receiver gave */
    expectedNonce: Buffer;
}

export interface ReadEccEncryptedSecretResult {
    statusCode: StatusCode;
    /** the secret, when the status is Good */
    secret?: Buffer;
    /** why the secret is refused: for a log, not for the sender */
    reason?: string;
}

/** A reader of the OPC UA binary encoding that returns null in place of reading after the end. */
class Reader {
    public offset = 0;
    constructor(private readonly buffer: Buffer) {}
    public bytes(length: number): Buffer | null {
        if (length < 0 || this.offset + length > this.buffer.length) {
            return null;
        }
        const value = this.buffer.subarray(this.offset, this.offset + length);
        this.offset += length;
        return value;
    }
    public int32(): number | null {
        return this.bytes(4)?.readInt32LE(0) ?? null;
    }
    public uint16(): number | null {
        return this.bytes(2)?.readUInt16LE(0) ?? null;
    }
    /** a ByteString: an empty buffer for null, and null for a wrong length */
    public byteString(): Buffer | null {
        const length = this.int32();
        if (length === null) {
            return null;
        }
        return length === -1 ? Buffer.alloc(0) : this.bytes(length);
    }
    public get remaining(): number {
        return this.buffer.length - this.offset;
    }
}

/**
 * Reads an `EccEncryptedSecret`. The signature is checked before anything is decrypted, then the
 * two public keys, the nonce and the padding. The secret is given only when all of them are
 * correct.
 *
 * @unstable The shape of this function can change in any release: it is an Unstable API of
 * EXPERIMENTAL.md. It is on when you use it, there is no switch and it logs no warning.
 */
export function readEccEncryptedSecret(
    encryptedSecret: Buffer,
    options: ReadEccEncryptedSecretOptions
): ReadEccEncryptedSecretResult {
    const invalid = (reason: string, statusCode: StatusCode = StatusCodes.BadIdentityTokenInvalid) => ({ statusCode, reason });
    let cryptoFactory: ReturnType<typeof cryptoFactoryWithKeyAgreement>;
    try {
        cryptoFactory = cryptoFactoryWithKeyAgreement(options.securityPolicy);
    } catch (err) {
        return invalid((err as Error).message, StatusCodes.BadSecurityPolicyRejected);
    }
    const blockSize = paddingBlockSize(cryptoFactory);
    const tagLength = authenticationTagLength(cryptoFactory);
    const signatureLength = ecdsaSignatureLengthOfCertificate(cryptoFactory, options.senderCertificate);
    if (!signatureLength) {
        return invalid("the certificate of the sender has no key on a curve of the security policy");
    }

    const reader = new Reader(encryptedSecret);
    const typeId = reader.bytes(4);
    const encodingMask = reader.bytes(1);
    const length = reader.int32();
    if (
        !typeId ||
        typeId[0] !== 0x01 ||
        typeId[1] !== 0x00 ||
        typeId.readUInt16LE(2) !== eccEncryptedSecretDataTypeId ||
        !encodingMask ||
        encodingMask[0] !== 0x01
    ) {
        return invalid("the secret is not an EccEncryptedSecret");
    }
    if (length === null || length !== reader.remaining) {
        return invalid("the length of the secret is wrong");
    }
    const securityPolicyUri = reader.byteString();
    const certificate = reader.byteString();
    const signingTime = reader.bytes(8);
    const keyDataLength = reader.uint16();
    const senderPublicKey = reader.byteString();
    const receiverPublicKey = reader.byteString();
    if (!securityPolicyUri || !certificate || !signingTime || keyDataLength === null || !senderPublicKey || !receiverPublicKey) {
        return invalid("the secret is too short");
    }
    // KeyDataLength is not checked: the two public keys say their own length, and all of it is
    // signed. Another stack can count this redundant field in another way.
    if (securityPolicyUri.toString("utf-8") !== options.securityPolicy) {
        return invalid("the secret is for another security policy", StatusCodes.BadSecurityPolicyRejected);
    }
    // a signing certificate in the secret must be the one that this receiver knows
    if (certificate.length > 0) {
        let leaf: Buffer | undefined;
        try {
            leaf = split_der(certificate)[0];
        } catch {
            leaf = undefined;
        }
        if (!leaf || !leaf.equals(split_der(options.senderCertificate)[0])) {
            return invalid("the secret is signed with another certificate than the certificate of the sender");
        }
    }
    const headerLength = reader.offset;
    const encryptedLength = reader.remaining - signatureLength - tagLength;
    if (encryptedLength < blockSize || encryptedLength % blockSize !== 0) {
        return invalid("the length of the encrypted part is wrong");
    }
    const encryptedPayload = reader.bytes(encryptedLength) as Buffer;
    const authenticationTag = reader.bytes(tagLength) as Buffer;
    const signature = reader.bytes(signatureLength) as Buffer;

    // the signature first: nothing is decrypted for a secret that the sender did not sign
    const signedData = encryptedSecret.subarray(0, encryptedSecret.length - signatureLength);
    if (!cryptoFactory.asymmetricVerify(signedData, signature, options.senderCertificate)) {
        return invalid("the signature of the secret is wrong");
    }
    const ownPublicKey = options.receiverPublicKey;
    if (receiverPublicKey.length !== ownPublicKey.length || !timingSafeEqual(receiverPublicKey, ownPublicKey)) {
        return invalid("the secret is not for the ephemeral key of this receiver");
    }

    let sharedSecret: Buffer;
    try {
        sharedSecret = options.finish(senderPublicKey);
    } catch {
        return invalid("the public key of the sender is not a point of the curve");
    }
    const { encryptingKey, initializationVector } = deriveSecretKeys(
        cryptoFactory,
        sharedSecret,
        senderPublicKey,
        receiverPublicKey
    );
    let payload: Buffer | undefined;
    try {
        if (tagLength > 0) {
            // authenticated encryption: the headers are the additional data, and a wrong tag is refused
            payload =
                aeadOpen(
                    aeadAlgorithmOf(cryptoFactory),
                    encryptingKey,
                    initializationVector,
                    encryptedSecret.subarray(0, headerLength),
                    encryptedPayload,
                    authenticationTag
                ) ?? undefined;
            if (!payload) {
                return invalid("the authentication tag of the secret is wrong");
            }
        } else {
            try {
                const decipher = createDecipheriv(cryptoFactory.symmetricEncryptionAlgorithm, encryptingKey, initializationVector);
                decipher.setAutoPadding(false);
                payload = Buffer.concat([decipher.update(encryptedPayload), decipher.final()]);
            } catch {
                return invalid("the secret cannot be decrypted");
            }
        }

        const payloadReader = new Reader(payload);
        const nonce = payloadReader.byteString();
        const secret = payloadReader.byteString();
        const paddingSize = payload.readUInt16LE(payload.length - 2);
        if (!nonce || !secret || payloadReader.remaining !== paddingSize + 2) {
            return invalid("the payload of the secret is wrong");
        }
        const padding = payloadReader.bytes(paddingSize) as Buffer;
        if (!padding.every((byte) => byte === (paddingSize & 0xff))) {
            return invalid("the padding of the secret is wrong");
        }
        if (nonce.length !== options.expectedNonce.length || !timingSafeEqual(nonce, options.expectedNonce)) {
            return invalid("the secret does not hold the last nonce of this receiver");
        }
        // a copy: the payload is cleared
        return { statusCode: StatusCodes.Good, secret: Buffer.from(secret) };
    } finally {
        // the working buffers are cleared on every path
        payload?.fill(0);
        sharedSecret.fill(0);
        encryptingKey.fill(0);
        initializationVector.fill(0);
    }
}

// ---------------------------------------------------------------------------------------------
// the two names of the additional header of CreateSession and ActivateSession (OPC 10000-6, table 70)
// ---------------------------------------------------------------------------------------------
const ecdhPolicyUriName = "ECDHPolicyUri";
const ecdhKeyName = "ECDHKey";

function additionalParameter(additionalHeader: unknown, name: string): Variant | null {
    if (!(additionalHeader instanceof AdditionalParametersType)) {
        return null;
    }
    const parameter = (additionalHeader.parameters || []).find((entry) => entry.key?.name === name);
    return parameter?.value ?? null;
}

/**
 * The additional header of a request: the SecurityPolicy that the client plans for its user identity token.
 *
 * @unstable The shape of this function can change in any release: it is an Unstable API of
 * EXPERIMENTAL.md. It is on when you use it, there is no switch and it logs no warning.
 */
export function makeEcdhPolicyUriHeader(securityPolicy: SecurityPolicy): AdditionalParametersType {
    return new AdditionalParametersType({
        parameters: [{ key: { name: ecdhPolicyUriName }, value: { dataType: DataType.String, value: securityPolicy } }]
    });
}

/**
 * The `ECDHPolicyUri` of the additional header of a request, or null when the header has none.
 *
 * @unstable The shape of this function can change in any release: it is an Unstable API of
 * EXPERIMENTAL.md. It is on when you use it, there is no switch and it logs no warning.
 */
export function readEcdhPolicyUri(additionalHeader: unknown): string | null {
    const value = additionalParameter(additionalHeader, ecdhPolicyUriName);
    return value && value.dataType === DataType.String && typeof value.value === "string" ? value.value : null;
}

/**
 * The additional header of a response: the signed ephemeral key of the server, or the status
 * that says why the server gives none.
 *
 * @unstable The shape of this function can change in any release: it is an Unstable API of
 * EXPERIMENTAL.md. It is on when you use it, there is no switch and it logs no warning.
 */
export function makeEcdhKeyHeader(key: { publicKey: Buffer; signature: Buffer } | StatusCode): AdditionalParametersType {
    const value =
        "publicKey" in key
            ? new Variant({
                  dataType: DataType.ExtensionObject,
                  value: new EphemeralKeyType({ publicKey: key.publicKey, signature: key.signature })
              })
            : new Variant({ dataType: DataType.StatusCode, value: key });
    return new AdditionalParametersType({ parameters: [{ key: { name: ecdhKeyName }, value }] });
}

/**
 * The `ECDHKey` of the additional header of a response: the key and its signature, the status
 * that the server gave in place of a key, or null when the header has none.
 *
 * @unstable The shape of this function can change in any release: it is an Unstable API of
 * EXPERIMENTAL.md. It is on when you use it, there is no switch and it logs no warning.
 */
export function readEcdhKey(additionalHeader: unknown): { publicKey: Buffer; signature: Buffer } | StatusCode | null {
    const value = additionalParameter(additionalHeader, ecdhKeyName);
    if (!value) {
        return null;
    }
    if (value.dataType === DataType.StatusCode) {
        return value.value as StatusCode;
    }
    const key = value.value;
    if (value.dataType === DataType.ExtensionObject && key instanceof EphemeralKeyType && key.publicKey && key.signature) {
        return { publicKey: key.publicKey, signature: key.signature };
    }
    return null;
}

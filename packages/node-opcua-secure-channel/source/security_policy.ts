/**
 * @module node-opcua-secure-channel
 */
import {
    constants,
    createHash,
    createPrivateKey,
    createSign,
    createVerify,
    type KeyLike,
    KeyObject,
    type PublicEncryptKeyObjectInput,
    privateDecrypt as privateDecrypt_native,
    publicEncrypt as publicEncrypt_native,
    sign as signWithNodeCrypto,
    X509Certificate
} from "node:crypto";
import { assert } from "node-opcua-assert";
import type { EncryptBufferFunc, SignBufferAsyncFunc, SignBufferFunc } from "node-opcua-chunkmanager";
import { ecKeyOperationsFromPrivateKey, verifyEcdsaSignature } from "node-opcua-crypto";
import {
    type AsymmetricDecryptParams,
    type AsymmetricSignParams,
    type Certificate,
    computeDerivedKeys as computeDerivedKeys_ext,
    type DerivedKeys,
    decryptLong,
    decryptLongSync,
    type EcdsaSignParams,
    type EcKeyMetadata,
    encryptBufferWithDerivedKeys,
    exploreCertificateInfo,
    type IEcKeyOperations,
    type IKeyOperations,
    isEcKeyOperations,
    isKeyOperations,
    type KeyMetadata,
    keyOperationsFromPrivateKey,
    makeMessageChunkSignature,
    makeMessageChunkSignatureWithDerivedKeys,
    makeSHA1Thumbprint,
    type Nonce,
    PaddingAlgorithm,
    type PrivateKey,
    type PublicKey,
    privateDecrypt_long,
    publicEncrypt_long,
    rsaLengthPrivateKey,
    rsaLengthPublicKey,
    type Signature,
    split_der,
    toPem,
    verifyMessageChunkSignature
} from "node-opcua-crypto/web";
import { make_errorLog, make_warningLog } from "node-opcua-debug";
import { isAuthenticatedEncryptionKeys, makeSealChunkFunc, type SealChunkFunc } from "./aead_chunk.js";

export type { SealChunkFunc };

import { MessageSecurityMode, SignatureData } from "node-opcua-service-secure-channel";
import type { SecurityPolicyDefinition } from "./define_policy.js";
import type { KeyEstablishment } from "./key_establishment.js";
import { findSecurityPolicyDefinition } from "./security_policy_registry.js";

const warningLog = make_warningLog("SecurityPolicy");
const errorLog = make_errorLog("SecurityPolicy");
/**
 *
 * OPCUA Spec Release 1.02  page 15    OPC Unified Architecture, Part 7
 *
 * @property Basic128Rsa15    Security Basic 128Rsa15
 * -----------------------
 *  A suite of algorithms that uses RSA15 as
 *  Key-Wrap-algorithm and 128-Bit for  encryption algorithms.
 *    -> SymmetricSignatureAlgorithm   -   HmacSha1 -(http://www.w3.org/2000/09/xmldsig#hmac-sha1).
 *    -> SymmetricEncryptionAlgorithm  -     Aes128 -(http://www.w3.org/2001/04/xmlenc#aes128-cbc).
 *    -> AsymmetricSignatureAlgorithm  -    RsaSha1 -(http://www.w3.org/2000/09/xmldsig#rsa-sha1).
 *    -> AsymmetricKeyWrapAlgorithm    -    KwRsa15 -(http://www.w3.org/2001/04/xmlenc#rsa-1_5).
 *    -> AsymmetricEncryptionAlgorithm -      Rsa15 -(http://www.w3.org/2001/04/xmlenc#rsa-1_5).
 *    -> KeyDerivationAlgorithm        -      PSha1 -(http://docs.oasis-open.org/ws-sx/ws-secureconversation/200512/dk/p_sha1).
 *    -> DerivedSignatureKeyLength     -  128
 *    -> MinAsymmetricKeyLength        - 1024
 *    -> MaxAsymmetricKeyLength        - 2048
 *    -> CertificateSignatureAlgorithm - Sha1
 *
 * @property Basic256 Security Basic 256:
 * -------------------
 * A suite of algorithms that are for 256-Bit encryption, algorithms include:
 *    -> SymmetricSignatureAlgorithm   - HmacSha1 -(http://www.w3.org/2000/09/xmldsig#hmac-sha1).
 *    -> SymmetricEncryptionAlgorithm  -   Aes256 -(http://www.w3.org/2001/04/xmlenc#aes256-cbc).
 *    -> AsymmetricSignatureAlgorithm  -  RsaSha1 -(http://www.w3.org/2000/09/xmldsig#rsa-sha1).
 *    -> AsymmetricKeyWrapAlgorithm    - KwRsaOaep-(http://www.w3.org/2001/04/xmlenc#rsa-oaep-mgf1p).
 *    -> AsymmetricEncryptionAlgorithm -  RsaOaep -(http://www.w3.org/2001/04/xmlenc#rsa-oaep).
 *    -> KeyDerivationAlgorithm        -    PSha1 -(http://docs.oasis-open.org/ws-sx/ws-secureconversation/200512/dk/p_sha1).
 *    -> DerivedSignatureKeyLength     -  192.
 *    -> MinAsymmetricKeyLength        - 1024
 *    -> MaxAsymmetricKeyLength        - 2048
 *    -> CertificateSignatureAlgorithm - Sha1
 *
 * @property Basic256 Security Basic 256 Sha256
 * --------------------------------------------
 * A suite of algorithms that are for 256-Bit encryption, algorithms include.
 *   -> SymmetricSignatureAlgorithm   - Hmac_Sha256 -(http://www.w3.org/2000/09/xmldsig#hmac-sha256).
 *   -> SymmetricEncryptionAlgorithm  -  Aes256_CBC -(http://www.w3.org/2001/04/xmlenc#aes256-cbc).
 *   -> AsymmetricSignatureAlgorithm  -  Rsa_Sha256 -(http://www.w3.org/2001/04/xmldsig-more#rsa-sha256).
 *   -> AsymmetricKeyWrapAlgorithm    -   KwRsaOaep -(http://www.w3.org/2001/04/xmlenc#rsa-oaep-mgf1p).
 *   -> AsymmetricEncryptionAlgorithm -    Rsa_Oaep -(http://www.w3.org/2001/04/xmlenc#rsa-oaep).
 *   -> KeyDerivationAlgorithm        -     PSHA256 -(http://docs.oasis-open.org/ws-sx/ws-secureconversation/200512/dk/p_sha256).
 *   -> DerivedSignatureKeyLength     - 256
 *   -> MinAsymmetricKeyLength        - 2048
 *   -> MaxAsymmetricKeyLength        - 4096
 *   -> CertificateSignatureAlgorithm - Sha256
 *
 *  Support for this security profile may require support for a second application instance certificate, with a larger
 *  key size. Applications shall support multiple Application Instance Certificates if required by supported Security
 *  Polices and use the certificate that is required for a given security endpoint.
 *
 *  * @property Aes128_Sha256_RsaOaep
 *  --------------------------------------------
 *   -> SymmetricSignatureAlgorithm   - HMAC-SHA2-256
 *   -> SymmetricEncryptionAlgorithm  - AES128-CBC
 *   -> AsymmetricSignatureAlgorithm  - RSA-PKCS15-SHA2-256  http://www.w3.org/2001/04/xmldsig-more#rsa-sha256.
 *   -> AsymmetricKeyWrapAlgorithm    - P-SHA2-256
 *   -> AsymmetricEncryptionAlgorithm - RSA-OAEP-SHA1        http://www.w3.org/2001/04/xmlenc#rsa-oaep
 *  ...
 *   -> DerivedSignatureKeyLength     - 256
 *   -> MinAsymmetricKeyLength        - 2048
 *   -> MaxAsymmetricKeyLength        - 4096
 *   -> CertificateSignatureAlgorithm - Sha256
 *
 *
 *  * @property Aes256_Sha256_RsaPss
 *  --------------------------------------------
 *  -> SymmetricSignatureAlgorithm   - HMAC-SHA2-256
 *  -> SymmetricEncryptionAlgorithm  - AES256-CBC
 *  -> AsymmetricSignatureAlgorithm  - RSA-PSS-SHA2-256
 *  -> AsymmetricKeyWrapAlgorithm    - P-SHA2-256
 *  -> AsymmetricEncryptionAlgorithm - RSA-OAEP-SHA2-256
 *
 *  -> DerivedSignatureKeyLength     - 256 bits
 *  -> MinAsymmetricKeyLength        - 2048 bits
 *  -> MaxAsymmetricKeyLength        - 4096 bits
 *  -> CertificateSignatureAlgorithm - RSA-PKCS15-SHA2-256
 *  -> SecureChannelNonceLength      - 32 bytes
 */
export enum SecurityPolicy {
    Invalid = "invalid",
    None = "http://opcfoundation.org/UA/SecurityPolicy#None",
    Basic128 = "http://opcfoundation.org/UA/SecurityPolicy#Basic128",
    Basic192 = "http://opcfoundation.org/UA/SecurityPolicy#Basic192",
    Basic192Rsa15 = "http://opcfoundation.org/UA/SecurityPolicy#Basic192Rsa15",
    Basic256Rsa15 = "http://opcfoundation.org/UA/SecurityPolicy#Basic256Rsa15",
    Basic256Sha256 = "http://opcfoundation.org/UA/SecurityPolicy#Basic256Sha256",

    // new
    Aes128_Sha256_RsaOaep = "http://opcfoundation.org/UA/SecurityPolicy#Aes128_Sha256_RsaOaep",
    Aes256_Sha256_RsaPss = "http://opcfoundation.org/UA/SecurityPolicy#Aes256_Sha256_RsaPss",
    /**
     * ECDSA and ECDH on the curve nistP256, then AES-128-CBC and HMAC-SHA256.
     * It is one of {@link eccSecurityPolicies}, which are Experimental: see
     * EXPERIMENTAL.md. The two channel layers open a SecureChannel with it when
     * the private key of each side is on the curve. The signatures of a session
     * are ECDSA signatures: see `computeSignatureAsync`.
     */
    ECC_nistP256 = "http://opcfoundation.org/UA/SecurityPolicy#ECC_nistP256",
    /**
     * ECDSA and ECDH on the curve nistP256, then AES-128-GCM for the chunks of the channel.
     * It is one of {@link eccSecurityPolicies}, which are Experimental: see EXPERIMENTAL.md.
     * It has the SecureChannelEnhancements: the ChannelThumbprint, the chaining of the keys when
     * a token is renewed, and the signatures of a session that are bound to the channel.
     *
     * @unstable The shape of this symbol can change in any release: it is an Unstable API of
     * EXPERIMENTAL.md. It is on when you use it, there is no switch and it logs no warning.
     */
    ECC_nistP256_AesGcm = "http://opcfoundation.org/UA/SecurityPolicy#ECC_nistP256_AesGcm",
    /**
     * ECC_nistP256_AesGcm with ChaCha20-Poly1305 (RFC 8439, a key of 256 bits) in place of
     * AES-128-GCM for the chunks of the channel and for the secret of a user token.
     * It is one of {@link eccSecurityPolicies}, which are Experimental: see EXPERIMENTAL.md.
     *
     * @unstable The shape of this symbol can change in any release: it is an Unstable API of
     * EXPERIMENTAL.md. It is on when you use it, there is no switch and it logs no warning.
     */
    ECC_nistP256_ChaChaPoly = "http://opcfoundation.org/UA/SecurityPolicy#ECC_nistP256_ChaChaPoly",
    /**
     * ECDSA with SHA-384 and ECDH on the curve nistP384, then AES-256-GCM for the chunks of the
     * channel. The application certificate has a key on the curve nistP384.
     * It is one of {@link eccSecurityPolicies}, which are Experimental: see EXPERIMENTAL.md.
     *
     * @unstable The shape of this symbol can change in any release: it is an Unstable API of
     * EXPERIMENTAL.md. It is on when you use it, there is no switch and it logs no warning.
     */
    ECC_nistP384_AesGcm = "http://opcfoundation.org/UA/SecurityPolicy#ECC_nistP384_AesGcm",
    /**
     * ECC_nistP384_AesGcm with ChaCha20-Poly1305 (RFC 8439) in place of AES-256-GCM for the chunks
     * of the channel and for the secret of a user token.
     * It is one of {@link eccSecurityPolicies}, which are Experimental: see EXPERIMENTAL.md.
     *
     * @unstable The shape of this symbol can change in any release: it is an Unstable API of
     * EXPERIMENTAL.md. It is on when you use it, there is no switch and it logs no warning.
     */
    ECC_nistP384_ChaChaPoly = "http://opcfoundation.org/UA/SecurityPolicy#ECC_nistP384_ChaChaPoly",
    PubSub_Aes128_CTR = "http://opcfoundation.org/UA/SecurityPolicy#PubSub_Aes128_CTR",
    PubSub_Aes256_CTR = "http://opcfoundation.org/UA/SecurityPolicy#PubSub_Aes256_CTR",

    // obsoletes
    Basic128Rsa15 = "http://opcfoundation.org/UA/SecurityPolicy#Basic128Rsa15", // Obsolete
    Basic256 = "http://opcfoundation.org/UA/SecurityPolicy#Basic256" // obsolete
}

export function fromURI(uri: string | null): SecurityPolicy {
    /* c8 ignore start */
    if (typeof uri !== "string") {
        return SecurityPolicy.Invalid;
    }
    /* c8 ignore stop */
    // a policy that the application defined: the whole uri must match
    if (findSecurityPolicyDefinition(uri)) {
        return uri as SecurityPolicy;
    }
    const a: string[] = uri.split("#");
    /* c8 ignore start */
    if (a.length < 2) {
        return SecurityPolicy.Invalid;
    }
    /* c8 ignore stop */
    const v = SecurityPolicy[a[1] as keyof typeof SecurityPolicy];
    return (v as SecurityPolicy) || SecurityPolicy.Invalid;
}

export function toURI(value: SecurityPolicy | string): string {
    if (typeof value === "string") {
        if (findSecurityPolicyDefinition(value)) {
            return value;
        }
        const a: string[] = value.split("#");
        /* c8 ignore start */
        if (a.length < 2) {
            return SecurityPolicy[value as keyof typeof SecurityPolicy];
        }
        /* c8 ignore stop */
        return value;
    }

    const securityPolicy = value || SecurityPolicy.Invalid;
    if (securityPolicy === SecurityPolicy.Invalid) {
        throw new Error(`trying to convert an invalid Security Policy into a URI: ${value}`);
    }
    return SecurityPolicy[securityPolicy];
}

export function coerceSecurityPolicy(value?: string | SecurityPolicy | SecurityPolicyDefinition | null): SecurityPolicy {
    if (value === undefined || value === null) {
        return SecurityPolicy.None;
    }
    if (typeof value === "object") {
        return value.securityPolicy;
    }
    if (findSecurityPolicyDefinition(value)) {
        return value as SecurityPolicy;
    }
    if (
        value === "Basic128Rsa15" ||
        value === "Basic256" ||
        value === "Basic192Rsa15" ||
        value === "None" ||
        value === "Basic256Sha256" ||
        value === "Aes128_Sha256_RsaOaep" ||
        value === "Aes256_Sha256_RsaPss" ||
        value === "ECC_nistP256" ||
        value === "ECC_nistP256_AesGcm" ||
        value === "ECC_nistP256_ChaChaPoly" ||
        value === "ECC_nistP384_AesGcm" ||
        value === "ECC_nistP384_ChaChaPoly" ||
        value === "Basic256Rsa15"
    ) {
        return SecurityPolicy[value];
    }
    if (
        !(
            value === SecurityPolicy.Basic128Rsa15 ||
            value === SecurityPolicy.Basic256 ||
            value === SecurityPolicy.Basic192Rsa15 ||
            value === SecurityPolicy.Basic256Rsa15 ||
            value === SecurityPolicy.Basic256Sha256 ||
            value === SecurityPolicy.Aes128_Sha256_RsaOaep ||
            value === SecurityPolicy.Aes256_Sha256_RsaPss ||
            value === SecurityPolicy.ECC_nistP256 ||
            value === SecurityPolicy.ECC_nistP256_AesGcm ||
            value === SecurityPolicy.ECC_nistP256_ChaChaPoly ||
            value === SecurityPolicy.ECC_nistP384_AesGcm ||
            value === SecurityPolicy.ECC_nistP384_ChaChaPoly ||
            value === SecurityPolicy.None
        )
    ) {
        errorLog("coerceSecurityPolicy: invalid security policy ", value, SecurityPolicy);
    }
    return value as SecurityPolicy;
}

// --------------------
export function RSAPKCS1V15_Decrypt(buffer: Buffer, privateKey: PrivateKey): Buffer {
    try {
        const blockSize = rsaLengthPrivateKey(privateKey);
        return privateDecrypt_long(buffer, privateKey, blockSize, PaddingAlgorithm.RSA_PKCS1_PADDING);
    } catch (err) {
        console.log("err = ", err);
        throw err;
    }
}

function RSAOAEP_Decrypt(buffer: Buffer, privateKey: PrivateKey): Buffer {
    const blockSize = rsaLengthPrivateKey(privateKey);
    return privateDecrypt_long(buffer, privateKey, blockSize, PaddingAlgorithm.RSA_PKCS1_OAEP_PADDING);
}

// --------------------
export function asymmetricVerifyChunk(
    self: CryptoFactory,
    chunk: Buffer,
    certificate: Certificate
): { signatureIsOK: boolean; signatureLength: number } {
    const cert = exploreCertificateInfo(certificate);
    // then verify the signature
    const signatureLength = cert.publicKeyLength; // 1024 bits = 128Bytes or 2048=256Bytes or 3072 or 4096
    if (!(signatureLength === 128 || signatureLength === 256 || signatureLength === 384 || signatureLength === 512)) {
        return { signatureIsOK: false, signatureLength: 0 };
    }
    const leafSenderCertificate = split_der(certificate)[0];
    // let's get the signatureLength by checking the size
    // of the certificate's public key
    const blockToVerify = chunk.subarray(0, chunk.length - signatureLength);
    const signature = chunk.subarray(chunk.length - signatureLength);
    // debugLog("XXXXX  SIGNATURE !", signature.toString("hex"));

    const signatureIsOK = self.asymmetricVerify(blockToVerify, signature, leafSenderCertificate);
    return { signatureIsOK, signatureLength };
}

function RSA_PKCS1V15_SHA1_Verify(buffer: Buffer, signature: Signature, certificate: Certificate): boolean {
    assert(certificate instanceof Buffer);
    assert(signature instanceof Buffer);
    const options = {
        algorithm: "RSA-SHA1",
        publicKey: toPem(certificate, "CERTIFICATE"),
        signatureLength: 0
    };
    return verifyMessageChunkSignature(buffer, signature, options);
}

const RSA_PKCS1_OAEP_SHA1_Verify = RSA_PKCS1V15_SHA1_Verify;

function RSA_PKCS1_OAEP_SHA256_Verify(buffer: Buffer, signature: Signature, certificate: Certificate): boolean {
    const options = {
        algorithm: "RSA-SHA256",
        publicKey: toPem(certificate, "CERTIFICATE"),
        signatureLength: 0
    };
    return verifyMessageChunkSignature(buffer, signature, options);
}

function RSA_PKCS1V15_SHA1_Sign(buffer: Buffer, privateKey: PrivateKey): Buffer {
    const params = {
        algorithm: "RSA-SHA1",
        privateKey,
        signatureLength: rsaLengthPrivateKey(privateKey)
    };
    return makeMessageChunkSignature(buffer, params);
}

function RSA_PKCS1V15_SHA256_Sign(buffer: Buffer, privateKey: PrivateKey): Buffer {
    const params = {
        algorithm: "RSA-SHA256",
        privateKey,
        signatureLength: rsaLengthPrivateKey(privateKey)
    };
    return makeMessageChunkSignature(buffer, params);
}

const RSA_PKCS1_OAEP_SHA1_Sign = RSA_PKCS1V15_SHA1_Sign;

// DEPRECATED in NODEJS 20.11.1 see https://github.com/nodejs/node/commit/7079c062bb SECURITY_REVERT_CVE_2023_46809
// ( node --security-revert=CVE-2023-46809")
export function RSAPKCS1V15_Encrypt(buffer: Buffer, publicKey: PublicKey): Buffer {
    try {
        const keyLength = rsaLengthPublicKey(publicKey);
        return publicEncrypt_long(buffer, publicKey as unknown as KeyLike, keyLength, 11, PaddingAlgorithm.RSA_PKCS1_PADDING);
    } catch (err) {
        console.log(err);
        throw err;
    }
}

function RSAOAEP_Encrypt(buffer: Buffer, publicKey: PublicKey): Buffer {
    const keyLength = rsaLengthPublicKey(publicKey);
    return publicEncrypt_long(buffer, publicKey as unknown as KeyLike, keyLength, 42, PaddingAlgorithm.RSA_PKCS1_OAEP_PADDING);
}

function RSA_PSS_SHA2_256_Sign(buffer: Buffer, privateKey: PrivateKey): Buffer {
    const key =
        privateKey.hidden instanceof KeyObject
            ? privateKey.hidden
            : createPrivateKey({
                  key: privateKey.hidden as string,
                  format: "pem"
              });
    const signer = createSign("RSA-SHA256");
    signer.update(buffer);
    const signature = signer.sign({
        key: key,
        padding: constants.RSA_PKCS1_PSS_PADDING,
        saltLength: constants.RSA_PSS_SALTLEN_DIGEST
    });
    return signature;
}

function RSA_PSS_SHA2_256_Verify(buffer: Buffer, signature: Signature, certificate: Certificate): boolean {
    const verify = createVerify("RSA-SHA256");
    verify.update(buffer);
    return verify.verify(
        {
            key: toPem(certificate, "CERTIFICATE"),
            padding: constants.RSA_PKCS1_PSS_PADDING,
            saltLength: constants.RSA_PSS_SALTLEN_DIGEST
        },
        signature
    );
}

function RSA_OAEP_SHA2_256_Encrypt(buffer: Buffer, publicKey: PublicKey): Buffer {
    const blockSize = rsaLengthPublicKey(publicKey);
    const padding = _Aes256_Sha256_RsaPss.blockPaddingSize;
    const chunk_size = blockSize - padding;
    const nbBlocks = Math.ceil(buffer.length / chunk_size);
    // `key` is typed KeyObject rather than KeyLike: @types/node 26 replaced publicEncrypt's
    // single `{ key: KeyLike, padding? }` object form with a set of discriminated inputs, one
    // per key flavour, so a union no longer selects an overload. `publicKey` is a KeyObject.
    const options: PublicEncryptKeyObjectInput = {
        key: publicKey as unknown as KeyObject,
        oaepHash: "sha256",
        padding: constants.RSA_PKCS1_OAEP_PADDING
    };
    const outputBuffer = Buffer.alloc(nbBlocks * blockSize);
    for (let i = 0; i < nbBlocks; i++) {
        const currentBlock = buffer.subarray(chunk_size * i, chunk_size * (i + 1));
        const encrypted_chunk = publicEncrypt_native(options, currentBlock);
        /* c8 ignore start */
        if (encrypted_chunk.length !== blockSize) {
            throw new Error(`publicEncrypt_long unexpected chunk length ${encrypted_chunk.length}  expecting ${blockSize}`);
        }
        /* c8 ignore stop */
        encrypted_chunk.copy(outputBuffer, i * blockSize);
    }
    return outputBuffer;
}
function RSA_OAEP_SHA2_256_Decrypt(buffer: Buffer, privateKey: PrivateKey): Buffer {
    const blockSize = rsaLengthPrivateKey(privateKey);
    const nbBlocks = Math.ceil(buffer.length / blockSize);

    const key =
        privateKey.hidden instanceof KeyObject
            ? privateKey.hidden
            : createPrivateKey({
                  key: privateKey.hidden as string,
                  format: "pem"
              });

    const outputBuffer = Buffer.alloc(nbBlocks * blockSize);
    const options = {
        key: key,
        oaepHash: "sha256",
        padding: constants.RSA_PKCS1_OAEP_PADDING
    };
    let total_length = 0;
    for (let i = 0; i < nbBlocks; i++) {
        const currentBlock = buffer.subarray(blockSize * i, Math.min(blockSize * (i + 1), buffer.length));
        const decrypted_buf = privateDecrypt_native(options, currentBlock);
        decrypted_buf.copy(outputBuffer, total_length);
        total_length += decrypted_buf.length;
    }
    return outputBuffer.subarray(0, total_length);
}

export interface DerivedKeys1 {
    derivedClientKeys: DerivedKeys | null;
    derivedServerKeys: DerivedKeys | null;
    algorithm: string | null;
}

export function computeDerivedKeys(cryptoFactory: CryptoFactory, serverNonce: Nonce, clientNonce: Nonce): DerivedKeys1 {
    // calculate derived keys

    if (clientNonce && serverNonce) {
        const options = {
            algorithm: cryptoFactory.symmetricEncryptionAlgorithm,
            encryptingBlockSize: cryptoFactory.encryptingBlockSize,
            encryptingKeyLength: cryptoFactory.derivedEncryptionKeyLength,

            sha1or256: cryptoFactory.sha1or256,
            signatureLength: cryptoFactory.signatureLength,
            signingKeyLength: cryptoFactory.derivedSignatureKeyLength
        };
        return {
            algorithm: null,
            derivedClientKeys: computeDerivedKeys_ext(serverNonce, clientNonce, options),
            derivedServerKeys: computeDerivedKeys_ext(clientNonce, serverNonce, options)
        };
    } else {
        return { derivedClientKeys: null, derivedServerKeys: null, algorithm: null };
    }
}

export interface CryptoFactory {
    securityPolicy: SecurityPolicy;
    /**
     * A message that is logged one time for each process when a SecureChannel opens with this
     * policy: it says that the policy is experimental. Absent for a policy that is not.
     * @unstable The shape of this symbol can change in any release: it is an Unstable API of
     * EXPERIMENTAL.md. It is on when you use it, there is no switch and it logs no warning.
     */
    experimental?: string;
    /**
     * true when the OPC Foundation lists the policy as deprecated (OPC 10000-7): it is for an old server or an
     * old client that has no newer policy. Absent or false for a policy that is not obsolete. It is for
     * information: it does not change which policies a client or a server accepts. A policy that `definePolicy` defines from
     * an obsolete one is obsolete also, unless it gives its own value.
     */
    obsolete?: boolean;
    /**
     * Says if the runtime can run the policy: null or absent when it can, and when it cannot,
     * the reason, as a string. See {@link assertSecurityPolicyIsAvailable}.
     * @unstable The shape of this symbol can change in any release: it is an Unstable API of
     * EXPERIMENTAL.md. It is on when you use it, there is no switch and it logs no warning.
     */
    isAvailable?(): string | null;
    symmetricKeyLength: number;
    derivedEncryptionKeyLength: number;
    derivedSignatureKeyLength: number;
    /**
     * The length of the derived initialization vector: 16 for AES-CBC, where it is the cipher block,
     * and 12 for AES-GCM, where the cipher block is 16.
     */
    encryptingBlockSize: number;
    signatureLength: number;

    /**  for info only */
    minimumAsymmetricKeyLength: number;
    /**  for info only */
    maximumAsymmetricKeyLength: number;

    asymmetricVerifyChunk: (
        self: CryptoFactory,
        chunk: Buffer,
        certificate: Certificate
    ) => { signatureIsOK: boolean; signatureLength: number };
    /**
     * @deprecated raw-key signing is superseded by the opaque key-operations
     * path: declare {@link signParams} and sign through an `IKeyOperations`
     * (see `computeSignatureAsync` / the OPN builders). Still populated and
     * functional; a removal candidate for the next major.
     */
    asymmetricSign: (buffer: Buffer, privateKey: PrivateKey) => Buffer;
    asymmetricVerify: (buffer: Buffer, signature: Signature, certificate: Certificate) => boolean;

    asymmetricEncrypt: (buffer: Buffer, publicKey: PublicKey) => Buffer;
    /**
     * @deprecated raw-key decryption is superseded by the opaque
     * key-operations path: declare {@link decryptParams} and decrypt through
     * `asymmetricDecryptWithKeyOps(+Sync)`. Still populated and functional;
     * a removal candidate for the next major.
     */
    asymmetricDecrypt: (buffer: Buffer, privateKey: PrivateKey) => Buffer;

    /**
     * The policy's asymmetric signature scheme as parameters an opaque
     * {@link IKeyOperations} provider understands — the algorithm-URI-free
     * twin of `asymmetricSign`. Optional so third-party factory literals
     * predating it stay valid; using an opaque key against a factory that
     * lacks it fails with a clear error (see {@link getSignParams}).
     */
    signParams?: AsymmetricSignParams;
    /** Same as {@link signParams}, for `asymmetricDecrypt`. */
    decryptParams?: AsymmetricDecryptParams;

    /**  for info only */
    asymmetricSignatureAlgorithm: string;
    /**  for info only */
    asymmetricEncryptionAlgorithm: string;

    symmetricEncryptionAlgorithm: "aes-256-cbc" | "aes-128-cbc" | "aes-128-gcm" | "aes-256-gcm" | "chacha20-poly1305";

    blockPaddingSize: number;
    sha1or256: "SHA1" | "SHA256";

    /**
     * The family of the key of an application certificate under this
     * policy. A factory that does not say it is for RSA keys: read it with
     * {@link getAsymmetricKeyType}.
     *
     * For `"ec"` the policy also gives {@link CryptoFactory.ecdsaSignParams}
     * and {@link CryptoFactory.certificateCurves}.
     */
    asymmetricKeyType?: "rsa" | "ec";
    /**
     * The length in bytes of the nonce of an OpenSecureChannel message: the
     * SecureChannelNonceLength of the policy. A factory that does not say it
     * uses {@link CryptoFactory.symmetricKeyLength}, as the five RSA policies
     * do: read it with {@link getSecureChannelNonceLength}.
     */
    secureChannelNonceLength?: number;
    /**
     * false for a policy with no asymmetric encryption: its
     * OpenSecureChannel message is signed and not encrypted. A factory that
     * does not say it has asymmetric encryption: read it with
     * {@link hasAsymmetricEncryption}.
     *
     * A factory that sets it to false gives an
     * {@link CryptoFactory.asymmetricEncrypt} and an
     * {@link CryptoFactory.asymmetricDecrypt} that throw, and a
     * {@link CryptoFactory.blockPaddingSize} of 0. The password of a user is
     * not encrypted with such a policy.
     */
    asymmetricEncryption?: boolean;
    /**
     * How to sign with a key on an elliptic curve: the twin of
     * {@link CryptoFactory.signParams} for a policy whose
     * {@link CryptoFactory.asymmetricKeyType} is `"ec"`.
     */
    ecdsaSignParams?: EcdsaSignParams;
    /**
     * The curves that the key of an application certificate can be on under
     * this policy, with their OpenSSL names. Only for a policy whose
     * {@link CryptoFactory.asymmetricKeyType} is `"ec"`.
     */
    certificateCurves?: readonly string[];
    /**
     * false when the sequence numbers of the chunks start at 0 and go back to
     * 0 after the largest UInt32 (OPC 10000-6, 6.7.2.4). A factory that does
     * not say it has the earlier rule, with numbers that go back below 1024:
     * read it with {@link usesLegacySequenceNumbers}.
     */
    legacySequenceNumbers?: boolean;
    /**
     * How the two sides of a channel make their nonces and the shared secret, for a policy whose
     * channel keys come from a key agreement. A factory that does not give it derives the keys from
     * the two nonces.
     */
    keyEstablishment?: KeyEstablishment;
    /** The hash of the HKDF of a policy that gives {@link CryptoFactory.keyEstablishment}. */
    keyDerivationHash?: "SHA-256" | "SHA-384";
    /**
     * true when the chunks of the channel are sealed in one step: the encryption and the signature
     * are one algorithm (AES-GCM or ChaCha20-Poly1305), with a tag in place of a signature, no padding, and an
     * initialization vector made for each chunk (OPC 10000-6, 6.7.2 and 6.8.1). A factory that does
     * not say it signs with a HMAC and then encrypts: read it with {@link usesAuthenticatedEncryption}.
     */
    authenticatedEncryption?: boolean;
    /**
     * true for a policy with SecureChannelEnhancements (OPC 10000-6, 6.7.5): the ChannelThumbprint,
     * the chaining of the keys on a renewal, and the signatures of a session bound to the channel.
     * A factory that does not say it has the legacy calculations: read it with
     * {@link usesSecureChannelEnhancements}.
     */
    secureChannelEnhancements?: boolean;
    /**
     * The hash that HASH() of the signatures bound to the channel uses (OPC 10000-4, 6.1.8):
     * the CertificateThumbprintAlgorithm of the policy. It is given by a policy with
     * {@link CryptoFactory.secureChannelEnhancements}.
     */
    certificateThumbprintHash?: "sha256" | "sha384";
    /**
     * The order of preference of the policy, from 0 to 9: a server uses it to sort its endpoints, and a
     * discovery client uses it to choose one. The core policies give these values: None 0, Basic128Rsa15 2,
     * Basic256 5, Aes128_Sha256_RsaOaep 7, the three ECC policies on nistP256 7, Basic256Sha256 and the
     * two ECC policies on nistP384 8, and Aes256_Sha256_RsaPss 9. A policy that is defined from another one has the level of it, unless it
     * gives its own. A policy that gives none has the level 0.
     *
     *
     * @unstable The shape of this symbol can change in any release: it is an Unstable API of
     * EXPERIMENTAL.md. It is on when you use it, there is no switch and it logs no warning.
     */
    securityLevel?: number;
    /**
     * The hash of the thumbprint of the certificate of the receiver, that the asymmetric security header
     * of an OpenSecureChannel chunk carries in its `receiverCertificateThumbprint`. A factory that does
     * not say it uses `"sha1"`, which is the thumbprint of the standard policies: read it with
     * {@link makeReceiverCertificateThumbprint}.
     *
     * It is not {@link CryptoFactory.certificateThumbprintHash}: that one is the hash of the signatures
     * that are bound to the channel (the ChannelThumbprint), and this one is the hash of the header of
     * a chunk. A policy can give one without the other.
     *
     *
     * @unstable The shape of this symbol can change in any release: it is an Unstable API of
     * EXPERIMENTAL.md. It is on when you use it, there is no switch and it logs no warning.
     */
    receiverThumbprintHash?: "sha1" | "sha256" | "sha384";
    /**
     * The smallest size in bytes of a chunk that the policy works with. A connection whose transport
     * gives a smaller receive or send buffer does not open a SecureChannel with the policy. A factory
     * that does not say it has no minimum: read it with {@link checkMinimumChunkSize}.
     *
     *
     * @unstable The shape of this symbol can change in any release: it is an Unstable API of
     * EXPERIMENTAL.md. It is on when you use it, there is no switch and it logs no warning.
     */
    minimumChunkSize?: number;
}

/**
 * The thumbprint of a certificate as the `receiverCertificateThumbprint` of the asymmetric security
 * header of a chunk: the hash of the DER form of the first certificate of `certificate`, with the hash of
 * {@link CryptoFactory.receiverThumbprintHash} (`"sha1"` when `cryptoFactory` is null or does not say it).
 *
 * @unstable The shape of this symbol can change in any release: it is an Unstable API of
 * EXPERIMENTAL.md. It is on when you use it, there is no switch and it logs no warning.
 */
export function makeReceiverCertificateThumbprint(cryptoFactory: CryptoFactory | null, certificate: Certificate): Buffer {
    const leaf = split_der(certificate)[0];
    const hash = cryptoFactory?.receiverThumbprintHash ?? "sha1";
    return hash === "sha1" ? makeSHA1Thumbprint(leaf) : createHash(hash).update(leaf).digest();
}

/**
 * Checks the sizes of the buffers of a connection against {@link CryptoFactory.minimumChunkSize}.
 *
 * @returns null when the policy has no minimum, or when the two sizes are at least the minimum, and
 * else a message that says what is too small.
 *
 * @unstable The shape of this symbol can change in any release: it is an Unstable API of
 * EXPERIMENTAL.md. It is on when you use it, there is no switch and it logs no warning.
 */
export function checkMinimumChunkSize(
    cryptoFactory: CryptoFactory | null,
    bufferSizes: { receiveBufferSize: number; sendBufferSize: number }
): string | null {
    const minimum = cryptoFactory?.minimumChunkSize;
    if (minimum === undefined || !cryptoFactory) {
        return null;
    }
    const smallest = Math.min(bufferSizes.receiveBufferSize, bufferSizes.sendBufferSize);
    if (smallest >= minimum) {
        return null;
    }
    return `the SecurityPolicy ${cryptoFactory.securityPolicy} needs chunks of at least ${minimum} bytes: the connection gives ${smallest}`;
}

/**
 * true when the chunks of a channel with the policy of `cryptoFactory` are sealed with an
 * authenticated encryption, and not signed and then encrypted.
 */
export function usesAuthenticatedEncryption(cryptoFactory: CryptoFactory): boolean {
    return cryptoFactory.authenticatedEncryption ?? false;
}

/** true when the policy of `cryptoFactory` has the SecureChannelEnhancements. */
export function usesSecureChannelEnhancements(cryptoFactory: CryptoFactory): boolean {
    return cryptoFactory.secureChannelEnhancements ?? false;
}

/** The family of the key of an application certificate under the policy of `cryptoFactory`. */
export function getAsymmetricKeyType(cryptoFactory: CryptoFactory): "rsa" | "ec" {
    return cryptoFactory.asymmetricKeyType ?? "rsa";
}

/** The length in bytes of the nonce of an OpenSecureChannel message under the policy of `cryptoFactory`. */
export function getSecureChannelNonceLength(cryptoFactory: CryptoFactory): number {
    return cryptoFactory.secureChannelNonceLength ?? cryptoFactory.symmetricKeyLength;
}

/**
 * true when the policy of `cryptoFactory` has asymmetric encryption: it encrypts an OpenSecureChannel
 * message, and does not only sign it.
 */
export function hasAsymmetricEncryption(cryptoFactory: CryptoFactory): boolean {
    return cryptoFactory.asymmetricEncryption ?? true;
}

/** true when the policy of `cryptoFactory` has the earlier rule for the sequence numbers of the chunks. */
export function usesLegacySequenceNumbers(cryptoFactory: CryptoFactory): boolean {
    return cryptoFactory.legacySequenceNumbers ?? true;
}

// ---------------------------------------------------------------------------------------------
// a policy for a key on an elliptic curve: ECDSA signatures in the r || s form, no encryption
// with a public key (OPC 10000-6, 6.8.1)
// ---------------------------------------------------------------------------------------------
const ecdsaNodeHash: Record<string, string> = { "SHA-256": "sha256", "SHA-384": "sha384" };
const ecdsaSignatureLengthOfCurve: Record<string, number> = {
    prime256v1: 64,
    secp384r1: 96,
    brainpoolP256r1: 64,
    brainpoolP384r1: 96
};

/** The public key of the leaf of a certificate chain, when it is on one of the curves of the policy. */
function ecPublicKeyOfCertificate(self: CryptoFactory, certificate: Certificate): { key: KeyObject; namedCurve: string } | null {
    try {
        const key = new X509Certificate(split_der(certificate)[0]).publicKey;
        const namedCurve = key.asymmetricKeyType === "ec" ? key.asymmetricKeyDetails?.namedCurve : undefined;
        if (!namedCurve || !self.certificateCurves?.includes(namedCurve) || !ecdsaSignatureLengthOfCurve[namedCurve]) {
            return null;
        }
        return { key, namedCurve };
    } catch {
        return null;
    }
}

function ecdsaVerifyWith(self: CryptoFactory, buffer: Buffer, signature: Signature, certificate: Certificate): boolean {
    const publicKey = ecPublicKeyOfCertificate(self, certificate);
    if (!publicKey || !self.ecdsaSignParams) {
        return false;
    }
    return verifyEcdsaSignature(buffer, signature, publicKey.key, self.ecdsaSignParams);
}

/**
 * The ECDSA form of {@link asymmetricVerifyChunk}: the signature has the length of the curve of the sender.
 * A factory of a policy for a key on an elliptic curve uses it as its `asymmetricVerifyChunk`.
 *
 * @unstable The shape of this symbol can change in any release: it is an Unstable API of
 * EXPERIMENTAL.md. It is on when you use it, there is no switch and it logs no warning.
 */
export function ecdsaVerifyChunk(
    self: CryptoFactory,
    chunk: Buffer,
    certificate: Certificate
): { signatureIsOK: boolean; signatureLength: number } {
    const publicKey = ecPublicKeyOfCertificate(self, certificate);
    if (!publicKey || !self.ecdsaSignParams) {
        return { signatureIsOK: false, signatureLength: 0 };
    }
    const signatureLength = ecdsaSignatureLengthOfCurve[publicKey.namedCurve];
    if (chunk.length <= signatureLength) {
        return { signatureIsOK: false, signatureLength: 0 };
    }
    const blockToVerify = chunk.subarray(0, chunk.length - signatureLength);
    const signature = chunk.subarray(chunk.length - signatureLength);
    const signatureIsOK = verifyEcdsaSignature(blockToVerify, signature, publicKey.key, self.ecdsaSignParams);
    return { signatureIsOK, signatureLength };
}

/** Sign with the hash and the curves of `self`: the factory that the function is called on. */
function ecdsaSignWith(self: CryptoFactory, buffer: Buffer, privateKey: PrivateKey): Buffer {
    const hash = self.ecdsaSignParams?.hash;
    const curves = self.certificateCurves;
    if (!hash || !curves) {
        throw new Error(`Internal Error: the policy ${self.securityPolicy} does not declare ecdsaSignParams and certificateCurves`);
    }
    const hidden = privateKey.hidden as unknown as KeyObject | string;
    const key = typeof hidden === "string" ? createPrivateKey(hidden) : hidden;
    const namedCurve = key.asymmetricKeyType === "ec" ? key.asymmetricKeyDetails?.namedCurve : undefined;
    if (!namedCurve || !curves.includes(namedCurve)) {
        throw new Error(`the policy ${self.securityPolicy} signs with a private key on ${curves.join(", ")}`);
    }
    return signWithNodeCrypto(ecdsaNodeHash[hash], buffer, { key, dsaEncoding: "ieee-p1363" });
}

/**
 * Sign with ECDSA, with the hash and the curves of the factory that the function is called on. A factory
 * of a policy for a key on an elliptic curve uses it as its `asymmetricSign`: call it as
 * `cryptoFactory.asymmetricSign(...)`. The signature is in the r || s form.
 *
 * @unstable The shape of this symbol can change in any release: it is an Unstable API of
 * EXPERIMENTAL.md. It is on when you use it, there is no switch and it logs no warning.
 */
export function ecdsaSign(this: CryptoFactory, buffer: Buffer, privateKey: PrivateKey): Buffer {
    return ecdsaSignWith(this, buffer, privateKey);
}

/**
 * Verify an ECDSA signature in the r || s form, with the hash and the curves of the factory that the
 * function is called on. A factory of a policy for a key on an elliptic curve uses it as its
 * `asymmetricVerify`: call it as `cryptoFactory.asymmetricVerify(...)`.
 *
 * @unstable The shape of this symbol can change in any release: it is an Unstable API of
 * EXPERIMENTAL.md. It is on when you use it, there is no switch and it logs no warning.
 */
export function ecdsaVerify(this: CryptoFactory, buffer: Buffer, signature: Signature, certificate: Certificate): boolean {
    return ecdsaVerifyWith(this, buffer, signature, certificate);
}

/**
 * Throws: the policy has no asymmetric encryption. A factory of a policy with no asymmetric encryption
 * uses it as its `asymmetricEncrypt` and its `asymmetricDecrypt`. The text names the policy of the
 * factory that the function is called on.
 *
 * @unstable The shape of this symbol can change in any release: it is an Unstable API of
 * EXPERIMENTAL.md. It is on when you use it, there is no switch and it logs no warning.
 */
export function noAsymmetricEncryption(this: CryptoFactory): never {
    throw new Error(`the policy ${this.securityPolicy} has no asymmetric encryption`);
}

function refuseAsymmetricEncryption(securityPolicy: SecurityPolicy): () => never {
    return () => {
        throw new Error(`the policy ${securityPolicy} has no asymmetric encryption`);
    };
}

const factoryBasic128Rsa15: CryptoFactory = {
    derivedEncryptionKeyLength: 16,
    derivedSignatureKeyLength: 16,
    encryptingBlockSize: 16,
    securityPolicy: SecurityPolicy.Basic128Rsa15,
    securityLevel: 2,
    obsolete: true,
    asymmetricKeyType: "rsa",
    asymmetricEncryption: true,
    signatureLength: 20,
    symmetricKeyLength: 16,

    maximumAsymmetricKeyLength: 512,
    minimumAsymmetricKeyLength: 128,

    /* asymmetric signature algorithm */
    asymmetricVerifyChunk,

    asymmetricSign: RSA_PKCS1V15_SHA1_Sign,

    asymmetricVerify: RSA_PKCS1V15_SHA1_Verify,

    asymmetricSignatureAlgorithm: "http://www.w3.org/2000/09/xmldsig#rsa-sha1",

    signParams: { padding: "RSA-PKCS1-v1_5", hash: "SHA-1" },
    decryptParams: { padding: "RSA-PKCS1-v1_5" },

    /* asymmetric encryption algorithm */
    asymmetricEncrypt: RSAPKCS1V15_Encrypt,

    asymmetricDecrypt: RSAPKCS1V15_Decrypt,

    asymmetricEncryptionAlgorithm: "http://www.w3.org/2001/04/xmlenc#rsa-1_5",

    blockPaddingSize: 11,

    symmetricEncryptionAlgorithm: "aes-128-cbc",

    sha1or256: "SHA1"
};

const _Basic256: CryptoFactory = {
    securityPolicy: SecurityPolicy.Basic256,
    securityLevel: 5,
    obsolete: true,
    asymmetricKeyType: "rsa",
    asymmetricEncryption: true,

    derivedEncryptionKeyLength: 32,
    derivedSignatureKeyLength: 24,
    encryptingBlockSize: 16,
    signatureLength: 20,
    symmetricKeyLength: 32,

    maximumAsymmetricKeyLength: 512,
    minimumAsymmetricKeyLength: 128,

    asymmetricVerifyChunk,

    asymmetricSign: RSA_PKCS1_OAEP_SHA1_Sign,

    asymmetricVerify: RSA_PKCS1_OAEP_SHA1_Verify,

    asymmetricSignatureAlgorithm: "http://www.w3.org/2000/09/xmldsig#rsa-sha1",

    signParams: { padding: "RSA-PKCS1-v1_5", hash: "SHA-1" },
    decryptParams: { padding: "RSA-OAEP", oaepHash: "SHA-1" },

    /* asymmetric encryption algorithm */
    asymmetricEncrypt: RSAOAEP_Encrypt,

    asymmetricDecrypt: RSAOAEP_Decrypt,

    asymmetricEncryptionAlgorithm: "http://www.w3.org/2001/04/xmlenc#rsa-oaep",

    blockPaddingSize: 42,

    // "aes-256-cbc"
    symmetricEncryptionAlgorithm: "aes-256-cbc",

    sha1or256: "SHA1"
};

const _Basic256Sha256: CryptoFactory = {
    securityPolicy: SecurityPolicy.Basic256Sha256,
    securityLevel: 8,
    asymmetricKeyType: "rsa",
    asymmetricEncryption: true,

    derivedEncryptionKeyLength: 32,
    derivedSignatureKeyLength: 32,
    encryptingBlockSize: 16,
    signatureLength: 32,
    symmetricKeyLength: 32,

    maximumAsymmetricKeyLength: 4096,
    minimumAsymmetricKeyLength: 2048,

    asymmetricVerifyChunk,

    asymmetricSign: RSA_PKCS1V15_SHA256_Sign,

    asymmetricVerify: RSA_PKCS1_OAEP_SHA256_Verify,

    asymmetricSignatureAlgorithm: "http://www.w3.org/2001/04/xmldsig-more#rsa-sha256",

    signParams: { padding: "RSA-PKCS1-v1_5", hash: "SHA-256" },
    decryptParams: { padding: "RSA-OAEP", oaepHash: "SHA-1" },

    /* asymmetric encryption algorithm */
    asymmetricEncrypt: RSAOAEP_Encrypt,

    asymmetricDecrypt: RSAOAEP_Decrypt,

    asymmetricEncryptionAlgorithm: "http://www.w3.org/2001/04/xmlenc#rsa-oaep",

    blockPaddingSize: 42,

    // "aes-256-cbc"
    symmetricEncryptionAlgorithm: "aes-256-cbc",

    sha1or256: "SHA256"
};

const _Aes128_Sha256_RsaOaep: CryptoFactory = {
    securityPolicy: SecurityPolicy.Aes128_Sha256_RsaOaep,
    securityLevel: 7,
    asymmetricKeyType: "rsa",
    asymmetricEncryption: true,

    derivedEncryptionKeyLength: 16,
    derivedSignatureKeyLength: 32,
    encryptingBlockSize: 16,

    signatureLength: 32,
    symmetricKeyLength: 32,

    maximumAsymmetricKeyLength: 4096,
    minimumAsymmetricKeyLength: 2048,

    asymmetricVerifyChunk,

    asymmetricSign: RSA_PKCS1V15_SHA256_Sign,

    asymmetricVerify: RSA_PKCS1_OAEP_SHA256_Verify,

    asymmetricSignatureAlgorithm: "http://www.w3.org/2001/04/xmldsig-more#rsa-sha256",

    signParams: { padding: "RSA-PKCS1-v1_5", hash: "SHA-256" },
    decryptParams: { padding: "RSA-OAEP", oaepHash: "SHA-1" },

    /* asymmetric encryption algorithm */
    asymmetricEncrypt: RSAOAEP_Encrypt,

    asymmetricDecrypt: RSAOAEP_Decrypt,

    asymmetricEncryptionAlgorithm: "http://www.w3.org/2001/04/xmlenc#rsa-oaep",

    blockPaddingSize: 42,

    // "aes-128-cbc" : 128 bits : 16 bytes
    symmetricEncryptionAlgorithm: "aes-128-cbc",

    sha1or256: "SHA256"
};

const _Aes256_Sha256_RsaPss: CryptoFactory = {
    securityPolicy: SecurityPolicy.Aes256_Sha256_RsaPss,
    securityLevel: 9,
    asymmetricKeyType: "rsa",
    asymmetricEncryption: true,
    derivedEncryptionKeyLength: 32,
    derivedSignatureKeyLength: 32,
    encryptingBlockSize: 16,
    signatureLength: 32,
    symmetricKeyLength: 32,

    maximumAsymmetricKeyLength: 4096,
    minimumAsymmetricKeyLength: 2048,

    asymmetricVerifyChunk,

    asymmetricSign: RSA_PSS_SHA2_256_Sign,

    asymmetricVerify: RSA_PSS_SHA2_256_Verify,

    asymmetricSignatureAlgorithm: "http://opcfoundation.org/UA/security/rsa-pss-sha2-256",

    signParams: { padding: "RSA-PSS", hash: "SHA-256" },
    decryptParams: { padding: "RSA-OAEP", oaepHash: "SHA-256" },

    /* asymmetric encryption algorithm */
    asymmetricEncrypt: RSA_OAEP_SHA2_256_Encrypt,

    asymmetricDecrypt: RSA_OAEP_SHA2_256_Decrypt,

    asymmetricEncryptionAlgorithm: "http://opcfoundation.org/UA/security/rsa-oaep-sha2-256",

    blockPaddingSize: 66,

    // "aes-256-cbc"
    symmetricEncryptionAlgorithm: "aes-256-cbc",

    sha1or256: "SHA256"
};

/**
 * The SecurityPolicies for an application whose private key is on an elliptic curve. The
 * OpenSecureChannel message is signed with ECDSA, and the keys of the channel come from two
 * ephemeral keys, with ECDH and HKDF.
 *
 * Experimental: off by default, and the API can change. A SecureChannel uses one of them only
 * when it is asked for by name, and a warning is logged one time for each process. See
 * EXPERIMENTAL.md for what the status means, and SECURITY.md for how a report is handled.
 *
 * The client and server channel layers open a SecureChannel with these policies. An
 * `OPCUAServer` offers an endpoint for one of them when its option `securityPolicies` names it,
 * with sessions, and user name and user certificate tokens.
 *
 * The package node-opcua-security-ecc defines these policies: import it in the application. The
 * package node-opcua imports it.
 *
 * @experimental
 */
export const eccSecurityPolicies: readonly SecurityPolicy[] = [
    SecurityPolicy.ECC_nistP256,
    SecurityPolicy.ECC_nistP256_AesGcm,
    SecurityPolicy.ECC_nistP256_ChaChaPoly,
    SecurityPolicy.ECC_nistP384_AesGcm,
    SecurityPolicy.ECC_nistP384_ChaChaPoly
];

/**
 * The policies of the SecurityPolicy enum that this package does not define: a package of
 * node-opcua defines each of them when the application imports it. The value is the name of
 * that package.
 */
const policyPackages: Readonly<Partial<Record<SecurityPolicy, string>>> = Object.freeze({
    [SecurityPolicy.ECC_nistP256]: "node-opcua-security-ecc",
    [SecurityPolicy.ECC_nistP256_AesGcm]: "node-opcua-security-ecc",
    [SecurityPolicy.ECC_nistP256_ChaChaPoly]: "node-opcua-security-ecc",
    [SecurityPolicy.ECC_nistP384_AesGcm]: "node-opcua-security-ecc",
    [SecurityPolicy.ECC_nistP384_ChaChaPoly]: "node-opcua-security-ecc"
});

/**
 * The name of the package of node-opcua that defines the policy, for a policy of the
 * SecurityPolicy enum that has no CryptoFactory in this package. Undefined for any other policy.
 * @internal
 */
export function getPolicyPackage(securityPolicy: string): string | undefined {
    if (!Object.hasOwn(policyPackages, securityPolicy) || builtInCryptoFactory(securityPolicy as SecurityPolicy) !== undefined) {
        return undefined;
    }
    return policyPackages[securityPolicy as SecurityPolicy];
}

function policyNeedsPackageMessage(securityPolicy: SecurityPolicy, packageName: string): string {
    return `the SecurityPolicy ${securityPolicy} needs the package ${packageName}: import it in your application`;
}

const experimentalReported = new Set<string>();
/**
 * Log the message `cryptoFactory.experimental` one time for each distinct message in the
 * process. It does nothing for a factory with no such message.
 * @internal
 */
export function reportSecurityPolicyIsExperimental(cryptoFactory: CryptoFactory): void {
    const message = cryptoFactory.experimental;
    if (!message || experimentalReported.has(message)) {
        return;
    }
    experimentalReported.add(message);
    warningLog(message);
}

/**
 * Log, one time for each process, that a SecureChannel of a policy for a key on an elliptic
 * curve is experimental.
 * @internal
 */
export function reportEccSecurityPolicyIsExperimental(): void {
    const cryptoFactory = lookupCryptoFactory(SecurityPolicy.ECC_nistP256);
    if (cryptoFactory) {
        reportSecurityPolicyIsExperimental(cryptoFactory);
    }
}

/** The CryptoFactory that this package gives for the policy: undefined for a policy that it does not define. */
function builtInCryptoFactory(securityPolicy: SecurityPolicy): CryptoFactory | null | undefined {
    switch (securityPolicy) {
        case SecurityPolicy.None:
            return null;
        case SecurityPolicy.Basic128Rsa15:
            return factoryBasic128Rsa15;
        case SecurityPolicy.Basic256:
            return _Basic256;
        case SecurityPolicy.Basic256Sha256:
            return _Basic256Sha256;
        case SecurityPolicy.Aes128_Sha256_RsaOaep:
            return _Aes128_Sha256_RsaOaep;
        case SecurityPolicy.Aes256_Sha256_RsaPss:
            return _Aes256_Sha256_RsaPss;
        default:
            return undefined;
    }
}

function lookupCryptoFactory(securityPolicy: SecurityPolicy): CryptoFactory | null | undefined {
    const cryptoFactory = builtInCryptoFactory(securityPolicy);
    return cryptoFactory !== undefined ? cryptoFactory : findSecurityPolicyDefinition(securityPolicy)?.cryptoFactory;
}

export function getCryptoFactory(securityPolicy: SecurityPolicy): CryptoFactory | null {
    const cryptoFactory = lookupCryptoFactory(securityPolicy);
    if (cryptoFactory === undefined) {
        const packageName = getPolicyPackage(securityPolicy);
        if (packageName) {
            errorLog(policyNeedsPackageMessage(securityPolicy, packageName));
        } else {
            errorLog(" Security policy ", securityPolicy, "is not supported");
        }
        return null;
    }
    return cryptoFactory;
}

/**
 * The `securityLevel` of the CryptoFactory of the policy: a core policy or a defined policy. It is
 * undefined for a policy that is not known and for a policy whose factory does not give one. It logs nothing.
 *
 * @unstable The shape of this symbol can change in any release: it is an Unstable API of
 * EXPERIMENTAL.md. It is on when you use it, there is no switch and it logs no warning.
 */
export function getSecurityPolicyLevel(securityPolicy: SecurityPolicy | string | null | undefined): number | undefined {
    if (!securityPolicy || securityPolicy === SecurityPolicy.Invalid || securityPolicy === SecurityPolicy.None) {
        return undefined;
    }
    return lookupCryptoFactory(securityPolicy as SecurityPolicy)?.securityLevel;
}

/**
 * The family of the key that the policy needs: "rsa" or "ec", and null for the policy None,
 * the policy Invalid, or a policy that is not known or has no CryptoFactory.
 *
 * @unstable The shape of this symbol can change in any release: it is an Unstable API of
 * EXPERIMENTAL.md. It is on when you use it, there is no switch and it logs no warning.
 */
export function getSecurityPolicyKeyType(securityPolicy: SecurityPolicy): "rsa" | "ec" | null {
    if (securityPolicy === SecurityPolicy.Invalid || securityPolicy === SecurityPolicy.None) {
        return null;
    }
    const cryptoFactory = lookupCryptoFactory(securityPolicy);
    return cryptoFactory ? getAsymmetricKeyType(cryptoFactory) : null;
}

/**
 * Throws when the runtime cannot run the policy: the message gives the reason
 * (see {@link CryptoFactory.isAvailable}). It also throws for a policy that a package of node-opcua
 * defines, when the application did not import that package: the message names the package. It
 * does nothing for the policy None and for a policy with no such check.
 *
 * @unstable The shape of this symbol can change in any release: it is an Unstable API of
 * EXPERIMENTAL.md. It is on when you use it, there is no switch and it logs no warning.
 */
export function assertSecurityPolicyIsAvailable(securityPolicy: SecurityPolicy): void {
    if (securityPolicy === SecurityPolicy.Invalid || securityPolicy === SecurityPolicy.None) {
        return;
    }
    const cryptoFactory = lookupCryptoFactory(securityPolicy);
    const packageName = getPolicyPackage(securityPolicy);
    if (cryptoFactory === undefined && packageName) {
        throw new Error(policyNeedsPackageMessage(securityPolicy, packageName));
    }
    const reason = cryptoFactory?.isAvailable?.();
    if (reason) {
        throw new Error(`the SecurityPolicy ${securityPolicy} is not available: ${reason}`);
    }
}

/**
 * @deprecated prefer {@link computeSignatureAsync}: it accepts either a raw
 * `PrivateKey` (byte-identical result) or an opaque `IKeyOperations`
 * (HSM/KMS-held key). This synchronous form requires raw key material and
 * is a removal candidate for the next major.
 */
export function computeSignature(
    senderCertificate: Buffer | null,
    senderNonce: Nonce | null,
    receiverPrivateKey: PrivateKey | null,
    securityPolicy: SecurityPolicy
): SignatureData | undefined {
    if (!senderNonce || !senderCertificate || senderCertificate.length === 0 || !receiverPrivateKey) {
        return undefined;
    }

    // Verify that senderCertificate is not a chain
    const chain = split_der(senderCertificate);

    const cryptoFactory = getCryptoFactory(securityPolicy);
    if (!cryptoFactory) {
        return undefined;
    }

    // This parameter is calculated by appending the clientNonce to the clientCertificate
    const dataToSign = Buffer.concat([chain[0], senderNonce]);

    // ... and signing the resulting sequence of bytes.
    const signature = cryptoFactory.asymmetricSign(dataToSign, receiverPrivateKey);

    if (getAsymmetricKeyType(cryptoFactory) === "ec") {
        // the algorithm is null for these policies (OPC 10000-4 §7.36)
        return new SignatureData({ signature });
    }
    return new SignatureData({
        // A string containing the URI of the algorithm.
        // The URI string values are defined as part of the security profiles specified in Part 7.
        // (The SignatureAlgorithm shall be the AsymmetricSignatureAlgorithm specified in the
        // SecurityPolicy for the Endpoint)
        // for instance "http://www.w3.org/2000/09/xmldsig#rsa-sha1"
        algorithm: cryptoFactory.asymmetricSignatureAlgorithm,
        // This is a signature generated with the private key associated with a Certificate
        signature
    });
}

/**
 * Which part of a certificate chain a legacy application signature covers
 * (OPC 10000-4 §6.1.8): the leaf certificate, or the whole chain as given.
 */
export type SignedCertificatePart = "leaf" | "chain";

/** {@link CryptoFactory.signParams}, or a clear error for a custom factory that predates it. */
export function getSignParams(cryptoFactory: CryptoFactory): AsymmetricSignParams {
    if (!cryptoFactory.signParams) {
        throw new Error(
            `the CryptoFactory for ${cryptoFactory.securityPolicy} does not declare signParams:` +
                " a custom factory must add them before it can be used with an opaque (IKeyOperations) key"
        );
    }
    return cryptoFactory.signParams;
}

/** {@link CryptoFactory.decryptParams}, or a clear error for a custom factory that predates it. */
export function getDecryptParams(cryptoFactory: CryptoFactory): AsymmetricDecryptParams {
    if (!cryptoFactory.decryptParams) {
        throw new Error(
            `the CryptoFactory for ${cryptoFactory.securityPolicy} does not declare decryptParams:` +
                " a custom factory must add them before it can be used with an opaque (IKeyOperations) key"
        );
    }
    return cryptoFactory.decryptParams;
}

/**
 * {@link computeSignature}, but through an opaque key: accepts either a raw
 * {@link PrivateKey} (wrapped locally, byte-identical result) or an
 * {@link IKeyOperations} whose key may live in an HSM/KMS. This is the
 * choke point every application-level signature goes through — the
 * client's ActivateSession signature, the server's CreateSession signature,
 * and the X509 user-token signature.
 *
 * `signedCertificate` picks what is signed when `senderCertificate` is a chain:
 * its leaf (the default, what OPC 10000-4 §6.1.8 recommends) or the whole
 * chain as given, the legacy calculation some deployed applications still use.
 *
 * With a policy for a key on an elliptic curve the signature is an ECDSA
 * signature, the key is a key on a curve of the policy, and the algorithm of
 * the SignatureData is null (OPC 10000-4 §7.36).
 */
export async function computeSignatureAsync(
    senderCertificate: Buffer | null,
    senderNonce: Nonce | null,
    receiverKey: PrivateKey | IKeyOperations | IEcKeyOperations | null,
    securityPolicy: SecurityPolicy,
    signedCertificate: SignedCertificatePart = "leaf"
): Promise<SignatureData | undefined> {
    if (!senderNonce || !senderCertificate || senderCertificate.length === 0 || !receiverKey) {
        return undefined;
    }

    const cryptoFactory = getCryptoFactory(securityPolicy);
    if (!cryptoFactory) {
        return undefined;
    }

    // This parameter is calculated by appending the clientNonce to the clientCertificate
    const signedBytes = signedCertificate === "chain" ? senderCertificate : split_der(senderCertificate)[0];
    const dataToSign = Buffer.concat([signedBytes, senderNonce]);

    if (getAsymmetricKeyType(cryptoFactory) === "ec") {
        return new SignatureData({ signature: await ecdsaSignWithKey(cryptoFactory, dataToSign, receiverKey) });
    }
    if (isEcKeyOperations(receiverKey) || (!isKeyOperations(receiverKey) && isPrivateKeyOnCurve(receiverKey))) {
        throw new Error(`the policy ${securityPolicy} signs with an RSA key, and the key is on an elliptic curve`);
    }
    const keyOperations = isKeyOperations(receiverKey) ? receiverKey : keyOperationsFromPrivateKey(receiverKey);
    const signature = await keyOperations.sign(dataToSign, getSignParams(cryptoFactory));

    return new SignatureData({
        algorithm: cryptoFactory.asymmetricSignatureAlgorithm,
        signature
    });
}

function isPrivateKeyOnCurve(privateKey: PrivateKey): boolean {
    try {
        ecKeyOperationsFromPrivateKey(privateKey);
        return true;
    } catch {
        return false;
    }
}

/** An ECDSA signature of a policy for a key on an elliptic curve, with a key on a curve of that policy. */
async function ecdsaSignWithKey(
    cryptoFactory: CryptoFactory,
    dataToSign: Buffer,
    key: PrivateKey | IKeyOperations | IEcKeyOperations
): Promise<Buffer> {
    const securityPolicy = cryptoFactory.securityPolicy;
    const ecdsaSignParams = cryptoFactory.ecdsaSignParams;
    if (!ecdsaSignParams) {
        throw new Error(`Internal Error: the policy ${securityPolicy} does not declare ecdsaSignParams`);
    }
    let keyOperations: IEcKeyOperations | null = null;
    if (isEcKeyOperations(key)) {
        keyOperations = key;
    } else if (!isKeyOperations(key)) {
        try {
            keyOperations = ecKeyOperationsFromPrivateKey(key);
        } catch {
            // not a key on an elliptic curve
        }
    }
    if (!keyOperations) {
        throw new Error(`the policy ${securityPolicy} signs with a private key on an elliptic curve`);
    }
    const { namedCurve } = await keyOperations.getKeyMetadata();
    if (!cryptoFactory.certificateCurves?.includes(namedCurve)) {
        throw new Error(
            `the private key is on the curve ${namedCurve}, and the policy ${securityPolicy} takes a key on ${cryptoFactory.certificateCurves?.join(", ")}`
        );
    }
    return await keyOperations.sign(dataToSign, ecdsaSignParams);
}

/**
 * An ECDSA signature with the algorithm of a policy for a key on an elliptic curve: `r || s`.
 * It throws when the key is not on a curve of the policy.
 * @internal node-opcua plumbing: may change in a minor release.
 */
export async function signWithKeyOnCurve(
    cryptoFactory: CryptoFactory,
    dataToSign: Buffer,
    key: PrivateKey | IKeyOperations | IEcKeyOperations
): Promise<Buffer> {
    return await ecdsaSignWithKey(cryptoFactory, dataToSign, key);
}

/**
 * The length in bytes of an ECDSA signature made with the key of `certificate`, or null when
 * that key is not on a curve of the policy.
 * @internal node-opcua plumbing: may change in a minor release.
 */
export function ecdsaSignatureLengthOfCertificate(cryptoFactory: CryptoFactory, certificate: Certificate): number | null {
    const publicKey = ecPublicKeyOfCertificate(cryptoFactory, certificate);
    return publicKey ? ecdsaSignatureLengthOfCurve[publicKey.namedCurve] : null;
}

/**
 * The length in bytes of an ECDSA signature made with `key`. It throws when the key is not on a
 * curve of the policy.
 * @internal node-opcua plumbing: may change in a minor release.
 */
export async function ecdsaSignatureLengthOfKey(
    cryptoFactory: CryptoFactory,
    key: PrivateKey | IKeyOperations | IEcKeyOperations
): Promise<number> {
    const keyOperations = isEcKeyOperations(key) ? key : isKeyOperations(key) ? null : ecKeyOperationsFromPrivateKey(key);
    const namedCurve = keyOperations ? (await keyOperations.getKeyMetadata()).namedCurve : undefined;
    if (!namedCurve || !cryptoFactory.certificateCurves?.includes(namedCurve) || !ecdsaSignatureLengthOfCurve[namedCurve]) {
        throw new Error(`the policy ${cryptoFactory.securityPolicy} signs with a private key on an elliptic curve of the policy`);
    }
    return ecdsaSignatureLengthOfCurve[namedCurve];
}

/**
 * Asymmetric decryption through an opaque key: the ops-based twin of
 * `cryptoFactory.asymmetricDecrypt`. The cipher block size comes from the
 * provider's declared metadata; blocks are decrypted concurrently and
 * reassembled in order.
 *
 * Unlike `privateDecrypt_native`, a block that fails to decrypt REJECTS
 * rather than degrading into garbage bytes — callers that rely on the
 * legacy swallow-and-fail-later behavior (the anti-oracle property of the
 * password / OPN paths) must catch and degrade themselves, uniformly for
 * local and remote keys.
 */
export async function asymmetricDecryptWithKeyOps(
    cryptoFactory: CryptoFactory,
    buffer: Buffer,
    keyOperations: IKeyOperations
): Promise<Buffer> {
    assertHasAsymmetricEncryption(cryptoFactory);
    const { modulusLength } = await keyOperations.getKeyMetadata();
    return await decryptLong(keyOperations, buffer, getDecryptParams(cryptoFactory), modulusLength);
}

/** Synchronous {@link asymmetricDecryptWithKeyOps}; requires the provider's sync fast path. */
export function asymmetricDecryptWithKeyOpsSync(
    cryptoFactory: CryptoFactory,
    buffer: Buffer,
    keyOperations: IKeyOperations
): Buffer {
    if (typeof keyOperations.getKeyMetadataSync !== "function") {
        throw new Error("asymmetricDecryptWithKeyOpsSync requires a key-operations provider with a synchronous fast path");
    }
    assertHasAsymmetricEncryption(cryptoFactory);
    const { modulusLength } = keyOperations.getKeyMetadataSync();
    return decryptLongSync(keyOperations, buffer, getDecryptParams(cryptoFactory), modulusLength);
}

export function verifySignature(
    receiverCertificate: Buffer,
    receiverNonce: Buffer | undefined | null,
    signature: SignatureData,
    senderCertificate: Buffer | undefined | null,
    securityPolicy: SecurityPolicy
): boolean {
    if (securityPolicy === SecurityPolicy.None) {
        // receiverNonce should be undefined
        // senderCertificate should be undefined
        return true;
    }
    const cryptoFactory = getCryptoFactory(securityPolicy);
    if (!cryptoFactory) {
        return false;
    }
    if (!receiverNonce || !(signature.signature instanceof Buffer)) {
        // no signature provided
        return false;
    }
    if (!senderCertificate) {
        return false;
    }
    assert(signature.signature instanceof Buffer);
    const signatureBytes = signature.signature;
    const verifyOver = (signedCertificate: Buffer): boolean => {
        try {
            return cryptoFactory.asymmetricVerify(
                Buffer.concat([signedCertificate, receiverNonce]),
                signatureBytes,
                senderCertificate
            );
        } catch (e) {
            warningLog(`Error when verifying signature of certificate: ${e}`);
            return false;
        }
    };
    // Legacy signature (OPC 10000-4 §6.1.8, Table 102): receiverCertificate | receiverNonce.
    // A signer may have used the whole chain it was given rather than the leaf:
    // "for backward compatibility the calculation is first done with the leaf
    // Certificate and then with the chain passed in the parameter".
    let chain: Buffer[];
    try {
        chain = split_der(receiverCertificate);
    } catch {
        return false; // empty or malformed receiver certificate
    }
    if (chain.length === 0) {
        return false;
    }
    if (verifyOver(chain[0])) {
        return true;
    }
    return chain.length > 1 && verifyOver(receiverCertificate);
}

function assertHasAsymmetricEncryption(cryptoFactory: CryptoFactory): void {
    if (!hasAsymmetricEncryption(cryptoFactory)) {
        throw new Error(`the policy ${cryptoFactory.securityPolicy} has no asymmetric encryption`);
    }
}

/**
 * How to sign and to encrypt an OpenSecureChannel message, on the client and
 * on the server: the sizes come from the key of the sender (the signature) and
 * from the public key of the receiver (the encryption).
 *
 * `cachedKeyMetadata` is the metadata of `keyOperations`, resolved before the
 * call: it is needed when the provider has no synchronous form.
 *
 * @unstable The parameters of this function are expected to change when a
 * policy that is not for RSA keys is added. It is an Unstable API of
 * EXPERIMENTAL.md: it is on when you use it, there is no switch and it logs
 * no warning, but its shape can change in any release.
 */
export function makeOpenSecureChannelSecurityOptions(
    cryptoFactory: CryptoFactory,
    keyOperations: IKeyOperations | IEcKeyOperations,
    receiverPublicKey: PublicKey | null,
    cachedKeyMetadata: KeyMetadata | EcKeyMetadata | null,
    signing?: OpenSecureChannelSigning
): SecureMessageData {
    if (getAsymmetricKeyType(cryptoFactory) === "ec" && !hasAsymmetricEncryption(cryptoFactory)) {
        return makeSignedOnlyOpenSecureChannelSecurityOptions(cryptoFactory, keyOperations, cachedKeyMetadata, signing);
    }
    if (getAsymmetricKeyType(cryptoFactory) !== "rsa" || !hasAsymmetricEncryption(cryptoFactory)) {
        throw new Error(
            `Internal Error: the OpenSecureChannel message of the policy ${cryptoFactory.securityPolicy} is not implemented`
        );
    }
    if (isEcKeyOperations(keyOperations) || !receiverPublicKey) {
        throw new Error(
            `Internal Error: the policy ${cryptoFactory.securityPolicy} needs the operations of an RSA key and the public key of the receiver`
        );
    }
    const signParams = getSignParams(cryptoFactory);
    const keyLength = rsaLengthPublicKey(receiverPublicKey);

    const signSync = keyOperations.signSync;
    const getKeyMetadataSync = keyOperations.getKeyMetadataSync;
    const hasSyncFastPath = typeof signSync === "function" && typeof getKeyMetadataSync === "function";

    // for RSA the modulus length IS the signature length, under both paddings
    const keyMetadata = hasSyncFastPath ? getKeyMetadataSync.call(keyOperations) : (cachedKeyMetadata as KeyMetadata | null);
    /* c8 ignore start */
    if (!keyMetadata) {
        // the caller resolves the metadata of an asynchronous-only provider before it builds an OPN message
        throw new Error("Internal Error: key metadata not resolved yet for the asynchronous key-operations provider");
    }
    /* c8 ignore stop */
    const signatureLength = keyMetadata.modulusLength;

    return {
        // for signing — asynchronously, when the key is held by a remote (HSM/KMS) provider
        signatureLength,
        ...(hasSyncFastPath
            ? { signBufferFunc: (chunk: Buffer) => signSync.call(keyOperations, chunk, signParams) }
            : { signBufferAsyncFunc: (chunk: Buffer) => keyOperations.sign(chunk, signParams) }),
        // for encrypting
        cipherBlockSize: keyLength,
        plainBlockSize: keyLength - cryptoFactory.blockPaddingSize,
        encryptBufferFunc: (chunk) => cryptoFactory.asymmetricEncrypt(chunk, receiverPublicKey)
    };
}

/**
 * What a policy with SecureChannelEnhancements changes in the signature of an OpenSecureChannel
 * message (OPC 10000-6, 6.7.5).
 *
 * @unstable The shape of this symbol can change in any release: it is an Unstable API of
 * EXPERIMENTAL.md. It is on when you use it, there is no switch and it logs no warning.
 */
export interface OpenSecureChannelSigning {
    /**
     * Bytes that are signed after the bytes of the chunk, and are not sent: the signature of the first
     * OpenSecureChannel request, for the first response.
     */
    signedSuffix?: Buffer;
    /** Called with each signature that is made, before the chunk is sent. */
    onSignature?: (signature: Buffer) => void;
}

/**
 * The options of an OpenSecureChannel message of a policy with no asymmetric encryption: the
 * message is signed with ECDSA and it is not encrypted, whatever the security mode
 * (OPC 10000-6, 6.8.1).
 */
function makeSignedOnlyOpenSecureChannelSecurityOptions(
    cryptoFactory: CryptoFactory,
    keyOperations: IKeyOperations | IEcKeyOperations,
    cachedKeyMetadata: KeyMetadata | EcKeyMetadata | null,
    signing?: OpenSecureChannelSigning
): SecureMessageData {
    const securityPolicy = cryptoFactory.securityPolicy;
    const ecdsaSignParams = cryptoFactory.ecdsaSignParams;
    if (!ecdsaSignParams) {
        throw new Error(`Internal Error: the policy ${securityPolicy} does not declare ecdsaSignParams`);
    }
    if (!isEcKeyOperations(keyOperations)) {
        throw new Error(`Internal Error: the policy ${securityPolicy} needs the operations of a key on an elliptic curve`);
    }
    const signSync = keyOperations.signSync;
    const getKeyMetadataSync = keyOperations.getKeyMetadataSync;
    const hasSyncFastPath = typeof signSync === "function" && typeof getKeyMetadataSync === "function";

    const keyMetadata = hasSyncFastPath ? getKeyMetadataSync.call(keyOperations) : cachedKeyMetadata;
    if (keyMetadata?.keyType !== "EC") {
        // the caller resolves the metadata of an asynchronous-only provider before it builds an OPN message
        throw new Error("Internal Error: key metadata not resolved yet for the asynchronous key-operations provider");
    }
    if (!cryptoFactory.certificateCurves?.includes(keyMetadata.namedCurve)) {
        throw new Error(
            `the private key is on the curve ${keyMetadata.namedCurve}, and the policy ${securityPolicy} takes a key on ${cryptoFactory.certificateCurves?.join(", ")}`
        );
    }
    const refuseToEncrypt = refuseAsymmetricEncryption(securityPolicy);
    const suffix = signing?.signedSuffix;
    const onSignature = signing?.onSignature;
    const toSign = (chunk: Buffer): Buffer => (suffix ? Buffer.concat([chunk, suffix]) : chunk);
    return {
        signatureLength: keyMetadata.signatureLength,
        ...(hasSyncFastPath
            ? {
                  signBufferFunc: (chunk: Buffer) => {
                      const signature = signSync.call(keyOperations, toSign(chunk), ecdsaSignParams);
                      onSignature?.(signature);
                      return signature;
                  }
              }
            : {
                  signBufferAsyncFunc: async (chunk: Buffer) => {
                      const signature = await keyOperations.sign(toSign(chunk), ecdsaSignParams);
                      onSignature?.(signature);
                      return signature;
                  }
              }),
        // no encryption and no padding
        signOnly: true,
        cipherBlockSize: 0,
        plainBlockSize: 0,
        encryptBufferFunc: refuseToEncrypt
    };
}

export interface SecureMessageData {
    // for encrypting
    cipherBlockSize: number;
    encryptBufferFunc: EncryptBufferFunc;
    plainBlockSize: number;
    /**
     * true for a message that is signed and not encrypted whatever the security mode: the
     * OpenSecureChannel message of a policy with no asymmetric encryption. The block sizes are 0.
     */
    signOnly?: boolean;

    // for signing: exactly one of the two — the async form when the key
    // lives in a remote (HSM/KMS) provider without a synchronous fast path
    signBufferFunc?: SignBufferFunc;
    signBufferAsyncFunc?: SignBufferAsyncFunc;
    signatureLength: number;
    /**
     * for a message of a policy with authenticated encryption: seals a whole chunk in one step, in
     * place (the encryption and the tag, which is written in the last `signatureLength` bytes). It
     * replaces the signing and the encryption functions, and the block sizes are 0.
     * @unstable The shape of this symbol can change in any release: it is an Unstable API of
     * EXPERIMENTAL.md. It is on when you use it, there is no switch and it logs no warning.
     */
    sealBufferFunc?: SealChunkFunc;
}
/**
 * the signing and encryption functions of a token's derived keys, made once per keys: a
 * SecureChunkWriter recognises the token of the next message by them
 */
const symmetricFunctions = new WeakMap<
    DerivedKeys,
    { signBufferFunc: SignBufferFunc; encryptBufferFunc: EncryptBufferFunc; sealSign?: SealChunkFunc; sealEncrypt?: SealChunkFunc }
>();

export function getOptionsForSymmetricSignAndEncrypt(
    securityMode: MessageSecurityMode,
    derivedKeys: DerivedKeys
): SecureMessageData {
    assert(securityMode !== MessageSecurityMode.None && securityMode !== MessageSecurityMode.Invalid);
    let functions = symmetricFunctions.get(derivedKeys);
    if (!functions) {
        functions = {
            signBufferFunc: (chunk) => makeMessageChunkSignatureWithDerivedKeys(chunk, derivedKeys),
            encryptBufferFunc: (chunk) => encryptBufferWithDerivedKeys(chunk, derivedKeys)
        };
        symmetricFunctions.set(derivedKeys, functions);
    }
    if (isAuthenticatedEncryptionKeys(derivedKeys)) {
        // the chunk is sealed in one step: no padding and no signature, the tag is at the end
        const signAndEncrypt = securityMode === MessageSecurityMode.SignAndEncrypt;
        let sealBufferFunc: SealChunkFunc | undefined = signAndEncrypt ? functions.sealEncrypt : functions.sealSign;
        if (!sealBufferFunc) {
            sealBufferFunc = makeSealChunkFunc(derivedKeys, signAndEncrypt);
            if (signAndEncrypt) {
                functions.sealEncrypt = sealBufferFunc;
            } else {
                functions.sealSign = sealBufferFunc;
            }
        }
        return {
            signatureLength: derivedKeys.signatureLength,
            sealBufferFunc,
            cipherBlockSize: 0,
            plainBlockSize: 0,
            encryptBufferFunc: functions.encryptBufferFunc
        };
    }
    const options: SecureMessageData = {
        // for signing
        signatureLength: derivedKeys.signatureLength,
        signBufferFunc: functions.signBufferFunc,
        // for encrypting
        cipherBlockSize: derivedKeys.encryptingBlockSize,
        plainBlockSize: derivedKeys.encryptingBlockSize,
        encryptBufferFunc: functions.encryptBufferFunc
    };
    if (securityMode === MessageSecurityMode.Sign) {
        // we don't want to encrypt
        options.plainBlockSize = 0;
        options.cipherBlockSize = 0;
    }
    return options;
}

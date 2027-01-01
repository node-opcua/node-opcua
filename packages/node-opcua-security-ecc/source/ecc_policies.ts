/**
 * @module node-opcua-security-ecc
 *
 * The SecurityPolicies for a key on an elliptic curve (OPC 10000-7): ECC_nistP256,
 * ECC_nistP256_AesGcm and ECC_nistP256_ChaChaPoly for a key on the curve P-256, and
 * ECC_nistP384_AesGcm and ECC_nistP384_ChaChaPoly for a key on the curve P-384.
 */
import {
    definePolicy,
    ecdh,
    ecdsaSign,
    ecdsaVerify,
    ecdsaVerifyChunk,
    getDefinedPolicy,
    noAsymmetricEncryption,
    SecurityPolicy,
    type SecurityPolicyDefinition
} from "node-opcua-secure-channel";

const eccExperimentalMessage =
    "a SecureChannel with a SecurityPolicy for a key on an elliptic curve (eccSecurityPolicies, such as ECC_nistP256) is experimental: do not use it in production where security matters, see EXPERIMENTAL.md";

/** The five definitions. */
export interface EccPolicyDefinitions {
    readonly nistP256: SecurityPolicyDefinition;
    readonly nistP256AesGcm: SecurityPolicyDefinition;
    readonly nistP256ChaChaPoly: SecurityPolicyDefinition;
    readonly nistP384AesGcm: SecurityPolicyDefinition;
    readonly nistP384ChaChaPoly: SecurityPolicyDefinition;
}

// a second copy of this package in the process gives the definition that is already in the table
function defineOnce(uri: SecurityPolicy, define: () => SecurityPolicyDefinition): SecurityPolicyDefinition {
    return getDefinedPolicy(uri) ?? define();
}

/**
 * Define the five policies, one time for each process. A second call gives the same definitions.
 * @internal
 */
export function defineEccPolicies(): EccPolicyDefinitions {
    const nistP256 = defineOnce(SecurityPolicy.ECC_nistP256, () =>
        definePolicy({
            uri: SecurityPolicy.ECC_nistP256,
            cryptoFactory: {
                securityLevel: 7,
                // OPC 10000-7 replaces it with ECC_nistP256_AesGcm and ECC_nistP256_ChaChaPoly
                obsolete: true,
                experimental: eccExperimentalMessage,
                asymmetricKeyType: "ec",
                asymmetricEncryption: false,
                // the nonce is the public key of an ephemeral key on the curve: x then y
                secureChannelNonceLength: 64,
                legacySequenceNumbers: false,
                keyEstablishment: ecdh("prime256v1"),
                keyDerivationHash: "SHA-256",
                // an application certificate is on the curve of the policy
                certificateCurves: ["prime256v1"],
                ecdsaSignParams: { hash: "SHA-256" },

                derivedEncryptionKeyLength: 16,
                derivedSignatureKeyLength: 32,
                encryptingBlockSize: 16,
                signatureLength: 32,
                symmetricKeyLength: 16,

                maximumAsymmetricKeyLength: 32,
                minimumAsymmetricKeyLength: 32,

                asymmetricVerifyChunk: ecdsaVerifyChunk,

                // these functions read the factory they are called on: call them as `cryptoFactory.asymmetricSign(...)`
                asymmetricSign: ecdsaSign,
                asymmetricVerify: ecdsaVerify,

                asymmetricSignatureAlgorithm: "http://www.w3.org/2001/04/xmldsig-more#ecdsa-sha256",

                /* no asymmetric encryption */
                asymmetricEncrypt: noAsymmetricEncryption,
                asymmetricDecrypt: noAsymmetricEncryption,
                asymmetricEncryptionAlgorithm: "",

                blockPaddingSize: 0,

                // "aes-128-cbc" : 128 bits : 16 bytes
                symmetricEncryptionAlgorithm: "aes-128-cbc",

                sha1or256: "SHA256"
            }
        })
    );

    const nistP256AesGcm = defineOnce(SecurityPolicy.ECC_nistP256_AesGcm, () =>
        definePolicy({
            uri: SecurityPolicy.ECC_nistP256_AesGcm,
            extends: nistP256,
            cryptoFactory: {
                // the policy that it extends is obsolete, this one is not
                obsolete: false,
                experimental: eccExperimentalMessage,
                authenticatedEncryption: true,
                secureChannelEnhancements: true,
                certificateThumbprintHash: "sha256",

                // OPC 10000-6, 6.8.1: no key for a HMAC, an encrypting key of 16 bytes, an initialization vector of
                // 12 bytes, and a tag of 16 bytes where the signature is
                derivedEncryptionKeyLength: 16,
                derivedSignatureKeyLength: 0,
                encryptingBlockSize: 12,
                signatureLength: 16,
                symmetricKeyLength: 16,

                symmetricEncryptionAlgorithm: "aes-128-gcm"
            }
        })
    );

    const nistP256ChaChaPoly = defineOnce(SecurityPolicy.ECC_nistP256_ChaChaPoly, () =>
        definePolicy({
            uri: SecurityPolicy.ECC_nistP256_ChaChaPoly,
            extends: nistP256AesGcm,
            cryptoFactory: {
                experimental: eccExperimentalMessage,

                // OPC 10000-6, 6.8.1: no key for a HMAC, an encrypting key of 32 bytes, an initialization vector of
                // 12 bytes, and a tag of 16 bytes where the signature is
                derivedEncryptionKeyLength: 32,
                derivedSignatureKeyLength: 0,
                encryptingBlockSize: 12,
                signatureLength: 16,
                symmetricKeyLength: 32,

                // ChaCha20-Poly1305 of RFC 8439
                symmetricEncryptionAlgorithm: "chacha20-poly1305"
            }
        })
    );

    const nistP384AesGcm = defineOnce(SecurityPolicy.ECC_nistP384_AesGcm, () =>
        definePolicy({
            uri: SecurityPolicy.ECC_nistP384_AesGcm,
            extends: nistP256AesGcm,
            cryptoFactory: {
                securityLevel: 8,
                experimental: eccExperimentalMessage,

                // the public key of an ephemeral key on the curve: x then y, 48 bytes each
                secureChannelNonceLength: 96,
                keyEstablishment: ecdh("secp384r1"),
                keyDerivationHash: "SHA-384",
                certificateCurves: ["secp384r1"],
                certificateThumbprintHash: "sha384",

                ecdsaSignParams: { hash: "SHA-384" },
                asymmetricSignatureAlgorithm: "http://www.w3.org/2001/04/xmldsig-more#ecdsa-sha384",
                maximumAsymmetricKeyLength: 48,
                minimumAsymmetricKeyLength: 48,

                // an encrypting key of 32 bytes; the initialization vector and the tag are those of P-256
                derivedEncryptionKeyLength: 32,
                symmetricKeyLength: 32,
                symmetricEncryptionAlgorithm: "aes-256-gcm"
            }
        })
    );

    const nistP384ChaChaPoly = defineOnce(SecurityPolicy.ECC_nistP384_ChaChaPoly, () =>
        definePolicy({
            uri: SecurityPolicy.ECC_nistP384_ChaChaPoly,
            extends: nistP384AesGcm,
            cryptoFactory: {
                experimental: eccExperimentalMessage,
                // ChaCha20-Poly1305 of RFC 8439: the lengths are those of AES-256-GCM
                symmetricEncryptionAlgorithm: "chacha20-poly1305"
            }
        })
    );

    return Object.freeze({ nistP256, nistP256AesGcm, nistP256ChaChaPoly, nistP384AesGcm, nistP384ChaChaPoly });
}

/**
 * @module node-opcua-secure-channel
 *
 * The nonce and the keys of a SecureChannel, for the two families of policies: the nonce is random
 * bytes and the keys come from P_SHA (RSA policies), or the nonce is the public key of an
 * ephemeral key and the keys come from ECDH and HKDF (OPC 10000-6, 6.8.1).
 *
 * This module is for the two channel layers. It is not part of the API of the package.
 */
import { randomBytes } from "node:crypto";
import { getEcKeyOperationsFromProvider, type ICertificateKeyPairProvider } from "node-opcua-common";
import {
    type Certificate,
    computeEccDerivedKeys,
    type DerivedKeys,
    type EccDerivedKeys,
    EphemeralEcKey,
    type EphemeralKeyCurve,
    type IEcKeyOperations,
    makeSHA1Thumbprint,
    split_der
} from "node-opcua-crypto";
import { AsymmetricAlgorithmSecurityHeader, MessageSecurityMode } from "node-opcua-service-secure-channel";
import {
    type CryptoFactory,
    computeDerivedKeys,
    type DerivedKeys1,
    getSecureChannelNonceLength,
    usesAuthenticatedEncryption,
    usesSecureChannelEnhancements
} from "./security_policy.js";

/**
 * The keys of a channel with the input key material they come from. A policy with
 * SecureChannelEnhancements chains the material from one token to the next: the caller keeps
 * `ikm` and gives it back as `previousIkm` when the token is renewed (OPC 10000-6, 6.8.1).
 */
export interface SecureChannelKeys extends DerivedKeys1 {
    /** the input key material of these keys, absent for a policy that derives its keys from the nonces */
    ikm?: Buffer | null;
}

/** true when the keys of a channel of this policy come from a key agreement, and not from the two nonces. */
export function usesKeyAgreement(cryptoFactory: CryptoFactory): boolean {
    return !!cryptoFactory.ephemeralKeyCurve;
}

/**
 * The operations of the private key of an application, when that key is on an elliptic curve,
 * and null when it is not. The channel layer never reads the key itself: node-opcua-common
 * gives the operations. It throws the error of a provider that cannot give its key.
 */
export function ecKeyOperationsOfProvider(provider: ICertificateKeyPairProvider): IEcKeyOperations | null {
    return getEcKeyOperationsFromProvider(provider);
}

/**
 * The nonce of an OpenSecureChannel message. For a policy with a key agreement it is the public
 * key of a new ephemeral key, which the caller keeps until the nonce of the peer comes.
 */
export function makeSecureChannelNonce(cryptoFactory: CryptoFactory): { nonce: Buffer; ephemeralKey: EphemeralEcKey | null } {
    if (!usesKeyAgreement(cryptoFactory)) {
        return { nonce: randomBytes(getSecureChannelNonceLength(cryptoFactory) || 0), ephemeralKey: null };
    }
    const ephemeralKey = new EphemeralEcKey(cryptoFactory.ephemeralKeyCurve as EphemeralKeyCurve);
    return { nonce: ephemeralKey.publicKey, ephemeralKey };
}

/**
 * The keys of a channel, on the client or on the server.
 *
 * `ephemeralKey` is the one that {@link makeSecureChannelNonce} gave to this side and `peerNonce`
 * is the nonce of the other side. For a policy with a key agreement it throws when `peerNonce`
 * is not a point of the curve.
 *
 * With the security mode Sign, a policy with a key agreement derives the signing key only
 * (OPC 10000-6, 6.8.1), except a policy of authenticated encryption, which needs its encrypting
 * key and its initialization vector to make the tag: its keys are the same in both modes.
 *
 * `previousIkm` is the input key material of the keys of the token that is renewed, for a policy with
 * SecureChannelEnhancements: the new keys come from the exclusive or of the new shared secret and it.
 */
export function computeSecureChannelKeys(
    cryptoFactory: CryptoFactory,
    securityMode: MessageSecurityMode,
    ephemeralKey: EphemeralEcKey | null,
    peerNonce: Buffer,
    serverNonce: Buffer,
    clientNonce: Buffer,
    previousIkm: Buffer | null = null
): SecureChannelKeys {
    if (!usesKeyAgreement(cryptoFactory)) {
        return computeDerivedKeys(cryptoFactory, serverNonce, clientNonce);
    }
    const hash = cryptoFactory.keyDerivationHash;
    if (!ephemeralKey || !hash) {
        throw new Error(`Internal Error: the key agreement of the policy ${cryptoFactory.securityPolicy} has no ephemeral key`);
    }
    let sharedSecret = ephemeralKey.computeSharedSecret(peerNonce);
    if (previousIkm && usesSecureChannelEnhancements(cryptoFactory)) {
        if (previousIkm.length !== sharedSecret.length) {
            throw new Error("Internal Error: the previous input key material has not the length of the new shared secret");
        }
        sharedSecret = xor(sharedSecret, previousIkm);
    }
    const signOnly = securityMode === MessageSecurityMode.Sign && !usesAuthenticatedEncryption(cryptoFactory);
    const { clientKeys, serverKeys } = computeEccDerivedKeys({
        sharedSecret,
        clientNonce,
        serverNonce,
        hash,
        signingKeyLength: cryptoFactory.derivedSignatureKeyLength,
        encryptingKeyLength: signOnly ? 0 : cryptoFactory.derivedEncryptionKeyLength,
        initializationVectorLength: signOnly ? 0 : cryptoFactory.encryptingBlockSize
    });
    const toDerivedKeys = (keys: EccDerivedKeys): DerivedKeys => ({
        algorithm: cryptoFactory.symmetricEncryptionAlgorithm,
        encryptingBlockSize: cryptoFactory.encryptingBlockSize,
        // 0 with the security mode Sign: there is no encrypting key
        encryptingKeyLength: keys.encryptingKey.length,
        sha1or256: cryptoFactory.sha1or256,
        signatureLength: cryptoFactory.signatureLength,
        signingKeyLength: cryptoFactory.derivedSignatureKeyLength,
        signingKey: keys.signingKey,
        encryptingKey: keys.encryptingKey,
        initializationVector: keys.initializationVector
    });
    return {
        algorithm: null,
        derivedClientKeys: toDerivedKeys(clientKeys),
        derivedServerKeys: toDerivedKeys(serverKeys),
        ikm: sharedSecret
    };
}

function xor(a: Buffer, b: Buffer): Buffer {
    const result = Buffer.alloc(a.length);
    for (let i = 0; i < a.length; i++) {
        result[i] = a[i] ^ b[i];
    }
    return result;
}

/**
 * Checks the header of the answer to an OpenSecureChannel request of a policy that does not
 * encrypt that message. The answer must be signed with the certificate of the server that the
 * client asked for, and it must name the certificate of the client.
 *
 * With an RSA policy the request is encrypted for the server, so only that server can make the
 * keys of the channel. With these policies the header is what ties the answer to the server.
 *
 * @returns null when the header is correct, and the reason when it is not.
 */
export function checkOpenSecureChannelAnswerHeader(
    securityHeader: unknown,
    serverCertificate: Certificate | null,
    clientCertificate: Certificate | null
): string | null {
    if (!(securityHeader instanceof AsymmetricAlgorithmSecurityHeader)) {
        return "the answer has no asymmetric security header";
    }
    const sender = securityHeader.senderCertificate;
    const senderLeaf = sender && sender.length > 0 ? split_der(sender)[0] : null;
    if (!serverCertificate || !senderLeaf || !senderLeaf.equals(serverCertificate)) {
        return "the answer is not signed with the certificate of the server";
    }
    const thumbprint = securityHeader.receiverCertificateThumbprint;
    if (!clientCertificate || !thumbprint || !thumbprint.equals(makeSHA1Thumbprint(clientCertificate))) {
        return "the answer does not name the certificate of this client";
    }
    return null;
}

/**
 * @module node-opcua-secure-channel
 *
 * The signatures of CreateSession and ActivateSession that are bound to the SecureChannel
 * (OPC 10000-4, 6.1.8, Table 101). A policy with SecureChannelEnhancements uses them in place of the
 * signature over the certificate and the nonce that the other policies use.
 */
import { createHash } from "node:crypto";
import { type Certificate, type IEcKeyOperations, type IKeyOperations, type PrivateKey, split_der } from "node-opcua-crypto";
import { SignatureData } from "node-opcua-service-secure-channel";
import { type CryptoFactory, signWithKeyOnCurve, usesSecureChannelEnhancements } from "./security_policy.js";

/**
 * HASH() of OPC 10000-4, 6.1.8: the hash that the CertificateThumbprintAlgorithm of the policy names,
 * over the DER bytes of the certificate. When the certificate is a chain, its first certificate (the
 * leaf) is used. It is an empty buffer when there is no certificate.
 *
 * @unstable The shape of this symbol can change in any release: it is an Unstable API of
 * EXPERIMENTAL.md. It is on when you use it, there is no switch and it logs no warning.
 */
export function hashOfCertificate(cryptoFactory: CryptoFactory, certificate: Certificate | null | undefined): Buffer {
    if (!certificate || certificate.length === 0) {
        return Buffer.alloc(0);
    }
    const algorithm = cryptoFactory.certificateThumbprintHash;
    if (!algorithm) {
        throw new Error(`the policy ${cryptoFactory.securityPolicy} has no CertificateThumbprintAlgorithm`);
    }
    return createHash(algorithm).update(split_der(certificate)[0]).digest();
}

/** The values of the signature of the server in CreateSession.
 *
 * @unstable The shape of this symbol can change in any release: it is an Unstable API of
 * EXPERIMENTAL.md. It is on when you use it, there is no switch and it logs no warning.
 */
export interface ServerSignatureInputs {
    /** the signature of the first OpenSecureChannel response */
    channelThumbprint: Buffer;
    /** the nonce of the client in CreateSession */
    clientNonce: Buffer;
    /** the certificate that the server used to open the SecureChannel */
    serverChannelCertificate: Certificate | null | undefined;
    /** the certificate that the client used to open the SecureChannel */
    clientChannelCertificate: Certificate | null | undefined;
    /** the nonce of the server in the CreateSession response */
    serverNonce: Buffer;
}

/** The values of the signature of the client in ActivateSession.
 *
 * @unstable The shape of this symbol can change in any release: it is an Unstable API of
 * EXPERIMENTAL.md. It is on when you use it, there is no switch and it logs no warning.
 */
export interface ClientSignatureInputs {
    channelThumbprint: Buffer;
    /** the nonce of the server that the last CreateSession or ActivateSession response gave */
    serverNonce: Buffer;
    /** the application certificate of the server, in the CreateSession response */
    serverCertificate: Certificate | null | undefined;
    serverChannelCertificate: Certificate | null | undefined;
    clientChannelCertificate: Certificate | null | undefined;
    /** the nonce of the client in CreateSession */
    clientNonce: Buffer;
}

/**
 * The bytes that the server signs in CreateSession (OPC 10000-4, 6.1.8, Table 101):
 * `ChannelThumbprint | ClientNonce | HASH(Server ChannelCertificate) | HASH(Client ChannelCertificate) | ServerNonce`.
 *
 * @unstable The shape of this symbol can change in any release: it is an Unstable API of
 * EXPERIMENTAL.md. It is on when you use it, there is no switch and it logs no warning.
 */
export function makeServerSignatureData(cryptoFactory: CryptoFactory, inputs: ServerSignatureInputs): Buffer {
    return Buffer.concat([
        inputs.channelThumbprint,
        inputs.clientNonce,
        hashOfCertificate(cryptoFactory, inputs.serverChannelCertificate),
        hashOfCertificate(cryptoFactory, inputs.clientChannelCertificate),
        inputs.serverNonce
    ]);
}

/**
 * The bytes that the client signs in ActivateSession (OPC 10000-4, 6.1.8, Table 101):
 * `ChannelThumbprint | ServerNonce | HASH(ServerCertificate) | HASH(Server ChannelCertificate) | HASH(Client ChannelCertificate) | ClientNonce`.
 *
 * @unstable The shape of this symbol can change in any release: it is an Unstable API of
 * EXPERIMENTAL.md. It is on when you use it, there is no switch and it logs no warning.
 */
export function makeClientSignatureData(cryptoFactory: CryptoFactory, inputs: ClientSignatureInputs): Buffer {
    return Buffer.concat([
        inputs.channelThumbprint,
        inputs.serverNonce,
        hashOfCertificate(cryptoFactory, inputs.serverCertificate),
        hashOfCertificate(cryptoFactory, inputs.serverChannelCertificate),
        hashOfCertificate(cryptoFactory, inputs.clientChannelCertificate),
        inputs.clientNonce
    ]);
}

/** The values of the signature of the user certificate in ActivateSession.
 *
 * @unstable The shape of this symbol can change in any release: it is an Unstable API of
 * EXPERIMENTAL.md. It is on when you use it, there is no switch and it logs no warning.
 */
export interface UserTokenSignatureInputs {
    channelThumbprint: Buffer;
    /** the nonce of the server that the last CreateSession or ActivateSession response gave */
    serverNonce: Buffer;
    /** the application certificate of the server, in the CreateSession response */
    serverCertificate: Certificate | null | undefined;
    serverChannelCertificate: Certificate | null | undefined;
    /** the application certificate of the client, in CreateSession */
    clientCertificate: Certificate | null | undefined;
    clientChannelCertificate: Certificate | null | undefined;
    /** the nonce of the client in CreateSession */
    clientNonce: Buffer;
}

/**
 * The bytes that the user certificate signs in ActivateSession (OPC 10000-4, 6.1.8, Table 101):
 * `ChannelThumbprint | ServerNonce | HASH(ServerCertificate) | HASH(Server ChannelCertificate) | HASH(ClientCertificate) | HASH(Client ChannelCertificate) | ClientNonce`.
 * `cryptoFactory` is the one of the SecurityPolicy of the user token policy.
 *
 * @unstable The shape of this symbol can change in any release: it is an Unstable API of
 * EXPERIMENTAL.md. It is on when you use it, there is no switch and it logs no warning.
 */
export function makeUserTokenSignatureData(cryptoFactory: CryptoFactory, inputs: UserTokenSignatureInputs): Buffer {
    return Buffer.concat([
        inputs.channelThumbprint,
        inputs.serverNonce,
        hashOfCertificate(cryptoFactory, inputs.serverCertificate),
        hashOfCertificate(cryptoFactory, inputs.serverChannelCertificate),
        hashOfCertificate(cryptoFactory, inputs.clientCertificate),
        hashOfCertificate(cryptoFactory, inputs.clientChannelCertificate),
        inputs.clientNonce
    ]);
}

/**
 * true when the signatures of a session with this policy are bound to the channel. With another
 * policy they are made as before.
 *
 * @unstable The shape of this symbol can change in any release: it is an Unstable API of
 * EXPERIMENTAL.md. It is on when you use it, there is no switch and it logs no warning.
 */
export function usesChannelBoundSignatures(cryptoFactory: CryptoFactory | null | undefined): boolean {
    return !!cryptoFactory && usesSecureChannelEnhancements(cryptoFactory);
}

/**
 * Signs the bytes of {@link makeServerSignatureData} or of {@link makeClientSignatureData}. The
 * algorithm of the SignatureData is null: a receiver does not read it (OPC 10000-4, 7.36).
 *
 * @unstable The shape of this symbol can change in any release: it is an Unstable API of
 * EXPERIMENTAL.md. It is on when you use it, there is no switch and it logs no warning.
 */
export async function signChannelBoundData(
    cryptoFactory: CryptoFactory,
    dataToSign: Buffer,
    key: PrivateKey | IKeyOperations | IEcKeyOperations
): Promise<SignatureData> {
    return new SignatureData({ signature: await signWithKeyOnCurve(cryptoFactory, dataToSign, key) });
}

/**
 * Checks a signature of {@link signChannelBoundData} made with the key of `signerCertificate`. The
 * algorithm of the SignatureData is not read.
 *
 * @unstable The shape of this symbol can change in any release: it is an Unstable API of
 * EXPERIMENTAL.md. It is on when you use it, there is no switch and it logs no warning.
 */
export function verifyChannelBoundData(
    cryptoFactory: CryptoFactory,
    dataToVerify: Buffer,
    signature: SignatureData | null | undefined,
    signerCertificate: Certificate | null | undefined
): boolean {
    if (!signature || !(signature.signature instanceof Buffer) || signature.signature.length === 0 || !signerCertificate) {
        return false;
    }
    try {
        return cryptoFactory.asymmetricVerify(dataToVerify, signature.signature, signerCertificate);
    } catch {
        return false;
    }
}

/**
 * @module node-opcua-client-private
 */
import { type Certificate, split_der } from "node-opcua-crypto";
import {
    getCryptoFactory,
    makeServerSignatureData,
    type SecurityPolicy,
    usesChannelBoundSignatures,
    verifyChannelBoundData,
    verifySignature
} from "node-opcua-secure-channel";
import { MessageSecurityMode } from "node-opcua-service-secure-channel";
import { type StatusCode, StatusCodes } from "node-opcua-status-code";
import type { SignatureData } from "node-opcua-types";

export interface ServerSignatureCheckInput {
    /** security mode of the SecureChannel that carries the CreateSession call */
    securityMode: MessageSecurityMode;
    /** SecurityPolicy of that SecureChannel */
    securityPolicy: SecurityPolicy;
    /** the server certificate (or chain) that the client used to open the SecureChannel */
    channelServerCertificate: Certificate | Certificate[] | null | undefined;
    /** CreateSessionRequest.clientCertificate, as the client sent it (leaf or chain) */
    clientCertificate: Certificate | null | undefined;
    /** CreateSessionRequest.clientNonce */
    clientNonce: Buffer | null | undefined;
    /** CreateSessionResponse.serverCertificate (leaf or chain) */
    serverCertificate: Certificate | null | undefined;
    /** CreateSessionResponse.serverSignature */
    serverSignature: SignatureData | null | undefined;
    /**
     * For a policy with SecureChannelEnhancements, the signature is bound to the channel (OPC 10000-4
     * 6.1.8): the ChannelThumbprint of the SecureChannel, the certificate that this client used to
     * open it, and CreateSessionResponse.serverNonce.
     */
    channelThumbprint?: Buffer | null;
    clientChannelCertificate?: Certificate | null;
    serverNonce?: Buffer | null;
}

function leafOf(certificate: Certificate | Certificate[] | null | undefined): Certificate | null {
    if (!certificate) {
        return null;
    }
    const first = Array.isArray(certificate) ? certificate[0] : certificate;
    if (!first || first.length === 0) {
        return null;
    }
    try {
        return split_der(first)[0] || null;
    } catch {
        return null;
    }
}

/**
 * Checks the server part of a CreateSession response (OPC 10000-4 v1.05.07 §5.7.2.2, Table 15):
 *
 * - serverCertificate: "the Client shall verify that this Certificate is the same as the one it
 *   used to create the SecureChannel". Only the leaf certificates are compared, because the server
 *   may send its chain in one place and its leaf in the other.
 * - serverSignature: calculated with the method of §6.1.8 (legacy form, Table 102): the signature,
 *   made with the key of the serverCertificate, over clientCertificate | clientNonce.
 *   §6.1.8 also says that the ClientSignature shall not be computed until the ServerSignature is
 *   validated.
 *
 * With the security mode None no signature is generated (Table 15), and the check is skipped.
 *
 * @returns StatusCodes.Good, BadCertificateInvalid when the response certificate is not the
 *          certificate of the SecureChannel, or BadApplicationSignatureInvalid when the signature
 *          is missing or does not verify.
 */
export function checkCreateSessionServerSignature(input: ServerSignatureCheckInput): StatusCode {
    if (input.securityMode === MessageSecurityMode.None) {
        return StatusCodes.Good;
    }
    const channelLeaf = leafOf(input.channelServerCertificate);
    const responseLeaf = leafOf(input.serverCertificate);
    if (!channelLeaf || !responseLeaf || !channelLeaf.equals(responseLeaf)) {
        return StatusCodes.BadCertificateInvalid;
    }
    const serverSignature = input.serverSignature;
    if (!serverSignature?.signature || serverSignature.signature.length === 0) {
        return StatusCodes.BadApplicationSignatureInvalid;
    }
    if (!input.clientCertificate || input.clientCertificate.length === 0 || !input.clientNonce) {
        return StatusCodes.BadApplicationSignatureInvalid;
    }
    const cryptoFactory = getCryptoFactory(input.securityPolicy);
    if (cryptoFactory && usesChannelBoundSignatures(cryptoFactory)) {
        if (!input.channelThumbprint || !input.serverNonce || !input.clientNonce) {
            return StatusCodes.BadApplicationSignatureInvalid;
        }
        const dataToVerify = makeServerSignatureData(cryptoFactory, {
            channelThumbprint: input.channelThumbprint,
            clientNonce: input.clientNonce,
            serverChannelCertificate: channelLeaf,
            clientChannelCertificate: input.clientChannelCertificate,
            serverNonce: input.serverNonce
        });
        return verifyChannelBoundData(cryptoFactory, dataToVerify, serverSignature, responseLeaf)
            ? StatusCodes.Good
            : StatusCodes.BadApplicationSignatureInvalid;
    }
    // verifySignature tries the leaf of clientCertificate first, then the whole chain, as §6.1.8 asks
    const ok = verifySignature(input.clientCertificate, input.clientNonce, serverSignature, responseLeaf, input.securityPolicy);
    return ok ? StatusCodes.Good : StatusCodes.BadApplicationSignatureInvalid;
}

// internal functions of this package that the tests of node-opcua-security-ecc read
export {
    aeadOpen,
    aeadSeal,
    aes256Gcm,
    chacha20Poly1305,
    computeChunkInitializationVector,
    isAeadAlgorithm,
    isAuthenticatedEncryptionKeys,
    makeSealChunkFunc,
    openChunk,
    previousSequenceNumberOf
} from "../source/aead_chunk.js";
export {
    checkOpenSecureChannelAnswerHeader,
    computeSecureChannelKeys,
    makeClientSecureChannelNonce,
    makeServerSecureChannelNonce,
    usesKeyAgreement
} from "../source/key_agreement.js";
export type { ChunkMessageParameters } from "../source/message_chunker.js";
export { _unregisterSecurityPolicyForTest } from "../source/security_policy_registry.js";
export * from "./decompose_message_body_in_chunks.js";
export * from "./mock/mock_transport.js";
export * from "./signature_helpers.js";
export * from "./verify_message_chunk.js";

import "mocha";
import "../source/index.js";
import { createCipheriv, createDecipheriv, hkdfSync } from "node:crypto";
import { type DerivedKeys, EphemeralEcKey } from "node-opcua-crypto";
import {
    type CryptoFactory,
    coerceSecurityPolicy,
    eccSecurityPolicies,
    fromURI,
    getCryptoFactory,
    getOptionsForSymmetricSignAndEncrypt,
    MessageBuilder,
    MessageChunker,
    SecurityPolicy,
    toURI,
    usesAuthenticatedEncryption,
    usesChannelBoundSignatures,
    usesLegacySequenceNumbers,
    usesSecureChannelEnhancements
} from "node-opcua-secure-channel";
import type { ChunkMessageParameters } from "node-opcua-secure-channel/testHelpers.js";
import {
    aeadOpen,
    aeadSeal,
    chacha20Poly1305,
    computeChunkInitializationVector,
    computeSecureChannelKeys,
    isAeadAlgorithm,
    isAuthenticatedEncryptionKeys,
    makeClientSecureChannelNonce,
    makeSealChunkFunc,
    openChunk
} from "node-opcua-secure-channel/testHelpers.js";
import { ReadRequest } from "node-opcua-service-read";
import { MessageSecurityMode, SymmetricAlgorithmSecurityHeader } from "node-opcua-service-secure-channel";
import { StatusCodes } from "node-opcua-status-code";
import should from "should";
import { chunkWithChunker } from "./helpers/chunk_reference.js";

const policy = SecurityPolicy.ECC_nistP256_ChaChaPoly;
const chunkSize = 8192;
const channelId = 78;

function factory(securityPolicy: SecurityPolicy = policy): CryptoFactory {
    const cryptoFactory = getCryptoFactory(securityPolicy);
    if (!cryptoFactory) {
        throw new Error(`no crypto factory for ${securityPolicy}`);
    }
    return cryptoFactory;
}

/** two ephemeral keys from fixed private keys: the same keys in each run */
function deriveWithFixedKeys(
    mode: MessageSecurityMode,
    securityPolicy: SecurityPolicy = policy,
    seeds: [number, number] = [0x11, 0x22]
) {
    const client = EphemeralEcKey.fromPrivateKey("prime256v1", Buffer.alloc(32, seeds[0]));
    const server = EphemeralEcKey.fromPrivateKey("prime256v1", Buffer.alloc(32, seeds[1]));
    const onClient = computeSecureChannelKeys(
        factory(securityPolicy),
        mode,
        client.computeSharedSecret(server.publicKey),
        server.publicKey,
        client.publicKey
    );
    const onServer = computeSecureChannelKeys(
        factory(securityPolicy),
        mode,
        server.computeSharedSecret(client.publicKey),
        server.publicKey,
        client.publicKey
    );
    return { client, server, onClient, onServer };
}

describe("the policy ECC_nistP256_ChaChaPoly in the table of policies", () => {
    it("CCP-P1 has a name, a URI, and the flags of an authenticated encryption with enhancements", () => {
        should(policy).eql("http://opcfoundation.org/UA/SecurityPolicy#ECC_nistP256_ChaChaPoly");
        should(fromURI(policy)).eql(policy);
        should(toURI(policy)).eql(policy);
        should(coerceSecurityPolicy("ECC_nistP256_ChaChaPoly")).eql(policy);
        should(coerceSecurityPolicy(policy)).eql(policy);
        should(eccSecurityPolicies.includes(policy)).eql(true);

        const cryptoFactory = factory();
        should(cryptoFactory.securityPolicy).eql(policy);
        should(cryptoFactory.asymmetricKeyType).eql("ec");
        should(cryptoFactory.asymmetricEncryption).eql(false);
        should(cryptoFactory.secureChannelNonceLength).eql(64);
        should(cryptoFactory.certificateCurves).eql(["prime256v1"]);
        should(cryptoFactory.keyEstablishment?.name).eql("ecdh-prime256v1");
        should(cryptoFactory.keyDerivationHash).eql("SHA-256");
        should(cryptoFactory.certificateThumbprintHash).eql("sha256");
        should(cryptoFactory.asymmetricSignatureAlgorithm).eql("http://www.w3.org/2001/04/xmldsig-more#ecdsa-sha256");
        should(usesLegacySequenceNumbers(cryptoFactory)).eql(false);
        should(usesAuthenticatedEncryption(cryptoFactory)).eql(true);
        should(usesSecureChannelEnhancements(cryptoFactory)).eql(true);
        should(usesChannelBoundSignatures(cryptoFactory)).eql(true);
        // OPC 10000-7 limits: no signing key, an encrypting key of 256 bits, a vector of 96 bits, a tag of 128 bits
        should(cryptoFactory.derivedSignatureKeyLength).eql(0);
        should(cryptoFactory.derivedEncryptionKeyLength).eql(32);
        should(cryptoFactory.symmetricKeyLength).eql(32);
        should(cryptoFactory.encryptingBlockSize).eql(12);
        should(cryptoFactory.signatureLength).eql(16);
        should(cryptoFactory.blockPaddingSize).eql(0);
        should(cryptoFactory.symmetricEncryptionAlgorithm).eql("chacha20-poly1305");
    });

    it("CCP-P2 the factory of ECC_nistP256_AesGcm keeps its own values", () => {
        const cryptoFactory = factory(SecurityPolicy.ECC_nistP256_AesGcm);
        should(cryptoFactory.securityPolicy).eql(SecurityPolicy.ECC_nistP256_AesGcm);
        should(cryptoFactory.derivedEncryptionKeyLength).eql(16);
        should(cryptoFactory.symmetricKeyLength).eql(16);
        should(cryptoFactory.symmetricEncryptionAlgorithm).eql("aes-128-gcm");
    });

    it("CCP-P3 has no asymmetric encryption, and its nonce is the public key of an ephemeral key of 64 bytes", () => {
        const cryptoFactory = factory();
        should(() => cryptoFactory.asymmetricEncrypt(Buffer.alloc(16), Buffer.alloc(0) as never)).throw(/ECC_nistP256_ChaChaPoly/);
        const { nonce } = makeClientSecureChannelNonce(cryptoFactory);
        should(nonce.length).eql(64);
    });
});

describe("the keys of a channel with ECC_nistP256_ChaChaPoly", () => {
    for (const mode of [MessageSecurityMode.Sign, MessageSecurityMode.SignAndEncrypt]) {
        it(`CCP-K1 the keys have the same lengths in the mode ${MessageSecurityMode[mode]}: no signing key, 32 and 12 bytes`, () => {
            const { onClient, onServer } = deriveWithFixedKeys(mode);
            should(onClient.derivedClientKeys?.signingKey.length).eql(0);
            should(onClient.derivedClientKeys?.encryptingKey.length).eql(32);
            should(onClient.derivedClientKeys?.initializationVector.length).eql(12);
            should(onClient.derivedClientKeys?.signatureLength).eql(16);
            should(onClient.derivedClientKeys?.encryptingKeyLength).eql(32);
            should(onClient.derivedClientKeys?.algorithm).eql("chacha20-poly1305");
            should(onClient.derivedServerKeys?.encryptingKey.length).eql(32);
            // the two sides get the same keys
            should(onClient.derivedClientKeys).eql(onServer.derivedClientKeys);
            should(onClient.derivedServerKeys).eql(onServer.derivedServerKeys);
        });
    }

    it("CCP-K2 the keys of the two modes are the same keys: L is 44 in both", () => {
        const sign = deriveWithFixedKeys(MessageSecurityMode.Sign).onClient;
        const both = deriveWithFixedKeys(MessageSecurityMode.SignAndEncrypt).onClient;
        should(sign.derivedClientKeys?.encryptingKey).eql(both.derivedClientKeys?.encryptingKey);
        should(sign.derivedServerKeys?.initializationVector).eql(both.derivedServerKeys?.initializationVector);
    });

    it("CCP-K3 the keys are what HKDF-SHA256 gives with the salt of OPC 10000-6, 6.8.1 (L = 44)", () => {
        const { client, server, onClient } = deriveWithFixedKeys(MessageSecurityMode.SignAndEncrypt);
        const ikm = client.computeSharedSecret(server.publicKey);
        const l = Buffer.alloc(2);
        l.writeUInt16LE(44);
        const expected = (label: string, first: Buffer, second: Buffer) => {
            const salt = Buffer.concat([l, Buffer.from(label, "utf8"), first, second]);
            return Buffer.from(hkdfSync("sha256", ikm, salt, salt, 44));
        };
        const clientKeys = expected("opcua-client", client.publicKey, server.publicKey);
        const serverKeys = expected("opcua-server", server.publicKey, client.publicKey);

        should(onClient.derivedClientKeys?.encryptingKey).eql(clientKeys.subarray(0, 32));
        should(onClient.derivedClientKeys?.initializationVector).eql(clientKeys.subarray(32, 44));
        should(onClient.derivedServerKeys?.encryptingKey).eql(serverKeys.subarray(0, 32));
        should(onClient.derivedServerKeys?.initializationVector).eql(serverKeys.subarray(32, 44));
    });
});

describe("the cipher of ECC_nistP256_ChaChaPoly", () => {
    // RFC 8439, 2.8.2: Example and Test Vector for AEAD_CHACHA20_POLY1305
    const key = Buffer.from("808182838485868788898a8b8c8d8e8f909192939495969798999a9b9c9d9e9f", "hex");
    const nonce = Buffer.from("070000004041424344454647", "hex");
    const aad = Buffer.from("50515253c0c1c2c3c4c5c6c7", "hex");
    const plaintext = Buffer.from(
        "Ladies and Gentlemen of the class of '99: If I could offer you only one tip for the future, sunscreen would be it.",
        "ascii"
    );
    const ciphertext = Buffer.from(
        "d31a8d34648e60db7b86afbc53ef7ec2a4aded51296e08fea9e2b5a736ee62d6" +
            "3dbea45e8ca9671282fafb69da92728b1a71de0a9e060b2905d6a5b67ecd3b36" +
            "92ddbd7f2d778b8c9803aee328091b58fab324e4fad675945585808b4831d7bc" +
            "3ff4def08e4b7a9de576d26586cec64b6116",
        "hex"
    );
    const tag = Buffer.from("1ae10b594f09e26a7e902ecbd0600691", "hex");

    it("CCP-V1 aeadSeal gives the cipher text and the tag of RFC 8439, 2.8.2", () => {
        const sealed = aeadSeal(chacha20Poly1305, key, nonce, aad, plaintext);
        should(sealed.ciphertext.toString("hex")).eql(ciphertext.toString("hex"));
        should(sealed.tag.toString("hex")).eql(tag.toString("hex"));
    });

    it("CCP-V2 aeadOpen gives the plain text of RFC 8439, 2.8.2, and null for a changed tag or additional data", () => {
        should(aeadOpen(chacha20Poly1305, key, nonce, aad, ciphertext, tag)).eql(plaintext);
        const changedTag = Buffer.from(tag);
        changedTag[0] ^= 0x01;
        should(aeadOpen(chacha20Poly1305, key, nonce, aad, ciphertext, changedTag)).eql(null);
        const changedAad = Buffer.from(aad);
        changedAad[11] ^= 0x01;
        should(aeadOpen(chacha20Poly1305, key, nonce, changedAad, ciphertext, tag)).eql(null);
    });

    it("CCP-V3 with an empty plain text the tag signs the additional data only", () => {
        const sealed = aeadSeal(chacha20Poly1305, key, nonce, aad, Buffer.alloc(0));
        should(sealed.ciphertext.length).eql(0);
        should(sealed.tag.length).eql(16);
        should(aeadOpen(chacha20Poly1305, key, nonce, aad, Buffer.alloc(0), sealed.tag)).eql(Buffer.alloc(0));
        const changedAad = Buffer.from(aad);
        changedAad[0] ^= 0x01;
        should(aeadOpen(chacha20Poly1305, key, nonce, changedAad, Buffer.alloc(0), sealed.tag)).eql(null);
    });

    it("CCP-V4 the two algorithms of authenticated encryption are known, and the others are not", () => {
        should(isAeadAlgorithm("chacha20-poly1305")).eql(true);
        should(isAeadAlgorithm("aes-128-gcm")).eql(true);
        should(isAeadAlgorithm("aes-128-cbc")).eql(false);
        should(isAeadAlgorithm(null)).eql(false);
        const keys = deriveWithFixedKeys(MessageSecurityMode.SignAndEncrypt).onClient.derivedClientKeys as DerivedKeys;
        should(isAuthenticatedEncryptionKeys(keys)).eql(true);
        should(isAuthenticatedEncryptionKeys({ ...keys, algorithm: "aes-128-cbc" })).eql(false);
    });

    it("CCP-V5 keys whose length is not the one of their algorithm are refused", () => {
        const keys = deriveWithFixedKeys(MessageSecurityMode.SignAndEncrypt).onClient.derivedClientKeys as DerivedKeys;
        // a key of 32 bytes named as AES-128-GCM, and a key of 16 bytes named as ChaCha20-Poly1305
        should(() => makeSealChunkFunc({ ...keys, algorithm: "aes-128-gcm" }, true)).throw(/16 bytes/);
        should(() => makeSealChunkFunc({ ...keys, encryptingKey: keys.encryptingKey.subarray(0, 16) }, true)).throw(/32 bytes/);
        should(() => openChunk(Buffer.alloc(64), { ...keys, initializationVector: Buffer.alloc(16) }, true, 0)).throw(/12 bytes/);
    });
});

/** an independent calculation of what a chunk of this policy is: no function of the module under test */
function openIndependently(chunk: Buffer, keys: DerivedKeys, previousSequenceNumber: number, signAndEncrypt: boolean): Buffer {
    const tokenId = chunk.readUInt32LE(12);
    const iv = Buffer.from(keys.initializationVector);
    // bytes 0 to 3 xor TokenId, bytes 4 to 7 xor previous number, little-endian
    const mask = Buffer.alloc(12);
    mask.writeUInt32LE(tokenId, 0);
    mask.writeUInt32LE(previousSequenceNumber, 4);
    for (let i = 0; i < 12; i++) {
        iv[i] ^= mask[i];
    }
    const tag = chunk.subarray(chunk.length - 16);
    const decipher = createDecipheriv("chacha20-poly1305", keys.encryptingKey, iv, { authTagLength: 16 });
    decipher.setAuthTag(tag);
    if (signAndEncrypt) {
        decipher.setAAD(chunk.subarray(0, 16));
        const plain = Buffer.concat([decipher.update(chunk.subarray(16, chunk.length - 16)), decipher.final()]);
        return Buffer.concat([chunk.subarray(0, 16), plain, tag]);
    }
    decipher.setAAD(chunk.subarray(0, chunk.length - 16));
    decipher.final();
    return Buffer.from(chunk);
}

describe("the chunks of a channel with ECC_nistP256_ChaChaPoly", () => {
    const tokenId = 9;
    const secretText = "SearchableSecretString";

    function keysOf(mode: MessageSecurityMode, seeds: [number, number] = [0x11, 0x22]): DerivedKeys {
        return deriveWithFixedKeys(mode, policy, seeds).onClient.derivedClientKeys as DerivedKeys;
    }

    function makeRequest(count: number): ReadRequest {
        return new ReadRequest({
            nodesToRead: Array.from({ length: count }, () => ({ nodeId: `ns=1;s=${secretText}`, attributeId: 13 }))
        });
    }

    function paramsOf(mode: MessageSecurityMode, keys: DerivedKeys, token = tokenId, requestId = 1): ChunkMessageParameters {
        return {
            channelId,
            securityHeader: new SymmetricAlgorithmSecurityHeader({ tokenId: token }),
            securityOptions: {
                channelId,
                chunkSize,
                requestId,
                sequenceHeaderSize: 0,
                ...getOptionsForSymmetricSignAndEncrypt(mode, keys)
            }
        };
    }

    function newBuilder(mode: MessageSecurityMode, keysOfTokens: Map<number, DerivedKeys>) {
        const builder = new MessageBuilder(
            { getDerivedKey: (token: number) => keysOfTokens.get(token) ?? null },
            { name: "MessageBuilder", maxMessageSize: 1024 * 1024, maxChunkSize: chunkSize, maxChunkCount: 100 }
        );
        builder.setSecurity(mode, policy);
        const received: ReadRequest[] = [];
        const errors: string[] = [];
        builder.on("message", (message) => received.push(message as ReadRequest));
        builder.on("error", (err) => errors.push(err.message));
        return { builder, received, errors };
    }

    const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 5));

    for (const mode of [MessageSecurityMode.Sign, MessageSecurityMode.SignAndEncrypt]) {
        const modeName = MessageSecurityMode[mode];
        const signAndEncrypt = mode === MessageSecurityMode.SignAndEncrypt;

        it(`CCP-C1 a message of several chunks is written and read back: ${modeName}`, async () => {
            const keys = keysOf(mode);
            const chunker = new MessageChunker({ securityMode: mode });
            const { statusCode, chunks } = await chunkWithChunker(chunker, "MSG", paramsOf(mode, keys), makeRequest(1000));
            should(statusCode).eql(StatusCodes.Good);
            should(chunks.length).be.greaterThan(2);
            for (const chunk of chunks.slice(0, -1)) {
                should(chunk.length).eql(chunkSize);
            }
            for (const chunk of chunks) {
                should(chunk.readUInt32LE(4)).eql(chunk.length);
                should(chunk.readUInt32LE(12)).eql(tokenId);
            }
            // the body is readable in the mode Sign, and it is not in the mode SignAndEncrypt
            should(chunks.some((chunk) => chunk.includes(secretText))).eql(!signAndEncrypt);

            const { builder, received, errors } = newBuilder(mode, new Map([[tokenId, keys]]));
            for (const chunk of chunks) {
                await builder.feed(chunk);
            }
            await settle();
            should(errors).eql([]);
            should(received.length).eql(1);
            should(received[0].nodesToRead?.length).eql(1000);
            builder.dispose();
        });

        it(`CCP-C2 a chunk is what ChaCha20-Poly1305 gives with the vector of the rule, calculated apart: ${modeName}`, async () => {
            const keys = keysOf(mode);
            const chunker = new MessageChunker({ securityMode: mode });
            const { chunks } = await chunkWithChunker(chunker, "MSG", paramsOf(mode, keys), makeRequest(1000));
            for (let i = 0; i < chunks.length; i++) {
                const sequenceNumber = i + 1;
                const opened = openIndependently(chunks[i], keys, sequenceNumber - 1, signAndEncrypt);
                should(opened.readUInt32LE(16)).eql(sequenceNumber);
                should(opened.readUInt32LE(20)).eql(1);
            }
        });

        it(`CCP-C3 openChunk refuses a changed tag, changed additional data and a wrong previous number: ${modeName}`, async () => {
            const keys = keysOf(mode);
            const chunker = new MessageChunker({ securityMode: mode });
            const { chunks } = await chunkWithChunker(chunker, "MSG", paramsOf(mode, keys), makeRequest(3));
            should(chunks.length).eql(1);
            const chunk = chunks[0];

            // the chunk as it was sent opens with the previous number 0
            should(openChunk(Buffer.from(chunk), keys, signAndEncrypt, 0)).eql(true);
            // a changed tag
            const changedTag = Buffer.from(chunk);
            changedTag[changedTag.length - 5] ^= 0x01;
            should(openChunk(changedTag, keys, signAndEncrypt, 0)).eql(false);
            // a changed ChannelId, in the additional data of the two modes
            const changedHeader = Buffer.from(chunk);
            changedHeader[8] ^= 0x01;
            should(openChunk(changedHeader, keys, signAndEncrypt, 0)).eql(false);
            // a changed byte of the body: additional data in the mode Sign, cipher text in the mode SignAndEncrypt
            const changedBody = Buffer.from(chunk);
            changedBody[40] ^= 0x01;
            should(openChunk(changedBody, keys, signAndEncrypt, 0)).eql(false);
            // a wrong previous sequence number gives another initialization vector
            should(openChunk(Buffer.from(chunk), keys, signAndEncrypt, 1)).eql(false);
            should(openChunk(Buffer.from(chunk), keys, signAndEncrypt, 0xffffffff)).eql(false);
            // the keys of the other direction
            const otherKeys = deriveWithFixedKeys(mode).onClient.derivedServerKeys as DerivedKeys;
            should(openChunk(Buffer.from(chunk), otherKeys, signAndEncrypt, 0)).eql(false);
        });

        it(`CCP-C4 a chunk that is replayed, or that comes out of order, is refused: ${modeName}`, async () => {
            const keys = keysOf(mode);
            const chunker = new MessageChunker({ securityMode: mode });
            const messages: Buffer[] = [];
            for (let requestId = 1; requestId <= 3; requestId++) {
                const { chunks } = await chunkWithChunker(chunker, "MSG", paramsOf(mode, keys, tokenId, requestId), makeRequest(2));
                messages.push(chunks[0]);
            }
            const keysOfTokens = new Map([[tokenId, keys]]);
            {
                const { builder, received, errors } = newBuilder(mode, keysOfTokens);
                for (const chunk of [...messages, messages[1]]) {
                    await builder.feed(Buffer.from(chunk));
                }
                await settle();
                should(received.length).eql(3);
                should(errors.length).eql(1);
                should(errors[0]).match(/Invalid packet tag/);
                builder.dispose();
            }
            {
                const { builder, received, errors } = newBuilder(mode, keysOfTokens);
                for (const chunk of [messages[0], messages[2], messages[1]]) {
                    await builder.feed(Buffer.from(chunk));
                }
                await settle();
                should(received.length).eql(1);
                should(errors[0]).match(/Invalid packet tag/);
                builder.dispose();
            }
        });

        it(`CCP-C5 each chunk is opened with the keys of the token in its header, in a renewal: ${modeName}`, async () => {
            const keys1 = keysOf(mode, [0x11, 0x22]);
            const keys2 = keysOf(mode, [0x33, 0x44]);
            const chunker = new MessageChunker({ securityMode: mode });
            const sent: Buffer[] = [];
            let requestId = 1;
            for (const [token, keys] of [
                [1, keys1],
                [2, keys2],
                [1, keys1]
            ] as [number, DerivedKeys][]) {
                const { chunks } = await chunkWithChunker(chunker, "MSG", paramsOf(mode, keys, token, requestId++), makeRequest(2));
                sent.push(...chunks);
            }
            const { builder, received, errors } = newBuilder(
                mode,
                new Map([
                    [1, keys1],
                    [2, keys2]
                ])
            );
            for (const chunk of sent) {
                await builder.feed(chunk);
            }
            await settle();
            should(errors).eql([]);
            should(received.length).eql(3);
            builder.dispose();
        });
    }

    it("CCP-C6 the tag is 16 bytes at the end, and the cipher text is as long as the plain text", async () => {
        const keys = keysOf(MessageSecurityMode.SignAndEncrypt);
        const chunker = new MessageChunker({ securityMode: MessageSecurityMode.SignAndEncrypt });
        const { chunks } = await chunkWithChunker(
            chunker,
            "MSG",
            paramsOf(MessageSecurityMode.SignAndEncrypt, keys),
            makeRequest(1)
        );
        const chunk = chunks[0];
        const opened = openIndependently(chunk, keys, 0, true);
        should(opened.length).eql(chunk.length);
        const iv = computeChunkInitializationVector(keys.initializationVector, tokenId, 0);
        const cipher = createCipheriv("chacha20-poly1305", keys.encryptingKey, iv, { authTagLength: 16 });
        cipher.setAAD(chunk.subarray(0, 16));
        const again = Buffer.concat([cipher.update(opened.subarray(16, opened.length - 16)), cipher.final(), cipher.getAuthTag()]);
        should(again).eql(chunk.subarray(16));
    });

    it("CCP-C7 the seal of the mode Sign writes the tag and leaves the other bytes as they are", () => {
        const keys = keysOf(MessageSecurityMode.Sign);
        const chunk = Buffer.alloc(64, 0x5a);
        chunk.writeUInt32LE(chunk.length, 4);
        chunk.writeUInt32LE(tokenId, 12);
        const before = Buffer.from(chunk);
        makeSealChunkFunc(keys, false)(chunk, 41);
        should(chunk.subarray(0, 48)).eql(before.subarray(0, 48));
        should(chunk.subarray(48).equals(before.subarray(48))).eql(false);
        should(openChunk(Buffer.from(chunk), keys, false, 41)).eql(true);
        should(openChunk(Buffer.from(chunk), keys, false, 40)).eql(false);
    });
});

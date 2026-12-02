import "mocha";
import { createCipheriv, createDecipheriv, createHash, hkdfSync } from "node:crypto";
import {
    CertificatePurpose,
    convertPEMtoDER,
    createSelfSignedCertificate,
    type DerivedKeys,
    EphemeralEcKey,
    ecKeyOperationsFromPrivateKey,
    generatePrivateKey,
    makePrivateKeyFromPem,
    privateKeyToPEM
} from "node-opcua-crypto";
import { ReadRequest } from "node-opcua-service-read";
import {
    AsymmetricAlgorithmSecurityHeader,
    MessageSecurityMode,
    SymmetricAlgorithmSecurityHeader
} from "node-opcua-service-secure-channel";
import { StatusCodes } from "node-opcua-status-code";
import should from "should";
import { computeChunkInitializationVector, openChunk, previousSequenceNumberOf } from "../source/aead_chunk.js";
import {
    type ClientSignatureInputs,
    type CryptoFactory,
    coerceSecurityPolicy,
    eccSecurityPolicies,
    fromURI,
    getCryptoFactory,
    getOptionsForSymmetricSignAndEncrypt,
    hashOfCertificate,
    MessageBuilder,
    MessageChunker,
    makeClientSignatureData,
    makeOpenSecureChannelSecurityOptions,
    makeServerSignatureData,
    SecurityPolicy,
    type ServerSignatureInputs,
    signChannelBoundData,
    toURI,
    usesAuthenticatedEncryption,
    usesChannelBoundSignatures,
    usesLegacySequenceNumbers,
    usesSecureChannelEnhancements,
    verifyChannelBoundData
} from "../source/index.js";
import { computeSecureChannelKeys, makeSecureChannelNonce } from "../source/key_agreement.js";
import type { ChunkMessageParameters } from "../source/message_chunker.js";
import { SecureChunkWriter } from "../source/secure_chunk_writer.js";
import { SequenceNumberGenerator } from "../source/sequence_number_generator.js";
import { chunkWithChunker } from "./helpers/chunk_reference.js";

const policy = SecurityPolicy.ECC_nistP256_AesGcm;
const chunkSize = 8192;
const channelId = 77;

function factory(securityPolicy: SecurityPolicy = policy): CryptoFactory {
    const cryptoFactory = getCryptoFactory(securityPolicy);
    if (!cryptoFactory) {
        throw new Error(`no crypto factory for ${securityPolicy}`);
    }
    return cryptoFactory;
}

/** two ephemeral keys from fixed private keys: the same keys in each run */
function fixedEphemeralKeys(seedOfClient = 0x11, seedOfServer = 0x22) {
    const client = EphemeralEcKey.fromPrivateKey("prime256v1", Buffer.alloc(32, seedOfClient));
    const server = EphemeralEcKey.fromPrivateKey("prime256v1", Buffer.alloc(32, seedOfServer));
    return { client, server };
}

function deriveWithFixedKeys(
    mode: MessageSecurityMode,
    securityPolicy: SecurityPolicy = policy,
    previousIkm: Buffer | null = null,
    seeds: [number, number] = [0x11, 0x22]
) {
    const { client, server } = fixedEphemeralKeys(seeds[0], seeds[1]);
    const onClient = computeSecureChannelKeys(
        factory(securityPolicy),
        mode,
        client,
        server.publicKey,
        server.publicKey,
        client.publicKey,
        previousIkm
    );
    const onServer = computeSecureChannelKeys(
        factory(securityPolicy),
        mode,
        server,
        client.publicKey,
        server.publicKey,
        client.publicKey,
        previousIkm
    );
    return { client, server, onClient, onServer };
}

function xor(a: Buffer, b: Buffer): Buffer {
    return Buffer.from(a.map((byte, i) => byte ^ b[i]));
}

describe("the policy ECC_nistP256_AesGcm in the table of policies", () => {
    it("AEAD-P1 has a name, a URI, and the flags of an authenticated encryption with enhancements", () => {
        should(policy).eql("http://opcfoundation.org/UA/SecurityPolicy#ECC_nistP256_AesGcm");
        should(fromURI(policy)).eql(policy);
        should(toURI(policy)).eql(policy);
        should(coerceSecurityPolicy("ECC_nistP256_AesGcm")).eql(policy);
        should(coerceSecurityPolicy(policy)).eql(policy);
        should(eccSecurityPolicies.includes(policy)).eql(true);

        const cryptoFactory = factory();
        should(cryptoFactory.asymmetricKeyType).eql("ec");
        should(cryptoFactory.asymmetricEncryption).eql(false);
        should(cryptoFactory.secureChannelNonceLength).eql(64);
        should(cryptoFactory.certificateCurves).eql(["prime256v1"]);
        should(cryptoFactory.keyDerivationHash).eql("SHA-256");
        should(usesLegacySequenceNumbers(cryptoFactory)).eql(false);
        should(usesAuthenticatedEncryption(cryptoFactory)).eql(true);
        should(usesSecureChannelEnhancements(cryptoFactory)).eql(true);
        should(usesChannelBoundSignatures(cryptoFactory)).eql(true);
        // OPC 10000-7 limits: no signing key, an encrypting key of 128 bits, a vector of 96 bits, a tag of 128 bits
        should(cryptoFactory.derivedSignatureKeyLength).eql(0);
        should(cryptoFactory.derivedEncryptionKeyLength).eql(16);
        should(cryptoFactory.encryptingBlockSize).eql(12);
        should(cryptoFactory.signatureLength).eql(16);
        should(cryptoFactory.symmetricEncryptionAlgorithm).eql("aes-128-gcm");
    });

    it("AEAD-P2 ECC_nistP256 and the RSA policies have none of these flags", () => {
        for (const securityPolicy of [SecurityPolicy.ECC_nistP256, SecurityPolicy.Basic256Sha256]) {
            const cryptoFactory = factory(securityPolicy);
            should(usesAuthenticatedEncryption(cryptoFactory)).eql(false);
            should(usesSecureChannelEnhancements(cryptoFactory)).eql(false);
            should(usesChannelBoundSignatures(cryptoFactory)).eql(false);
        }
        should(usesChannelBoundSignatures(null)).eql(false);
        should(factory(SecurityPolicy.ECC_nistP256).derivedSignatureKeyLength).eql(32);
    });
});

describe("the keys of a channel with ECC_nistP256_AesGcm", () => {
    for (const mode of [MessageSecurityMode.Sign, MessageSecurityMode.SignAndEncrypt]) {
        it(`AEAD-K1 the keys have the same lengths in the mode ${MessageSecurityMode[mode]}: no signing key, 16 and 12 bytes`, () => {
            const { onClient, onServer } = deriveWithFixedKeys(mode);

            should(onClient.derivedClientKeys?.signingKey.length).eql(0);
            should(onClient.derivedClientKeys?.encryptingKey.length).eql(16);
            should(onClient.derivedClientKeys?.initializationVector.length).eql(12);
            should(onClient.derivedClientKeys?.signatureLength).eql(16);
            should(onClient.derivedClientKeys?.signingKeyLength).eql(0);
            should(onClient.derivedClientKeys?.encryptingKeyLength).eql(16);
            should(onClient.derivedClientKeys?.algorithm).eql("aes-128-gcm");
            // the two sides get the same keys
            should(onClient.derivedClientKeys).eql(onServer.derivedClientKeys);
            should(onClient.derivedServerKeys).eql(onServer.derivedServerKeys);
        });
    }

    it("AEAD-K2 the keys of the two modes are the same keys: L is 28 in both", () => {
        const sign = deriveWithFixedKeys(MessageSecurityMode.Sign).onClient;
        const both = deriveWithFixedKeys(MessageSecurityMode.SignAndEncrypt).onClient;
        should(sign.derivedClientKeys?.encryptingKey).eql(both.derivedClientKeys?.encryptingKey);
        should(sign.derivedServerKeys?.initializationVector).eql(both.derivedServerKeys?.initializationVector);
    });

    it("AEAD-K3 the keys are what HKDF-SHA256 gives with the salt of OPC 10000-6, 6.8.1 (L = 28)", () => {
        const { client, server, onClient } = deriveWithFixedKeys(MessageSecurityMode.SignAndEncrypt);
        const ikm = client.computeSharedSecret(server.publicKey);
        const l = Buffer.alloc(2);
        l.writeUInt16LE(28);
        const expected = (label: string, first: Buffer, second: Buffer) => {
            const salt = Buffer.concat([l, Buffer.from(label, "utf8"), first, second]);
            return Buffer.from(hkdfSync("sha256", ikm, salt, salt, 28));
        };
        const clientKeys = expected("opcua-client", client.publicKey, server.publicKey);
        const serverKeys = expected("opcua-server", server.publicKey, client.publicKey);

        should(onClient.derivedClientKeys?.encryptingKey).eql(clientKeys.subarray(0, 16));
        should(onClient.derivedClientKeys?.initializationVector).eql(clientKeys.subarray(16, 28));
        should(onClient.derivedServerKeys?.encryptingKey).eql(serverKeys.subarray(0, 16));
        should(onClient.derivedServerKeys?.initializationVector).eql(serverKeys.subarray(16, 28));
        should((onClient as unknown as { ikm: Buffer }).ikm).eql(ikm);
    });

    it("AEAD-K4 ECC_nistP256 in the mode Sign keeps its signing key only", () => {
        const sign = deriveWithFixedKeys(MessageSecurityMode.Sign, SecurityPolicy.ECC_nistP256).onClient;
        should(sign.derivedClientKeys?.signingKey.length).eql(32);
        should(sign.derivedClientKeys?.encryptingKey.length).eql(0);
        should(sign.derivedClientKeys?.initializationVector.length).eql(0);
    });

    it("AEAD-K5 a renewal chains the input key material: the new one is the new shared secret xor the current one", () => {
        // the first keys of the channel
        const first = deriveWithFixedKeys(MessageSecurityMode.SignAndEncrypt, policy, null, [0x11, 0x22]);
        const ikm1 = first.onClient.ikm as Buffer;
        should(ikm1).eql(first.client.computeSharedSecret(first.server.publicKey));

        // a first renewal, with new ephemeral keys
        const second = deriveWithFixedKeys(MessageSecurityMode.SignAndEncrypt, policy, ikm1, [0x33, 0x44]);
        const secret2 = second.client.computeSharedSecret(second.server.publicKey);
        const ikm2 = second.onClient.ikm as Buffer;
        should(ikm2).eql(xor(secret2, ikm1));
        should(second.onServer.ikm).eql(ikm2);
        should(second.onClient.derivedClientKeys).eql(second.onServer.derivedClientKeys);
        // not the keys that the new secret gives alone
        const unchained = deriveWithFixedKeys(MessageSecurityMode.SignAndEncrypt, policy, null, [0x33, 0x44]);
        should(
            second.onClient.derivedClientKeys?.encryptingKey.equals(unchained.onClient.derivedClientKeys?.encryptingKey as Buffer)
        ).eql(false);

        // a second renewal chains on the result of the first, and not on the first secret
        const third = deriveWithFixedKeys(MessageSecurityMode.SignAndEncrypt, policy, ikm2, [0x55, 0x66]);
        const secret3 = third.client.computeSharedSecret(third.server.publicKey);
        should(third.onClient.ikm).eql(xor(secret3, ikm2));
        should(xor(secret3, ikm1).equals(third.onClient.ikm as Buffer)).eql(false);
    });

    it("AEAD-K6 a policy with no enhancements ignores the previous key material", () => {
        const first = deriveWithFixedKeys(MessageSecurityMode.SignAndEncrypt, SecurityPolicy.ECC_nistP256);
        const withPrevious = deriveWithFixedKeys(
            MessageSecurityMode.SignAndEncrypt,
            SecurityPolicy.ECC_nistP256,
            first.onClient.ikm
        );
        should(withPrevious.onClient.derivedClientKeys).eql(first.onClient.derivedClientKeys);
    });
});

describe("the initialization vector of a chunk", () => {
    it("AEAD-I1 is the vector of the keys, with its bytes 0 to 7 changed by the TokenId and the previous sequence number", () => {
        // bytes 0 to 3: 00 01 02 03 xor the TokenId 0x11223344 as little-endian bytes 44 33 22 11
        // bytes 4 to 7: 04 05 06 07 xor the previous number 0x01020304 as little-endian bytes 04 03 02 01
        // bytes 8 to 11 stay
        const baseIv = Buffer.from("000102030405060708090a0b", "hex");

        const iv = computeChunkInitializationVector(baseIv, 0x11223344, 0x01020304);

        should(iv.toString("hex")).eql("44322012" + "00060406" + "08090a0b");
        // the vector of the keys did not change
        should(baseIv.toString("hex")).eql("000102030405060708090a0b");
    });

    it("AEAD-I2 with TokenId 0 and previous number 0 the vector is the one of the keys", () => {
        const baseIv = Buffer.from("a0a1a2a3a4a5a6a7a8a9aaab", "hex");
        should(computeChunkInitializationVector(baseIv, 0, 0)).eql(baseIv);
    });

    it("AEAD-I3 the number before a sequence number goes round with the sequence numbers", () => {
        should(previousSequenceNumberOf(5)).eql(4);
        should(previousSequenceNumberOf(1)).eql(0);
        should(previousSequenceNumberOf(0)).eql(0xffffffff);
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
    const decipher = createDecipheriv("aes-128-gcm", keys.encryptingKey, iv, { authTagLength: 16 });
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

describe("the chunks of a channel with ECC_nistP256_AesGcm", () => {
    const tokenId = 7;
    const secretText = "SearchableSecretString";

    function keysOf(mode: MessageSecurityMode, seeds: [number, number] = [0x11, 0x22]): DerivedKeys {
        return deriveWithFixedKeys(mode, policy, null, seeds).onClient.derivedClientKeys as DerivedKeys;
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

        it(`AEAD-C1 a message of several chunks is written and read back: ${modeName}`, async () => {
            const keys = keysOf(mode);
            const chunker = new MessageChunker({ securityMode: mode });
            const { statusCode, chunks } = await chunkWithChunker(chunker, "MSG", paramsOf(mode, keys), makeRequest(1000));
            should(statusCode).eql(StatusCodes.Good);
            should(chunks.length).be.greaterThan(2);

            // every chunk but the last is full: the body is the chunk size less 40 (12 + 4 + 8 + 16), and
            // the size in the header is the final one, the tag included
            for (const chunk of chunks.slice(0, -1)) {
                should(chunk.length).eql(chunkSize);
            }
            for (const chunk of chunks) {
                should(chunk.readUInt32LE(4)).eql(chunk.length);
                should(chunk.readUInt32LE(8)).eql(channelId);
                should(chunk.readUInt32LE(12)).eql(tokenId);
            }
            // the body is readable in the mode Sign, and it is not in the mode SignAndEncrypt
            should(chunks.some((chunk) => chunk.includes(secretText))).eql(mode === MessageSecurityMode.Sign);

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

        it(`AEAD-C2 a chunk is what AES-128-GCM gives with the vector of the rule, calculated apart: ${modeName}`, async () => {
            const keys = keysOf(mode);
            const chunker = new MessageChunker({ securityMode: mode });
            const { chunks } = await chunkWithChunker(chunker, "MSG", paramsOf(mode, keys), makeRequest(1000));

            // the chunker of a channel with MSG only starts at 1, so the first chunk names the number 0
            for (let i = 0; i < chunks.length; i++) {
                const chunk = chunks[i];
                // the chunks are numbered from 1 in the order of writing (the number is encrypted in SignAndEncrypt)
                const sequenceNumber = i + 1;
                const opened = openIndependently(chunk, keys, sequenceNumber - 1, mode === MessageSecurityMode.SignAndEncrypt);
                // the sequence header and the body are the ones of the message
                should(opened.readUInt32LE(16)).eql(sequenceNumber);
                should(opened.readUInt32LE(20)).eql(1);
                // and the vector of the chunk before is the one that does not open it
                if (i > 0) {
                    should(() =>
                        openIndependently(chunk, keys, sequenceNumber - 2, mode === MessageSecurityMode.SignAndEncrypt)
                    ).throw();
                }
            }
        });

        it(`AEAD-C3 one changed byte anywhere in a chunk is refused: ${modeName}`, async () => {
            const keys = keysOf(mode);
            const chunker = new MessageChunker({ securityMode: mode });
            const { chunks } = await chunkWithChunker(chunker, "MSG", paramsOf(mode, keys), makeRequest(3));
            should(chunks.length).eql(1);
            const chunk = chunks[0];
            const keysOfTokens = new Map([[tokenId, keys]]);

            for (let position = 0; position < chunk.length; position++) {
                const changed = Buffer.from(chunk);
                changed[position] ^= 0x01;
                const { builder, received, errors } = newBuilder(mode, keysOfTokens);
                await builder.feed(changed);
                await settle();
                should(received.length).eql(0, `the byte ${position} was changed and the message was taken`);
                if (position >= 12) {
                    // from the TokenId on, the chunk is read, and the tag or the token is wrong
                    should(errors.length).eql(1, `the byte ${position}`);
                }
                builder.dispose();
            }
            // the chunk that was not changed is taken
            const { builder, received, errors } = newBuilder(mode, keysOfTokens);
            await builder.feed(chunk);
            await settle();
            should(errors).eql([]);
            should(received.length).eql(1);
            builder.dispose();
        });

        it(`AEAD-C4 a chunk that is replayed, or that comes out of order, is refused: ${modeName}`, async () => {
            const keys = keysOf(mode);
            const chunker = new MessageChunker({ securityMode: mode });
            const messages: Buffer[] = [];
            for (let requestId = 1; requestId <= 3; requestId++) {
                const { chunks } = await chunkWithChunker(chunker, "MSG", paramsOf(mode, keys, tokenId, requestId), makeRequest(2));
                should(chunks.length).eql(1);
                messages.push(chunks[0]);
            }
            const keysOfTokens = new Map([[tokenId, keys]]);

            // in order: the three are taken
            {
                const { builder, received, errors } = newBuilder(mode, keysOfTokens);
                for (const chunk of messages) {
                    await builder.feed(Buffer.from(chunk));
                }
                await settle();
                should(errors).eql([]);
                should(received.length).eql(3);
                builder.dispose();
            }
            // a replay of the second chunk after the third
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
            // the same chunk twice in a row
            {
                const { builder, received, errors } = newBuilder(mode, keysOfTokens);
                for (const chunk of [messages[0], messages[0]]) {
                    await builder.feed(Buffer.from(chunk));
                }
                await settle();
                should(received.length).eql(1);
                should(errors[0]).match(/Invalid packet tag/);
                builder.dispose();
            }
            // the third before the second
            {
                const { builder, received, errors } = newBuilder(mode, keysOfTokens);
                for (const chunk of [messages[0], messages[2], messages[1]]) {
                    await builder.feed(Buffer.from(chunk));
                }
                await settle();
                should(received.length).eql(1);
                should(errors.length).eql(1);
                should(errors[0]).match(/Invalid packet tag/);
                builder.dispose();
            }
            // a chunk that was lost
            {
                const { builder, received, errors } = newBuilder(mode, keysOfTokens);
                for (const chunk of [messages[0], messages[2]]) {
                    await builder.feed(Buffer.from(chunk));
                }
                await settle();
                should(received.length).eql(1);
                should(errors[0]).match(/Invalid packet tag/);
                builder.dispose();
            }
        });

        it(`AEAD-C5 a chunk with the keys of another token, or of the other direction, is refused: ${modeName}`, async () => {
            const keys = keysOf(mode);
            const { onClient } = deriveWithFixedKeys(mode);
            const chunker = new MessageChunker({ securityMode: mode });
            const { chunks } = await chunkWithChunker(chunker, "MSG", paramsOf(mode, keys), makeRequest(2));

            // the receiver has the keys of the other direction under this token
            {
                const { builder, received, errors } = newBuilder(
                    mode,
                    new Map([[tokenId, onClient.derivedServerKeys as DerivedKeys]])
                );
                await builder.feed(chunks[0]);
                await settle();
                should(received.length).eql(0);
                should(errors[0]).match(/Invalid packet tag/);
                builder.dispose();
            }
            // the receiver has no keys for this token
            {
                const { builder, received, errors } = newBuilder(mode, new Map());
                await builder.feed(chunks[0]);
                await settle();
                should(received.length).eql(0);
                should(errors.length).eql(1);
                builder.dispose();
            }
        });

        it(`AEAD-C6 each chunk is opened with the keys of the token in its header, in a renewal: ${modeName}`, async () => {
            // the sender changes the token between messages, and a message with the old token comes after
            const keys1 = keysOf(mode, [0x11, 0x22]);
            const keys2 = keysOf(mode, [0x33, 0x44]);
            const chunker = new MessageChunker({ securityMode: mode });
            const sent: Buffer[] = [];
            const plan: [number, DerivedKeys][] = [
                [1, keys1],
                [2, keys2],
                [1, keys1],
                [2, keys2]
            ];
            let requestId = 1;
            for (const [token, keys] of plan) {
                const { chunks } = await chunkWithChunker(chunker, "MSG", paramsOf(mode, keys, token, requestId++), makeRequest(2));
                sent.push(...chunks);
            }
            should(sent.map((chunk) => chunk.readUInt32LE(12))).eql([1, 2, 1, 2]);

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
            should(received.length).eql(4);
            builder.dispose();
        });
    }

    it("AEAD-C7 openChunk gives false for a chunk shorter than its headers and its tag", () => {
        const keys = keysOf(MessageSecurityMode.SignAndEncrypt);
        should(openChunk(Buffer.alloc(30), keys, true, 0)).eql(false);
        should(openChunk(Buffer.alloc(0), keys, false, 0)).eql(false);
    });

    it("AEAD-C8 the tag is 16 bytes at the end, and the cipher text is as long as the plain text", async () => {
        const keys = keysOf(MessageSecurityMode.SignAndEncrypt);
        const chunker = new MessageChunker({ securityMode: MessageSecurityMode.SignAndEncrypt });
        const { chunks } = await chunkWithChunker(
            chunker,
            "MSG",
            paramsOf(MessageSecurityMode.SignAndEncrypt, keys),
            makeRequest(1)
        );
        const chunk = chunks[0];
        // an independent encryption of the same plain text gives the same bytes
        const opened = openIndependently(chunk, keys, 0, true);
        should(opened.length).eql(chunk.length);
        const iv = computeChunkInitializationVector(keys.initializationVector, tokenId, 0);
        const cipher = createCipheriv("aes-128-gcm", keys.encryptingKey, iv, { authTagLength: 16 });
        cipher.setAAD(chunk.subarray(0, 16));
        const again = Buffer.concat([cipher.update(opened.subarray(16, opened.length - 16)), cipher.final(), cipher.getAuthTag()]);
        should(again).eql(chunk.subarray(16));
    });
});

describe("the OpenSecureChannel signature of a policy with enhancements", () => {
    async function makeIdentity(name: string) {
        const cryptoKey = await generatePrivateKey({ type: "ec", namedCurve: "prime256v1" } as never);
        const { privPem } = await privateKeyToPEM(cryptoKey);
        const { cert } = await createSelfSignedCertificate({
            privateKey: cryptoKey,
            subject: `CN=aesgcm-test-${name}`,
            applicationUri: `urn:aesgcm-test:${name}`,
            purpose: CertificatePurpose.ForApplication
        });
        return { certificate: convertPEMtoDER(cert), privateKey: makePrivateKeyFromPem(privPem) };
    }

    async function writeAndRead(
        sender: Awaited<ReturnType<typeof makeIdentity>>,
        signing: { signedSuffix?: Buffer; onSignature?: (signature: Buffer) => void } | undefined,
        suffixOfReader: Buffer | null
    ) {
        const { OpenSecureChannelRequest, SecurityTokenRequestType } = await import("node-opcua-service-secure-channel");
        const security = makeOpenSecureChannelSecurityOptions(
            factory(),
            ecKeyOperationsFromPrivateKey(sender.privateKey),
            null,
            null,
            signing
        );
        const header = new AsymmetricAlgorithmSecurityHeader({
            securityPolicyUri: policy,
            senderCertificate: sender.certificate,
            receiverCertificateThumbprint: createHash("sha1").update(sender.certificate).digest()
        });
        const chunker = new MessageChunker({ securityMode: MessageSecurityMode.SignAndEncrypt });
        const { chunks } = await chunkWithChunker(
            chunker,
            "OPN",
            {
                channelId: 0,
                securityHeader: header,
                securityOptions: { channelId: 0, chunkSize, requestId: 1, sequenceHeaderSize: 0, ...security }
            },
            new OpenSecureChannelRequest({
                clientProtocolVersion: 0,
                requestType: SecurityTokenRequestType.Issue,
                securityMode: MessageSecurityMode.SignAndEncrypt,
                clientNonce: Buffer.alloc(64, 0x5a),
                requestedLifetime: 600000
            })
        );
        const builder = new MessageBuilder(
            { getDerivedKey: () => null },
            {
                name: "MessageBuilder",
                maxMessageSize: 1024 * 1024,
                maxChunkSize: chunkSize,
                maxChunkCount: 10,
                acceptSignedOnlyOpenSecureChannel: true
            }
        );
        builder.setSecurity(MessageSecurityMode.SignAndEncrypt, policy);
        builder.openSecureChannelSignedSuffix = suffixOfReader;
        const received: unknown[] = [];
        const errors: string[] = [];
        builder.on("message", (message) => received.push(message));
        builder.on("error", (err) => errors.push(err.message));
        for (const chunk of chunks) {
            await builder.feed(chunk);
        }
        await settle();
        const signature = builder.openSecureChannelSignature;
        builder.dispose();
        return { received, errors, signature, chunks };
    }
    const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 5));

    it("AEAD-T1 the signature of the first response covers the bytes of the response and then the signature of the request", async () => {
        const server = await makeIdentity("server");
        const requestSignature = Buffer.alloc(64, 0xc3);
        const signatures: Buffer[] = [];

        // the server signs after the signature of the request, and keeps its signature: it is the ChannelThumbprint
        const written = await writeAndRead(
            server,
            { signedSuffix: requestSignature, onSignature: (s) => signatures.push(s) },
            requestSignature
        );

        should(written.errors).eql([]);
        should(written.received.length).eql(1);
        should(signatures.length).eql(1);
        should(signatures[0].length).eql(64);
        // the client reads the same signature
        should(written.signature).eql(signatures[0]);
        // and it is the signature of the chunk without its signature, then the request signature
        const chunk = written.chunks[0];
        const signed = Buffer.concat([chunk.subarray(0, chunk.length - 64), requestSignature]);
        should(factory().asymmetricVerify(signed, chunk.subarray(chunk.length - 64), server.certificate)).eql(true);
        should(
            factory().asymmetricVerify(chunk.subarray(0, chunk.length - 64), chunk.subarray(chunk.length - 64), server.certificate)
        ).eql(false);
    });

    for (const mode of [MessageSecurityMode.Sign, MessageSecurityMode.SignAndEncrypt]) {
        it(`AEAD-W1 chunks sent across the wrap of the sequence number are opened by the reader: ${MessageSecurityMode[mode]}`, async () => {
            // the writer and the reader of one direction of a channel: OpenSecureChannel, then messages
            const server = await makeIdentity("wrap-server");
            const { onClient } = deriveWithFixedKeys(mode);
            const keys = onClient.derivedClientKeys as DerivedKeys;
            const generator = new SequenceNumberGenerator();
            generator.useLegacyRule(false);
            generator._set(0xfffffffd);

            const written: { name: string; chunk: Buffer }[] = [];
            const header = new AsymmetricAlgorithmSecurityHeader({
                securityPolicyUri: policy,
                senderCertificate: server.certificate,
                receiverCertificateThumbprint: createHash("sha1").update(server.certificate).digest()
            });
            const { OpenSecureChannelRequest, SecurityTokenRequestType } = await import("node-opcua-service-secure-channel");
            const opnWriter = new SecureChunkWriter({
                channelId: 0,
                securityHeader: header,
                securityMode: mode,
                securityOptions: makeOpenSecureChannelSecurityOptions(
                    factory(),
                    ecKeyOperationsFromPrivateKey(server.privateKey),
                    null,
                    null
                ),
                chunkSize,
                maxMessageSize: 0,
                maxChunkCount: 0,
                sequenceNumberGenerator: generator
            });
            opnWriter.writeMessage(
                "OPN",
                1,
                new OpenSecureChannelRequest({
                    requestType: SecurityTokenRequestType.Issue,
                    securityMode: mode,
                    clientNonce: Buffer.alloc(64, 0x5a),
                    requestedLifetime: 600000
                }),
                (chunk) => written.push({ name: "OPN", chunk: Buffer.from(chunk) })
            );
            const tokenId = 9;
            const msgWriter = new SecureChunkWriter({
                channelId,
                tokenId,
                securityMode: mode,
                securityOptions: getOptionsForSymmetricSignAndEncrypt(mode, keys),
                chunkSize,
                maxMessageSize: 0,
                maxChunkCount: 0,
                sequenceNumberGenerator: generator
            });
            // eight messages of one chunk each: the numbers are 0xfffffffe, 0xffffffff, 0, 1, ...
            for (let requestId = 2; requestId <= 9; requestId++) {
                msgWriter.writeMessage(
                    "MSG",
                    requestId,
                    new ReadRequest({ nodesToRead: [{ nodeId: "ns=1;s=Wrap", attributeId: 13 }] }),
                    (chunk) => written.push({ name: "MSG", chunk: Buffer.from(chunk) })
                );
            }
            // the generator really went across the wrap, in the clear for the mode Sign
            if (mode === MessageSecurityMode.Sign) {
                should(written.slice(1, 5).map((w) => w.chunk.readUInt32LE(16))).eql([0xfffffffe, 0xffffffff, 0, 1]);
            }

            const builder = new MessageBuilder(
                { getDerivedKey: (token: number) => (token === tokenId ? keys : null) },
                {
                    name: "MessageBuilder",
                    maxMessageSize: 1024 * 1024,
                    maxChunkSize: chunkSize,
                    maxChunkCount: 10,
                    acceptSignedOnlyOpenSecureChannel: true
                }
            );
            builder.setSecurity(mode, policy);
            const received: unknown[] = [];
            const errors: string[] = [];
            builder.on("message", (message) => received.push(message));
            builder.on("error", (err) => errors.push(err.message));
            for (const { chunk } of written) {
                await builder.feed(Buffer.from(chunk));
            }
            await new Promise<void>((resolve) => setTimeout(resolve, 10));
            should(errors).eql([]);
            should(received.length).eql(9);
            builder.dispose();

            // a reader that misses the chunk of the wrap refuses the next one
            const lateBuilder = new MessageBuilder(
                { getDerivedKey: (token: number) => (token === tokenId ? keys : null) },
                {
                    name: "MessageBuilder",
                    maxMessageSize: 1024 * 1024,
                    maxChunkSize: chunkSize,
                    maxChunkCount: 10,
                    acceptSignedOnlyOpenSecureChannel: true
                }
            );
            const lateErrors: string[] = [];
            lateBuilder.on("error", (err) => lateErrors.push(err.message));
            lateBuilder.setSecurity(mode, policy);
            await lateBuilder.feed(Buffer.from(written[0].chunk));
            await lateBuilder.feed(Buffer.from(written[1].chunk));
            // the chunk with the number 0xffffffff is lost: the next one has the number 0
            await lateBuilder.feed(Buffer.from(written[3].chunk));
            await new Promise<void>((resolve) => setTimeout(resolve, 10));
            should(lateErrors.length).eql(1);
            lateBuilder.dispose();
        });
    }

    it("AEAD-T2 a reader with no suffix, or another one, refuses the chunk; a renewal is signed as before", async () => {
        const server = await makeIdentity("server2");
        const requestSignature = Buffer.alloc(64, 0xc3);

        const noSuffix = await writeAndRead(server, { signedSuffix: requestSignature }, null);
        should(noSuffix.received).eql([]);
        should(noSuffix.errors[0]).match(/Invalid packet signature/);

        const otherSuffix = await writeAndRead(server, { signedSuffix: requestSignature }, Buffer.alloc(64, 0xc4));
        should(otherSuffix.received).eql([]);
        should(otherSuffix.errors[0]).match(/Invalid packet signature/);

        // a renewal: no suffix on either side
        const renewal = await writeAndRead(server, undefined, null);
        should(renewal.errors).eql([]);
        should(renewal.received.length).eql(1);
        // and a suffix on the reader only is refused
        const wrong = await writeAndRead(server, undefined, requestSignature);
        should(wrong.received).eql([]);
        should(wrong.errors[0]).match(/Invalid packet signature/);
    });
});

describe("the signatures of a session bound to the channel", () => {
    const channelThumbprint = Buffer.from("t".repeat(64));
    const clientNonce = Buffer.alloc(32, 0xa1);
    const serverNonce = Buffer.alloc(32, 0xb2);
    // not real certificates: HASH() is a hash of bytes
    const serverChannelCertificate = Buffer.from("server channel certificate");
    const clientChannelCertificate = Buffer.from("client channel certificate");
    const serverCertificate = Buffer.from("server application certificate");
    const sha256 = (data: Buffer) => createHash("sha256").update(data).digest();

    it("AEAD-S1 HASH is SHA-256 of the certificate, and empty without a certificate", async () => {
        const identity = await (async () => {
            const cryptoKey = await generatePrivateKey({ type: "ec", namedCurve: "prime256v1" } as never);
            const { cert } = await createSelfSignedCertificate({
                privateKey: cryptoKey,
                subject: "CN=hash-test",
                applicationUri: "urn:hash-test",
                purpose: CertificatePurpose.ForApplication
            });
            return convertPEMtoDER(cert);
        })();
        should(hashOfCertificate(factory(), identity)).eql(sha256(identity));
        should(hashOfCertificate(factory(), identity).length).eql(32);
        // a chain: the first certificate is hashed
        should(hashOfCertificate(factory(), Buffer.concat([identity, identity]))).eql(sha256(identity));
        should(hashOfCertificate(factory(), null)).eql(Buffer.alloc(0));
        should(hashOfCertificate(factory(), Buffer.alloc(0))).eql(Buffer.alloc(0));
        // a policy with no enhancements has no hash for this
        should(() => hashOfCertificate(factory(SecurityPolicy.ECC_nistP256), identity)).throw(/no CertificateThumbprintAlgorithm/);
    });

    // the certificates of these two tests are made of bytes that are not DER: HASH() needs a DER certificate
    // to find the first one of a chain, so the signatures use real ones
    async function realCertificates() {
        const make = async (name: string) => {
            const cryptoKey = await generatePrivateKey({ type: "ec", namedCurve: "prime256v1" } as never);
            const { privPem } = await privateKeyToPEM(cryptoKey);
            const { cert } = await createSelfSignedCertificate({
                privateKey: cryptoKey,
                subject: `CN=${name}`,
                applicationUri: `urn:${name}`,
                purpose: CertificatePurpose.ForApplication
            });
            return { certificate: convertPEMtoDER(cert), privateKey: makePrivateKeyFromPem(privPem) };
        };
        return { server: await make("session-server"), client: await make("session-client") };
    }

    it("AEAD-S2 the server signature is ChannelThumbprint, ClientNonce, HASH of the two channel certificates, ServerNonce", async () => {
        const { server, client } = await realCertificates();
        const inputs: ServerSignatureInputs = {
            channelThumbprint,
            clientNonce,
            serverChannelCertificate: server.certificate,
            clientChannelCertificate: client.certificate,
            serverNonce
        };

        const data = makeServerSignatureData(factory(), inputs);

        should(data).eql(
            Buffer.concat([channelThumbprint, clientNonce, sha256(server.certificate), sha256(client.certificate), serverNonce])
        );
        should(data.length).eql(64 + 32 + 32 + 32 + 32);
        // signed by the server, checked with its certificate; the algorithm is null
        const signature = await signChannelBoundData(factory(), data, server.privateKey);
        should(signature.algorithm ?? null).eql(null);
        should(signature.signature?.length).eql(64);
        should(verifyChannelBoundData(factory(), data, signature, server.certificate)).eql(true);
        should(verifyChannelBoundData(factory(), data, signature, client.certificate)).eql(false);
        // any one of the values gives another signature input
        for (const changed of [
            { channelThumbprint: Buffer.from("u".repeat(64)) },
            { clientNonce: Buffer.alloc(32, 1) },
            { serverNonce: Buffer.alloc(32, 2) },
            { clientChannelCertificate: server.certificate },
            { serverChannelCertificate: client.certificate }
        ]) {
            should(
                verifyChannelBoundData(
                    factory(),
                    makeServerSignatureData(factory(), { ...inputs, ...changed }),
                    signature,
                    server.certificate
                )
            ).eql(false);
        }
    });

    it("AEAD-S3 the client signature is ChannelThumbprint, ServerNonce, HASH of the server certificate and of the two channel certificates, ClientNonce", async () => {
        const { server, client } = await realCertificates();
        const inputs: ClientSignatureInputs = {
            channelThumbprint,
            serverNonce,
            serverCertificate: server.certificate,
            serverChannelCertificate: server.certificate,
            clientChannelCertificate: client.certificate,
            clientNonce
        };

        const data = makeClientSignatureData(factory(), inputs);

        should(data).eql(
            Buffer.concat([
                channelThumbprint,
                serverNonce,
                sha256(server.certificate),
                sha256(server.certificate),
                sha256(client.certificate),
                clientNonce
            ])
        );
        const signature = await signChannelBoundData(factory(), data, client.privateKey);
        should(verifyChannelBoundData(factory(), data, signature, client.certificate)).eql(true);
        // the signature of the server over its data is not a client signature
        const serverData = makeServerSignatureData(factory(), {
            channelThumbprint,
            clientNonce,
            serverChannelCertificate: server.certificate,
            clientChannelCertificate: client.certificate,
            serverNonce
        });
        should(verifyChannelBoundData(factory(), serverData, signature, client.certificate)).eql(false);
    });

    it("AEAD-S4 an empty or missing signature, or a signature that is not 64 bytes, is not valid", async () => {
        const { server } = await realCertificates();
        const data = Buffer.from("data");
        should(verifyChannelBoundData(factory(), data, null, server.certificate)).eql(false);
        should(verifyChannelBoundData(factory(), data, undefined, server.certificate)).eql(false);
        const { SignatureData } = await import("node-opcua-service-secure-channel");
        should(verifyChannelBoundData(factory(), data, new SignatureData({ signature: Buffer.alloc(0) }), server.certificate)).eql(
            false
        );
        should(
            verifyChannelBoundData(factory(), data, new SignatureData({ signature: Buffer.alloc(10, 1) }), server.certificate)
        ).eql(false);
        should(serverCertificate.length + clientChannelCertificate.length + serverChannelCertificate.length).be.greaterThan(0);
    });
});

describe("the nonce of a channel with ECC_nistP256_AesGcm", () => {
    it("AEAD-N1 is the public key of an ephemeral key of 64 bytes, as for ECC_nistP256", () => {
        const { nonce, ephemeralKey } = makeSecureChannelNonce(factory());
        should(nonce.length).eql(64);
        should(ephemeralKey?.publicKey).eql(nonce);
    });
});

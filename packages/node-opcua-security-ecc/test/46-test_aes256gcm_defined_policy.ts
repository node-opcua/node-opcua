import "mocha";
import "../source/index.js";
import {
    CertificatePurpose,
    convertPEMtoDER,
    createSelfSignedCertificate,
    type DerivedKeys,
    EphemeralEcKey,
    generatePrivateKey,
    makePrivateKeyFromPem,
    privateKeyToPEM
} from "node-opcua-crypto";
import {
    definePolicy,
    getCryptoFactory,
    getOptionsForSymmetricSignAndEncrypt,
    MessageBuilder,
    MessageChunker,
    makeEccEncryptedSecret,
    makeSignedEphemeralKey,
    readEccEncryptedSecret,
    SecurityPolicy
} from "node-opcua-secure-channel";
import type { ChunkMessageParameters } from "node-opcua-secure-channel/testHelpers.js";
import {
    _unregisterSecurityPolicyForTest,
    aeadOpen,
    aeadSeal,
    aes256Gcm,
    computeSecureChannelKeys,
    isAeadAlgorithm,
    makeSealChunkFunc
} from "node-opcua-secure-channel/testHelpers.js";
import { ReadRequest } from "node-opcua-service-read";
import { MessageSecurityMode, SymmetricAlgorithmSecurityHeader } from "node-opcua-service-secure-channel";
import { StatusCodes } from "node-opcua-status-code";
import should from "should";
import { chunkWithChunker } from "./helpers/chunk_reference.js";

const policyUri = "urn:node-opcua:test:SecurityPolicy#nistP256_Aes256Gcm";
const chunkSize = 8192;
const channelId = 78;
const tokenId = 9;

function definePolicyOfAes256Gcm() {
    return definePolicy({
        uri: policyUri,
        extends: SecurityPolicy.ECC_nistP256_AesGcm,
        cryptoFactory: {
            derivedEncryptionKeyLength: 32,
            symmetricKeyLength: 32,
            symmetricEncryptionAlgorithm: "aes-256-gcm"
        }
    });
}

describe("A256 AES-256-GCM in a SecurityPolicy defined with definePolicy", function (this: Mocha.Suite) {
    this.timeout(60 * 1000);

    afterEach(() => {
        _unregisterSecurityPolicyForTest(policyUri);
    });

    describe("the cipher", () => {
        const key = Buffer.alloc(32, 0x42);
        const iv = Buffer.alloc(12, 0x07);
        const aad = Buffer.from("the header of a chunk");
        const plaintext = Buffer.from("a plain text that is sealed with AES-256-GCM");

        it("A256-1 seal then open gives the plain text back", () => {
            // Given a key of 32 bytes, an initialization vector of 12 bytes and some additional data
            // When the plain text is sealed and then opened
            const sealed = aeadSeal(aes256Gcm, key, iv, aad, plaintext);
            // Then the cipher text is as long as the plain text, the tag is 16 bytes, and the plain text comes back
            should(sealed.ciphertext.length).eql(plaintext.length);
            should(sealed.tag.length).eql(16);
            should(sealed.ciphertext.equals(plaintext)).eql(false);
            should(aeadOpen(aes256Gcm, key, iv, aad, sealed.ciphertext, sealed.tag)).eql(plaintext);
        });

        it("A256-2 a changed cipher text, a changed tag and changed additional data are refused", () => {
            // Given a sealed plain text
            const { ciphertext, tag } = aeadSeal(aes256Gcm, key, iv, aad, plaintext);

            // When one byte of the cipher text is changed
            const changedCiphertext = Buffer.from(ciphertext);
            changedCiphertext[0] ^= 0x01;
            // Then it does not open
            should(aeadOpen(aes256Gcm, key, iv, aad, changedCiphertext, tag)).eql(null);

            // When one byte of the tag is changed
            const changedTag = Buffer.from(tag);
            changedTag[15] ^= 0x01;
            // Then it does not open
            should(aeadOpen(aes256Gcm, key, iv, aad, ciphertext, changedTag)).eql(null);

            // When one byte of the additional data is changed
            const changedAad = Buffer.from(aad);
            changedAad[0] ^= 0x01;
            // Then it does not open
            should(aeadOpen(aes256Gcm, key, iv, changedAad, ciphertext, tag)).eql(null);
        });

        it("A256-3 the algorithm is known as an algorithm of authenticated encryption", () => {
            should(isAeadAlgorithm("aes-256-gcm")).eql(true);
            should(isAeadAlgorithm("aes-256-cbc")).eql(false);
        });

        it("A256-4 the key length is checked: 32 bytes are accepted and 16 bytes are refused", () => {
            // Given the keys of an authenticated encryption named aes-256-gcm
            const keys: DerivedKeys = {
                algorithm: "aes-256-gcm",
                signingKey: Buffer.alloc(0),
                encryptingKey: Buffer.alloc(32, 1),
                initializationVector: Buffer.alloc(12, 2),
                signatureLength: 16,
                encryptingKeyLength: 32,
                encryptingBlockSize: 12,
                signingKeyLength: 0,
                sessionNonce: Buffer.alloc(0)
            } as unknown as DerivedKeys;
            // Then a key of 32 bytes is accepted, and a key of 16 bytes is refused
            should(() => makeSealChunkFunc(keys, true)).not.throw();
            should(() => makeSealChunkFunc({ ...keys, encryptingKey: Buffer.alloc(16, 1) }, true)).throw(/32 bytes/);
        });
    });

    describe("the keys and the chunks of the channel", () => {
        function keysOf(mode: MessageSecurityMode): DerivedKeys {
            // Given a policy defined with AES-256-GCM, and two ephemeral keys from fixed private keys
            definePolicyOfAes256Gcm();
            const cryptoFactory = getCryptoFactory(policyUri as SecurityPolicy);
            if (!cryptoFactory) {
                throw new Error("the policy is not defined");
            }
            const client = EphemeralEcKey.fromPrivateKey("prime256v1", Buffer.alloc(32, 0x11));
            const server = EphemeralEcKey.fromPrivateKey("prime256v1", Buffer.alloc(32, 0x22));
            const onClient = computeSecureChannelKeys(
                cryptoFactory,
                mode,
                client.computeSharedSecret(server.publicKey),
                server.publicKey,
                client.publicKey
            );
            return onClient.derivedClientKeys as DerivedKeys;
        }

        it("A256-5 the derived keys have an encrypting key of 32 bytes and a vector of 12 bytes", () => {
            // When the keys of the channel are derived
            const keys = keysOf(MessageSecurityMode.SignAndEncrypt);
            // Then they are the keys of AES-256-GCM
            should(keys.algorithm).eql("aes-256-gcm");
            should(keys.encryptingKey.length).eql(32);
            should(keys.initializationVector.length).eql(12);
            should(keys.signatureLength).eql(16);
            should(keys.signingKey.length).eql(0);
        });

        for (const mode of [MessageSecurityMode.Sign, MessageSecurityMode.SignAndEncrypt]) {
            const modeName = MessageSecurityMode[mode];

            it(`A256-6 a message of several chunks is written and read back: ${modeName}`, async () => {
                // Given the keys of the channel
                const keys = keysOf(mode);
                const params: ChunkMessageParameters = {
                    channelId,
                    securityHeader: new SymmetricAlgorithmSecurityHeader({ tokenId }),
                    securityOptions: {
                        channelId,
                        chunkSize,
                        requestId: 1,
                        sequenceHeaderSize: 0,
                        ...getOptionsForSymmetricSignAndEncrypt(mode, keys)
                    }
                };
                const request = new ReadRequest({
                    nodesToRead: Array.from({ length: 1000 }, () => ({ nodeId: "ns=1;s=SearchableSecretString", attributeId: 13 }))
                });

                // When the message is cut in chunks
                const chunker = new MessageChunker({ securityMode: mode });
                const { statusCode, chunks } = await chunkWithChunker(chunker, "MSG", params, request);
                should(statusCode).eql(StatusCodes.Good);
                should(chunks.length).be.greaterThan(2);
                // Then the body is readable in the mode Sign and it is not in the mode SignAndEncrypt
                should(chunks.some((chunk) => chunk.includes("SearchableSecretString"))).eql(mode === MessageSecurityMode.Sign);

                // When the chunks are read by a builder that has the same keys
                const builder = new MessageBuilder(
                    { getDerivedKey: (token: number) => (token === tokenId ? keys : null) },
                    { name: "MessageBuilder", maxMessageSize: 1024 * 1024, maxChunkSize: chunkSize, maxChunkCount: 100 }
                );
                builder.setSecurity(mode, policyUri as SecurityPolicy);
                const received: ReadRequest[] = [];
                const errors: string[] = [];
                builder.on("message", (message) => received.push(message as ReadRequest));
                builder.on("error", (err) => errors.push(err.message));
                for (const chunk of chunks) {
                    await builder.feed(chunk);
                }
                await new Promise<void>((resolve) => setTimeout(resolve, 5));

                // Then the message comes back
                should(errors).eql([]);
                should(received.length).eql(1);
                should(received[0].nodesToRead?.length).eql(1000);
                builder.dispose();
            });
        }
    });

    describe("the secret of a user token", () => {
        const serverNonce = Buffer.alloc(32, 9);
        const password = Buffer.from("p@ssw0rd-é", "utf-8");
        const curve = { type: "ec" as const, namedCurve: "prime256v1" as const };

        async function makeIdentity(name: string) {
            const cryptoKey = await generatePrivateKey(curve as never);
            const { privPem } = await privateKeyToPEM(cryptoKey);
            const { cert } = await createSelfSignedCertificate({
                privateKey: cryptoKey,
                subject: `CN=aes256gcm-secret-test-${name}`,
                applicationUri: `urn:aes256gcm-secret-test:${name}`,
                purpose: CertificatePurpose.ForApplication
            });
            return { certificate: convertPEMtoDER(cert), privateKey: makePrivateKeyFromPem(privPem) };
        }

        it("A256-7 the receiver reads the secret that the sender made, and refuses a changed one", async () => {
            // Given a policy defined with AES-256-GCM, and the identities of a client and of a server
            const def = definePolicyOfAes256Gcm();
            const securityPolicy = def.securityPolicy;
            const client = await makeIdentity("client");
            const server = await makeIdentity("server");

            // When the client makes the secret
            const serverKey = await makeSignedEphemeralKey(securityPolicy, server.privateKey);
            const encryptedSecret = await makeEccEncryptedSecret({
                securityPolicy,
                secret: password,
                nonce: serverNonce,
                receiverPublicKey: serverKey.publicKey,
                signingKey: client.privateKey
            });
            const readOptions = {
                securityPolicy,
                receiverPublicKey: serverKey.publicKey,
                finish: serverKey.finish,
                senderCertificate: client.certificate,
                expectedNonce: serverNonce
            };

            // Then the server reads it back
            const result = readEccEncryptedSecret(encryptedSecret, readOptions);
            should(result.statusCode).eql(StatusCodes.Good);
            should(result.secret?.toString("utf-8")).eql("p@ssw0rd-é");

            // and a secret with a changed byte is refused
            const changed = Buffer.from(encryptedSecret);
            changed[changed.length - 1] ^= 0x01;
            const refused = readEccEncryptedSecret(changed, readOptions);
            should(refused.statusCode.isGood()).eql(false);
            should(refused.secret).eql(undefined);
        });
    });
});

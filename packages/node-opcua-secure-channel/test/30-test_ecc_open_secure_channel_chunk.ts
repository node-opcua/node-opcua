import "mocha";
import {
    CertificatePurpose,
    convertPEMtoDER,
    createSelfSignedCertificate,
    ecKeyOperationsFromPrivateKey,
    generatePrivateKey,
    type IEcKeyOperations,
    keyOperationsFromPrivateKey,
    makePrivateKeyFromPem,
    makeSHA1Thumbprint,
    privateKeyToPEM
} from "node-opcua-crypto";
import {
    AsymmetricAlgorithmSecurityHeader,
    MessageSecurityMode,
    OpenSecureChannelRequest,
    SecurityTokenRequestType,
    SymmetricAlgorithmSecurityHeader
} from "node-opcua-service-secure-channel";
import { StatusCodes } from "node-opcua-status-code";
import { helloMessage1 } from "node-opcua-transport/testFixtures.js";
import { TransportPairDirect } from "node-opcua-transport/testHelpers.js";
import should from "should";
import {
    ClientSecureChannelLayer,
    type CryptoFactory,
    coerceSecurityPolicy,
    computeDerivedKeys,
    fromURI,
    getAsymmetricKeyType,
    getCryptoFactory,
    getSecureChannelNonceLength,
    hasAsymmetricEncryption,
    MessageBuilder,
    MessageChunker,
    makeOpenSecureChannelSecurityOptions,
    type SecureMessageData,
    SecurityPolicy,
    ServerSecureChannelLayer,
    type ServerSecureChannelParent,
    usesLegacySequenceNumbers
} from "../source/index.js";
import type { ChunkMessageParameters } from "../source/message_chunker.js";
import { SecureChunkWriter } from "../source/secure_chunk_writer.js";
import { SequenceNumberGenerator } from "../source/sequence_number_generator.js";
import { chunkWithChunker } from "./helpers/chunk_reference.js";

// The OpenSecureChannel message of the policy ECC_nistP256 (OPC 10000-6, 6.8.1): it is signed with
// ECDSA and it is not encrypted, whatever the security mode. No transport and no server: a
// MessageChunker writes the chunks and a MessageBuilder reads them.

const chunkSize = 8192;
const channelId = 31;
const policy = SecurityPolicy.ECC_nistP256;

interface Identity {
    privateKeyPem: string;
    certificate: Buffer;
}

async function makeIdentity(
    algorithm: number | { type: "ec"; namedCurve: "prime256v1" | "secp384r1" },
    name: string
): Promise<Identity> {
    const cryptoKey = await generatePrivateKey(algorithm as never);
    const { privPem } = await privateKeyToPEM(cryptoKey);
    const { cert } = await createSelfSignedCertificate({
        privateKey: cryptoKey,
        subject: `CN=ecc-chunk-test-${name}`,
        applicationUri: `urn:ecc-chunk-test-${name}`,
        purpose: CertificatePurpose.ForApplication
    });
    return { privateKeyPem: privPem, certificate: convertPEMtoDER(cert) };
}

function factory(): CryptoFactory {
    const cryptoFactory = getCryptoFactory(policy);
    if (!cryptoFactory) {
        throw new Error("no crypto factory for ECC_nistP256");
    }
    return cryptoFactory;
}

function ecOps(identity: Identity): IEcKeyOperations {
    return ecKeyOperationsFromPrivateKey(makePrivateKeyFromPem(identity.privateKeyPem));
}

/** A view of key operations with no synchronous form, as a remote provider has. */
function asAsyncOnly(ops: IEcKeyOperations): IEcKeyOperations {
    return { sign: ops.sign.bind(ops), getKeyMetadata: ops.getKeyMetadata.bind(ops) };
}

function makeRequest(): OpenSecureChannelRequest {
    return new OpenSecureChannelRequest({
        clientProtocolVersion: 0,
        requestType: SecurityTokenRequestType.Issue,
        securityMode: MessageSecurityMode.SignAndEncrypt,
        clientNonce: Buffer.alloc(64, 0x5a),
        requestedLifetime: 600000
    });
}

function makeParams(
    header: AsymmetricAlgorithmSecurityHeader,
    security: SecureMessageData,
    requestId: number
): ChunkMessageParameters {
    return {
        channelId,
        securityHeader: header,
        securityOptions: {
            channelId,
            chunkSize,
            requestId,
            sequenceHeaderSize: 0,
            ...security
        }
    };
}

describe("the policy ECC_nistP256 in the table of policies", () => {
    it("ECC-P1 has a name, a URI, and says what its OpenSecureChannel message is", () => {
        should(policy).eql("http://opcfoundation.org/UA/SecurityPolicy#ECC_nistP256");
        should(fromURI(policy)).eql(policy);
        should(coerceSecurityPolicy("ECC_nistP256")).eql(policy);

        const cryptoFactory = factory();
        should(getAsymmetricKeyType(cryptoFactory)).eql("ec");
        should(hasAsymmetricEncryption(cryptoFactory)).eql(false);
        // the public key of an ephemeral key on P-256: x then y
        should(getSecureChannelNonceLength(cryptoFactory)).eql(64);
        should(usesLegacySequenceNumbers(cryptoFactory)).eql(false);
        should(cryptoFactory.certificateCurves).eql(["prime256v1"]);
        should(cryptoFactory.ecdsaSignParams).eql({ hash: "SHA-256" });
        // after the keys are derived: AES-128-CBC and HMAC-SHA256
        should(cryptoFactory.symmetricEncryptionAlgorithm).eql("aes-128-cbc");
        should(cryptoFactory.derivedSignatureKeyLength).eql(32);
        should(cryptoFactory.derivedEncryptionKeyLength).eql(16);
    });

    it("ECC-P2 has no asymmetric encryption", () => {
        const cryptoFactory = factory();
        should(() => cryptoFactory.asymmetricEncrypt(Buffer.alloc(16), null as never)).throw(/has no asymmetric encryption/);
        should(() => cryptoFactory.asymmetricDecrypt(Buffer.alloc(16), null as never)).throw(/has no asymmetric encryption/);
    });

    it("ECC-P3 the RSA policies keep the earlier rule for sequence numbers", () => {
        for (const securityPolicy of [SecurityPolicy.Basic256Sha256, SecurityPolicy.Aes256_Sha256_RsaPss]) {
            const cryptoFactory = getCryptoFactory(securityPolicy);
            should(cryptoFactory && usesLegacySequenceNumbers(cryptoFactory)).eql(true);
        }
    });
});

describe("the OpenSecureChannel message of ECC_nistP256", () => {
    let sender: Identity;
    let receiver: Identity;
    let onP384: Identity;
    let rsa: Identity;

    before(async () => {
        sender = await makeIdentity({ type: "ec", namedCurve: "prime256v1" }, "sender");
        receiver = await makeIdentity({ type: "ec", namedCurve: "prime256v1" }, "receiver");
        onP384 = await makeIdentity({ type: "ec", namedCurve: "secp384r1" }, "p384");
        rsa = await makeIdentity(2048, "rsa");
    });

    function header(identity: Identity = sender): AsymmetricAlgorithmSecurityHeader {
        return new AsymmetricAlgorithmSecurityHeader({
            securityPolicyUri: policy,
            senderCertificate: identity.certificate,
            // the thumbprint is there, and the message is not encrypted
            receiverCertificateThumbprint: makeSHA1Thumbprint(receiver.certificate)
        });
    }

    it("ECC-O1 the options sign with ECDSA and do not encrypt", () => {
        const cryptoFactory = factory();

        const options = makeOpenSecureChannelSecurityOptions(cryptoFactory, ecOps(sender), null, null);

        should(options.signOnly).eql(true);
        should(options.signatureLength).eql(64);
        should(options.plainBlockSize).eql(0);
        should(options.cipherBlockSize).eql(0);
        should(options.signBufferAsyncFunc).be.undefined();
        const encrypt = options.encryptBufferFunc as (chunk: Buffer) => Buffer;
        should(() => encrypt(Buffer.alloc(16))).throw(/has no asymmetric encryption/);

        // the signature is r then s, and the policy verifies it with the certificate of the sender
        const chunk = Buffer.from("the bytes of a chunk");
        const sign = options.signBufferFunc as (chunk: Buffer) => Buffer;
        const signature = sign(chunk);
        should(signature.length).eql(64);
        should(cryptoFactory.asymmetricVerify(chunk, signature, sender.certificate)).eql(true);
        should(cryptoFactory.asymmetricVerify(chunk, signature, receiver.certificate)).eql(false);
        should(cryptoFactory.asymmetricVerify(Buffer.from("other bytes"), signature, sender.certificate)).eql(false);
    });

    it("ECC-O2 a provider with no synchronous form signs asynchronously, with the metadata given by the caller", async () => {
        const cryptoFactory = factory();
        const asyncOps = asAsyncOnly(ecOps(sender));

        const options = makeOpenSecureChannelSecurityOptions(cryptoFactory, asyncOps, null, await asyncOps.getKeyMetadata());

        should(options.signBufferFunc).be.undefined();
        const sign = options.signBufferAsyncFunc as (chunk: Buffer) => Promise<Buffer>;
        const chunk = Buffer.from("the bytes of a chunk");
        should(cryptoFactory.asymmetricVerify(chunk, await sign(chunk), sender.certificate)).eql(true);

        should(() => makeOpenSecureChannelSecurityOptions(cryptoFactory, asyncOps, null, null)).throw(/key metadata not resolved/);
    });

    it("ECC-O3 refuses the operations of an RSA key, and a key on another curve", () => {
        const cryptoFactory = factory();
        const rsaOps = keyOperationsFromPrivateKey(makePrivateKeyFromPem(rsa.privateKeyPem));

        should(() => makeOpenSecureChannelSecurityOptions(cryptoFactory, rsaOps, null, null)).throw(
            /needs the operations of a key on an elliptic curve/
        );
        should(() => makeOpenSecureChannelSecurityOptions(cryptoFactory, ecOps(onP384), null, null)).throw(
            /is on the curve secp384r1/
        );
        // and an RSA policy refuses the operations of a key on a curve
        const rsaFactory = getCryptoFactory(SecurityPolicy.Basic256Sha256) as CryptoFactory;
        should(() => makeOpenSecureChannelSecurityOptions(rsaFactory, ecOps(sender), null, null)).throw(
            /needs the operations of an RSA key/
        );
    });

    it("ECC-O4 a writer takes a message that is only signed in the mode SignAndEncrypt, when the options say so", () => {
        const options = makeOpenSecureChannelSecurityOptions(factory(), ecOps(sender), null, null);

        should(SecureChunkWriter.supports(MessageSecurityMode.SignAndEncrypt, options)).eql(true);
        should(SecureChunkWriter.supports(MessageSecurityMode.Sign, options)).eql(true);
        // without the mark, no encryption in the mode SignAndEncrypt is refused, as before
        should(SecureChunkWriter.supports(MessageSecurityMode.SignAndEncrypt, { ...options, signOnly: false })).eql(false);
    });

    /** writes a request with a chunker and gives the chunks to a builder; resolves with what the builder said */
    async function roundTrip(
        securityMode: MessageSecurityMode,
        security: SecureMessageData,
        senderHeader: AsymmetricAlgorithmSecurityHeader,
        change?: (chunk: Buffer) => Buffer,
        acceptSignedOnlyOpenSecureChannel = true
    ): Promise<{ received: OpenSecureChannelRequest[]; errors: string[]; chunks: Buffer[]; sequenceNumbers: number[] }> {
        const messageBuilder = new MessageBuilder(
            { getDerivedKey: () => null },
            {
                name: "MessageBuilder",
                maxMessageSize: 1024 * 1024,
                maxChunkSize: chunkSize,
                maxChunkCount: 10,
                acceptSignedOnlyOpenSecureChannel
            }
        );
        messageBuilder.setSecurity(securityMode, policy);
        const received: OpenSecureChannelRequest[] = [];
        const errors: string[] = [];
        const sequenceNumbers: number[] = [];
        const settled = new Promise<void>((resolve) => {
            messageBuilder.on("message", (message) => {
                received.push(message as OpenSecureChannelRequest);
                sequenceNumbers.push(messageBuilder.sequenceHeader?.sequenceNumber ?? -1);
                resolve();
            });
            messageBuilder.on("error", (err) => {
                errors.push(err.message);
                resolve();
            });
        });
        const chunker = new MessageChunker({ securityMode });
        const { statusCode, chunks } = await chunkWithChunker(chunker, "OPN", makeParams(senderHeader, security, 1), makeRequest());
        should(statusCode).eql(StatusCodes.Good);
        for (const chunk of chunks) {
            await messageBuilder.feed(change ? change(chunk) : chunk);
        }
        await settled;
        messageBuilder.dispose();
        return { received, errors, chunks, sequenceNumbers };
    }

    for (const securityMode of [MessageSecurityMode.Sign, MessageSecurityMode.SignAndEncrypt]) {
        for (const async of [false, true]) {
            const name = `${MessageSecurityMode[securityMode]}${async ? ", asynchronous signer" : ""}`;
            it(`ECC-C1 a MessageBuilder reads the chunk back: ${name}`, async () => {
                // Given the options of a sender whose key is on P-256
                const ops = async ? asAsyncOnly(ecOps(sender)) : ecOps(sender);
                const security = makeOpenSecureChannelSecurityOptions(
                    factory(),
                    ops,
                    null,
                    async ? await ops.getKeyMetadata() : null
                );

                // When the request is written and read
                const { received, errors, chunks, sequenceNumbers } = await roundTrip(securityMode, security, header());

                // Then the builder gives the request, and the chunk was not encrypted: the body is
                // readable in it, and it ends with a signature of 64 bytes with no padding before it
                should(errors).eql([]);
                should(received.length).eql(1);
                should(received[0].clientNonce).eql(makeRequest().clientNonce);
                should(chunks.length).eql(1);
                should(chunks[0].includes(Buffer.alloc(64, 0x5a))).eql(true);
                // And the first sequence number of a channel of this policy is 0
                should(sequenceNumbers).eql([0]);
            });
        }
    }

    it("ECC-C0 a MessageBuilder does not read the chunk unless its owner turned it on", async () => {
        // Given a correct chunk, and a builder made with no option, as a server and a client make it
        const security = makeOpenSecureChannelSecurityOptions(factory(), ecOps(sender), null, null);

        const { received, errors } = await roundTrip(MessageSecurityMode.SignAndEncrypt, security, header(), undefined, false);

        // Then the chunk is refused before its certificate and its signature are looked at
        should(received).eql([]);
        should(errors.length).eql(1);
        should(errors[0]).match(/the OpenSecureChannel message of the policy .*ECC_nistP256 is not implemented/);
    });

    it("ECC-C5 a chunk with no thumbprint of the receiver certificate is refused", async () => {
        const security = makeOpenSecureChannelSecurityOptions(factory(), ecOps(sender), null, null);
        const noThumbprint = new AsymmetricAlgorithmSecurityHeader({
            securityPolicyUri: policy,
            senderCertificate: sender.certificate,
            receiverCertificateThumbprint: null
        });

        const { received, errors } = await roundTrip(MessageSecurityMode.SignAndEncrypt, security, noThumbprint);

        should(received).eql([]);
        should(errors[0]).match(/Expecting a receiverCertificateThumbprint/);
    });

    it("ECC-C6 the policy signs with a private key on its curve only", () => {
        const cryptoFactory = factory();
        const buffer = Buffer.from("the bytes of a chunk");

        const signature = cryptoFactory.asymmetricSign(buffer, makePrivateKeyFromPem(sender.privateKeyPem));
        should(cryptoFactory.asymmetricVerify(buffer, signature, sender.certificate)).eql(true);

        for (const identity of [rsa, onP384]) {
            should(() => cryptoFactory.asymmetricSign(buffer, makePrivateKeyFromPem(identity.privateKeyPem))).throw(
                /signs with a private key on prime256v1/
            );
        }
    });

    it("ECC-C7 a message with a symmetric security header cannot be only signed", async () => {
        // Given the options of an OpenSecureChannel message of the policy: signOnly, no encryption
        const security = makeOpenSecureChannelSecurityOptions(factory(), ecOps(sender), null, null);
        should(security.signOnly).eql(true);
        const chunker = new MessageChunker({ securityMode: MessageSecurityMode.SignAndEncrypt });

        // When they are given for a MSG message
        const { statusCode, chunks } = await chunkWithChunker(
            chunker,
            "MSG",
            {
                channelId,
                securityHeader: new SymmetricAlgorithmSecurityHeader({ tokenId: 1 }),
                securityOptions: { channelId, chunkSize, requestId: 1, sequenceHeaderSize: 0, ...security }
            },
            makeRequest()
        );

        // Then nothing is written
        should(statusCode).not.eql(StatusCodes.Good);
        should(chunks).eql([]);
    });

    it("ECC-C2 a chunk with one changed byte is refused", async () => {
        const security = makeOpenSecureChannelSecurityOptions(factory(), ecOps(sender), null, null);

        // a byte of the body, then a byte of the signature
        for (const position of [-100, -1]) {
            const { received, errors } = await roundTrip(MessageSecurityMode.SignAndEncrypt, security, header(), (chunk) => {
                const changed = Buffer.from(chunk);
                changed[changed.length + position] ^= 0x01;
                return changed;
            });
            should(received).eql([]);
            should(errors.length).eql(1);
            should(errors[0]).match(/Invalid packet signature/);
        }
    });

    it("ECC-C3 a chunk signed with another key than the key of the sender certificate is refused", async () => {
        // the header carries the certificate of the sender, and the receiver signs
        const security = makeOpenSecureChannelSecurityOptions(factory(), ecOps(receiver), null, null);

        const { received, errors } = await roundTrip(MessageSecurityMode.SignAndEncrypt, security, header(sender));

        should(received).eql([]);
        should(errors[0]).match(/Invalid packet signature/);
    });

    it("ECC-C4 a sender certificate with an RSA key, or on another curve, is refused", async () => {
        const security = makeOpenSecureChannelSecurityOptions(factory(), ecOps(sender), null, null);

        for (const identity of [rsa, onP384]) {
            const { received, errors } = await roundTrip(MessageSecurityMode.SignAndEncrypt, security, header(identity));
            should(received).eql([]);
            should(errors[0]).match(/Invalid packet signature/);
        }
    });
});

describe("a server and the policy ECC_nistP256", () => {
    it("ECC-V1 a server layer opens no channel for an OpenSecureChannel chunk of the policy", async () => {
        // Given a server layer after HEL and ACK
        const identity = await makeIdentity({ type: "ec", namedCurve: "prime256v1" }, "peer");
        const transportPair = new TransportPairDirect();
        const serverSecureChannel = new ServerSecureChannelLayer({
            parent: null as unknown as ServerSecureChannelParent,
            timeout: 1000
        });
        const fromServer: Buffer[] = [];
        let aborted = false;
        transportPair.client.on("data", (data: Buffer) => fromServer.push(Buffer.from(data)));
        serverSecureChannel.on("abort", () => {
            aborted = true;
        });
        const initialised = new Promise<void>((resolve, reject) => {
            serverSecureChannel.init(transportPair.server, (err) => (err ? reject(err) : resolve()));
        });
        await new Promise((resolve) => setTimeout(resolve, 10));
        transportPair.client.write(helloMessage1);
        await initialised;

        // When a peer sends a correct OpenSecureChannel chunk of the policy
        const security = makeOpenSecureChannelSecurityOptions(factory(), ecOps(identity), null, null);
        const chunker = new MessageChunker({ securityMode: MessageSecurityMode.SignAndEncrypt });
        const { chunks } = await chunkWithChunker(
            chunker,
            "OPN",
            {
                channelId: 0,
                securityHeader: new AsymmetricAlgorithmSecurityHeader({
                    securityPolicyUri: policy,
                    senderCertificate: identity.certificate,
                    receiverCertificateThumbprint: makeSHA1Thumbprint(identity.certificate)
                }),
                securityOptions: { channelId: 0, chunkSize, requestId: 1, sequenceHeaderSize: 0, ...security }
            },
            makeRequest()
        );
        for (const chunk of chunks) {
            transportPair.client.write(chunk);
        }

        // Then the server answers with an error message or ends the connection, and no channel is open
        const start = Date.now();
        while (!aborted && !fromServer.some((data) => data.subarray(0, 3).toString("latin1") === "ERR")) {
            if (Date.now() - start > 5000) {
                throw new Error("the server did not refuse the OpenSecureChannel chunk");
            }
            await new Promise((resolve) => setTimeout(resolve, 20));
        }
        should(serverSecureChannel.isOpened).eql(false);

        await new Promise<void>((resolve) => {
            serverSecureChannel.close(() => {
                serverSecureChannel.dispose();
                resolve();
            });
        });
    });
});

describe("a client and the policy ECC_nistP256", () => {
    it("ECC-L1 a client does not open a SecureChannel with the policy yet, and it sends nothing", async () => {
        // the OpenSecureChannel message of the policy can be made and read; the rest of the handshake
        // is not there, so the client refuses before it connects
        const identity = await makeIdentity({ type: "ec", namedCurve: "prime256v1" }, "client");
        const clientChannel = new ClientSecureChannelLayer({
            connectionStrategy: { maxDelay: 100, maxRetry: 0 },
            parent: {
                getCertificate: () => identity.certificate,
                getCertificateChain: () => [identity.certificate],
                getPrivateKey: () => makePrivateKeyFromPem(identity.privateKeyPem)
            },
            securityMode: MessageSecurityMode.SignAndEncrypt,
            securityPolicy: policy,
            serverCertificate: identity.certificate
        });
        let sent = 0;
        clientChannel.on("send_chunk", () => {
            sent++;
        });

        const err = await new Promise<Error | undefined>((resolve) => {
            // the port is not used: the client refuses before it connects
            clientChannel.create("opc.tcp://localhost:1", (e?: Error) => resolve(e));
        });

        should(err?.message).match(/a SecureChannel cannot be opened with the security policy .*ECC_nistP256 yet/);
        should(sent).eql(0);
        clientChannel.dispose();
    });
});

describe("a MessageBuilder and the header of an OpenSecureChannel chunk", () => {
    it("ECC-H1 a policy that is not known is refused with BadSecurityChecksFailed", async () => {
        const chunker = new MessageChunker({ securityMode: MessageSecurityMode.None });
        const { chunks } = await chunkWithChunker(
            chunker,
            "OPN",
            {
                channelId: 0,
                securityHeader: new AsymmetricAlgorithmSecurityHeader({
                    securityPolicyUri: "http://opcfoundation.org/UA/SecurityPolicy#NotAPolicy"
                }),
                securityOptions: {
                    channelId: 0,
                    chunkSize,
                    requestId: 1,
                    sequenceHeaderSize: 0,
                    signatureLength: 0,
                    plainBlockSize: 0,
                    cipherBlockSize: 0
                }
            },
            makeRequest()
        );
        const messageBuilder = new MessageBuilder(
            { getDerivedKey: () => null },
            { name: "MessageBuilder", maxMessageSize: 1024 * 1024, maxChunkSize: chunkSize, maxChunkCount: 10 }
        );
        const errors: { message: string; statusCode: string }[] = [];
        messageBuilder.on("error", (err, statusCode) => errors.push({ message: err.message, statusCode: statusCode.name }));

        await messageBuilder.feed(chunks[0]);

        should(errors.length).eql(1);
        should(errors[0].message).match(/Invalid Security Policy \(1\)/);
        should(errors[0].statusCode).eql("BadSecurityChecksFailed");
        messageBuilder.dispose();
    });
});

describe("a MessageBuilder and the sequence number that follows the largest one", () => {
    /**
     * writes one signed MSG chunk for each of these sequence numbers, and gives them to a builder of
     * this policy; returns what the builder said
     */
    async function read(securityPolicy: SecurityPolicy, numbers: number[]): Promise<{ messages: number; errors: string[] }> {
        const cryptoFactory = getCryptoFactory(securityPolicy) as CryptoFactory;
        const keys = computeDerivedKeys(cryptoFactory, Buffer.alloc(32, 1), Buffer.alloc(32, 2)).derivedServerKeys;
        if (!keys) {
            throw new Error("no derived keys");
        }
        const generator = new SequenceNumberGenerator();
        const writer = new SecureChunkWriter({
            channelId,
            tokenId: 1,
            securityMode: MessageSecurityMode.Sign,
            derivedKeys: keys,
            chunkSize,
            maxMessageSize: 0,
            maxChunkCount: 0,
            sequenceNumberGenerator: generator
        });
        const messageBuilder = new MessageBuilder(
            { getDerivedKey: () => keys },
            { name: "MessageBuilder", maxMessageSize: 1024 * 1024, maxChunkSize: chunkSize, maxChunkCount: 10 }
        );
        messageBuilder.setSecurity(MessageSecurityMode.Sign, securityPolicy);
        let messages = 0;
        const errors: string[] = [];
        messageBuilder.on("message", () => {
            messages++;
        });
        messageBuilder.on("error", (err) => errors.push(err.message));
        let requestId = 0;
        for (const sequenceNumber of numbers) {
            generator._set(sequenceNumber);
            const chunks: Buffer[] = [];
            writer.writeMessage("MSG", ++requestId, makeRequest(), (chunk) => chunks.push(Buffer.from(chunk)));
            for (const chunk of chunks) {
                await messageBuilder.feed(chunk);
            }
        }
        messageBuilder.dispose();
        return { messages, errors };
    }

    const largestWithEarlierRule = 0xffffffff - 1024;

    it("ECC-S3 with the earlier rule, a number below 1024 follows a number above UInt32.MaxValue - 1024", async () => {
        const rsaPolicy = SecurityPolicy.Basic256Sha256;
        should(await read(rsaPolicy, [largestWithEarlierRule - 1, largestWithEarlierRule, 1, 2])).eql({ messages: 4, errors: [] });
        should(await read(rsaPolicy, [0xffffffff, 0])).eql({ messages: 2, errors: [] });

        // not a number of 1024 or more, and not before the limit is reached
        should((await read(rsaPolicy, [largestWithEarlierRule, 1024])).errors[0]).match(/Invalid Sequence Number/);
        should((await read(rsaPolicy, [5000, 1])).errors[0]).match(/Invalid Sequence Number/);
    });

    it("ECC-S4 with the other rule, 0 follows the largest UInt32 and nothing else does", async () => {
        should(await read(policy, [0xfffffffe, 0xffffffff, 0, 1])).eql({ messages: 4, errors: [] });

        should((await read(policy, [0xffffffff, 1])).errors[0]).match(/Invalid Sequence Number/);
        should((await read(policy, [largestWithEarlierRule, 1])).errors[0]).match(/Invalid Sequence Number/);
    });
});

describe("sequence numbers of a policy that does not have the earlier rule", () => {
    it("ECC-S5 the rule cannot change after a number was taken", () => {
        const generator = new SequenceNumberGenerator();
        generator.next();
        should(() => generator.useLegacyRule(false)).throw(/cannot change after a sequence number was taken/);
    });

    it("ECC-S1 the generator starts at 0 and goes back to 0 after the largest UInt32", () => {
        const generator = new SequenceNumberGenerator();
        generator.useLegacyRule(false);
        should(generator.next()).eql(0);
        should(generator.next()).eql(1);

        generator._set(0xffffffff);
        should(generator.next()).eql(0xffffffff);
        should(generator.next()).eql(0);
        should(generator.next()).eql(1);
    });

    it("ECC-S2 the generator keeps the earlier rule when nothing is said", () => {
        const generator = new SequenceNumberGenerator();
        should(generator.next()).eql(1);

        generator._set(SequenceNumberGenerator.MAXVALUE);
        should(generator.next()).eql(SequenceNumberGenerator.MAXVALUE);
        should(generator.next()).eql(1);

        // the same rule again changes nothing
        generator.useLegacyRule(true);
        should(generator.next()).eql(2);
    });
});

import { BinaryStream } from "node-opcua-binary-stream";
import { makeSHA1Thumbprint, readCertificateChain } from "node-opcua-crypto";
import { AsymmetricAlgorithmSecurityHeader, MessageSecurityMode } from "node-opcua-service-secure-channel";
import type { StatusCode } from "node-opcua-status-code";
import { getFixture } from "node-opcua-test-fixtures";
import { StatusCodes2 } from "node-opcua-transport";
import should from "should";

import { type IDerivedKeyProvider, MessageBuilder, SecurityPolicy } from "../dist/source/index.js";

const senderCertificate = readCertificateChain(getFixture("certs/client_cert_1024.pem"))[0];
const receiverCertificate = readCertificateChain(getFixture("certs/server_cert_1024.pem"))[0];

const derivedKeyProvider: IDerivedKeyProvider = {
    getDerivedKey() {
        return null;
    }
};

/** a counter on every key operation the message builder may ask for */
function makeSpiedKeyOperations() {
    const calls: string[] = [];
    const spy = (name: string) => () => {
        calls.push(name);
        throw new Error(`key operation ${name} must not be called`);
    };
    const keyOperations = {
        decryptBlockSync: spy("decryptBlockSync"),
        getKeyMetadataSync: spy("getKeyMetadataSync"),
        decryptBlock: spy("decryptBlock"),
        getKeyMetadata: spy("getKeyMetadata"),
        signSync: spy("signSync"),
        sign: spy("sign")
    };
    return { calls, keyOperations: keyOperations as unknown as ConstructorParameters<typeof MessageBuilder>[1]["keyOperations"] };
}

/** an OPN chunk, with a valid-looking asymmetric header and an opaque encrypted body */
function makeOpnChunk(isFinal: "F" | "C", bodySize: number): Buffer {
    const header = new AsymmetricAlgorithmSecurityHeader({
        securityPolicyUri: SecurityPolicy.Basic256Sha256,
        senderCertificate,
        receiverCertificateThumbprint: makeSHA1Thumbprint(receiverCertificate)
    });
    const stream = new BinaryStream(Buffer.alloc(16 * 1024));
    header.encode(stream);
    const headerBuffer = stream.buffer.subarray(0, stream.length);

    const length = 12 + headerBuffer.length + bodySize;
    const chunk = Buffer.alloc(length);
    chunk.write("OPN", 0, "latin1");
    chunk.write(isFinal, 3, "latin1");
    chunk.writeUInt32LE(length, 4);
    chunk.writeUInt32LE(1, 8); // secure channel id
    headerBuffer.copy(chunk, 12);
    chunk.fill(0xa5, 12 + headerBuffer.length);
    return chunk;
}

function makeBuilder() {
    const { calls, keyOperations } = makeSpiedKeyOperations();
    const builder = new MessageBuilder(derivedKeyProvider, {
        name: "OpnFinalChunk",
        maxMessageSize: 4 * 1024 * 1024,
        maxChunkSize: 512 * 1024,
        maxChunkCount: 100,
        keyOperations
    });
    builder.setSecurity(MessageSecurityMode.SignAndEncrypt, SecurityPolicy.Basic256Sha256);
    const errors: { message: string; statusCode: StatusCode }[] = [];
    builder.on("error", (err: Error, statusCode: StatusCode) => {
        errors.push({ message: err.message, statusCode });
    });
    return { builder, calls, errors };
}

describe("MessageBuilder reads an OPN message as one final chunk", () => {
    it("OPN-FC-1 refuses an OPN chunk that is not final, before it decrypts it", async () => {
        const { builder, calls, errors } = makeBuilder();

        await builder.feed(makeOpnChunk("C", 256));

        should(errors.length).eql(1);
        should(errors[0].statusCode.name).eql(StatusCodes2.BadTcpMessageTypeInvalid.name);
        should(calls).eql([]);
    });

    it("OPN-FC-2 refuses an OPN chunk above the ceiling, before it decrypts it", async () => {
        const { builder, calls, errors } = makeBuilder();

        await builder.feed(makeOpnChunk("F", MessageBuilder.maxOpenSecureChannelChunkSize));

        should(errors.length).eql(1);
        should(errors[0].statusCode.name).eql(StatusCodes2.BadTcpMessageTooLarge.name);
        should(calls).eql([]);
    });

    it("OPN-FC-3 still decrypts a single final OPN chunk within the ceiling", async () => {
        const { builder, calls } = makeBuilder();

        await builder.feed(makeOpnChunk("F", 256));

        // the chunk reaches the decryption: the spied key operations are asked for it
        should(calls.length).be.greaterThan(0);
    });
});

import { randomBytes } from "node:crypto";
import type { DerivedKeys } from "node-opcua-crypto";
import { DataValue } from "node-opcua-data-value";
import { MessageSecurityMode, SymmetricAlgorithmSecurityHeader } from "node-opcua-service-secure-channel";
import { type StatusCode, StatusCodes } from "node-opcua-status-code";
import { StatusCodes2, TCPErrorMessageReceivedError } from "node-opcua-transport";
import { ReadResponse, ResponseHeader } from "node-opcua-types";
import { DataType, Variant } from "node-opcua-variant";
import should from "should";
import {
    computeDerivedKeys,
    getCryptoFactory,
    getOptionsForSymmetricSignAndEncrypt,
    type IDerivedKeyProvider,
    MessageBuilder,
    MessageChunker,
    SecurityPolicy
} from "../source/index.js";
import type { ChunkMessageParameters } from "../source/message_chunker.js";
import { chunkWithChunker } from "./helpers/chunk_reference.js";

//
// HEL, ACK and ERR are connection messages (OPC 10000-6 7.1.2.2 and 7.1.3): they are never a chunk of a
// message of a SecureChannel.
//

const chunkSize = 8192;
const channelId = 11;
const tokenId = 3;
const serverNonce = randomBytes(32);
const clientNonce = randomBytes(32);

const cases: [string, MessageSecurityMode, SecurityPolicy][] = [
    ["None", MessageSecurityMode.None, SecurityPolicy.None],
    ["Sign", MessageSecurityMode.Sign, SecurityPolicy.Basic256Sha256],
    ["SignAndEncrypt", MessageSecurityMode.SignAndEncrypt, SecurityPolicy.Basic256Sha256]
];

/** a fresh copy of the keys: the symmetric cipher keeps its chain per key object */
function keysOf(securityMode: MessageSecurityMode, securityPolicy: SecurityPolicy): DerivedKeys | null {
    if (securityMode === MessageSecurityMode.None) return null;
    const cryptoFactory = getCryptoFactory(securityPolicy);
    if (!cryptoFactory) throw new Error(`no crypto factory for ${securityPolicy}`);
    const keys = computeDerivedKeys(cryptoFactory, serverNonce, clientNonce).derivedServerKeys;
    if (!keys) throw new Error("no derived keys");
    return keys;
}

async function makeMessageChunks(securityMode: MessageSecurityMode, securityPolicy: SecurityPolicy, payloadLength: number) {
    const keys = keysOf(securityMode, securityPolicy);
    const params: ChunkMessageParameters = {
        channelId,
        securityHeader: new SymmetricAlgorithmSecurityHeader({ tokenId }),
        securityOptions: {
            channelId,
            chunkSize,
            requestId: 1,
            signatureLength: 0,
            plainBlockSize: 0,
            cipherBlockSize: 0,
            sequenceHeaderSize: 0,
            ...(keys ? getOptionsForSymmetricSignAndEncrypt(securityMode, keys) : null)
        }
    };
    const message = new ReadResponse({
        responseHeader: new ResponseHeader({ requestHandle: 1 }),
        results: [
            new DataValue({
                value: new Variant({ dataType: DataType.ByteString, value: Buffer.alloc(payloadLength, 0xab) }),
                statusCode: StatusCodes.Good
            })
        ]
    });
    const { chunks } = await chunkWithChunker(new MessageChunker({ securityMode }), "MSG", params, message);
    return chunks;
}

function makeBuilder(securityMode: MessageSecurityMode, securityPolicy: SecurityPolicy) {
    const keys = keysOf(securityMode, securityPolicy);
    const derivedKeyProvider: IDerivedKeyProvider = { getDerivedKey: () => keys };
    const builder = new MessageBuilder(derivedKeyProvider, {
        name: "ConnectionMessages",
        maxMessageSize: 1024 * 1024,
        maxChunkSize: chunkSize,
        maxChunkCount: 10
    });
    builder.setSecurity(securityMode, securityPolicy);
    const errors: { error: Error; statusCode: StatusCode; requestId: number | null }[] = [];
    const messages: ReadResponse[] = [];
    builder.on("error", (error: Error, statusCode: StatusCode, requestId: number | null) => {
        errors.push({ error, statusCode, requestId });
    });
    builder.on("message", (message) => messages.push(message as ReadResponse));
    return { builder, errors, messages };
}

function makeChunk(type: string, ...parts: Buffer[]): Buffer {
    const chunk = Buffer.concat([Buffer.alloc(8), ...parts]);
    chunk.write(type, 0, "latin1");
    chunk.writeUInt32LE(chunk.length, 4);
    return chunk;
}

function uint32(...values: number[]): Buffer {
    const buffer = Buffer.alloc(4 * values.length);
    for (let index = 0; index < values.length; index++) buffer.writeUInt32LE(values[index], 4 * index);
    return buffer;
}

/** the body of an Error Message: StatusCode and Reason */
function errorBody(): Buffer {
    const reason = Buffer.from("some reason");
    return Buffer.concat([uint32(StatusCodes.BadTcpInternalError.value, reason.length), reason]);
}

function makeConnectionChunk(type: string): Buffer {
    return type.startsWith("ERR") ? makeChunk(type, errorBody()) : makeChunk(type, uint32(channelId));
}

describe("MessageBuilder and the connection messages HEL, ACK and ERR", () => {
    for (const [name, securityMode, securityPolicy] of cases) {
        for (const type of ["HELC", "ACKC", "ERRC", "HELF", "ACKF"]) {
            it(`CM-1 ${name}: refuses a ${type} chunk and processes nothing after it`, async () => {
                const { builder, errors, messages } = makeBuilder(securityMode, securityPolicy);
                const chunks = await makeMessageChunks(securityMode, securityPolicy, 100);

                builder.feed(makeConnectionChunk(type));

                should(errors.length).eql(1);
                should(errors[0].statusCode.name).eql(StatusCodes2.BadTcpMessageTypeInvalid.name);
                should(builder.securityPolicy).eql(securityPolicy);
                should(builder.securityMode).eql(securityMode);

                for (const chunk of chunks) builder.feed(chunk);

                should(messages.length).eql(0);
                should(errors.length).eql(1);
            });
        }

        it(`CM-2 ${name}: an ERR message with IsFinal F is reported as received`, () => {
            const { builder, errors, messages } = makeBuilder(securityMode, securityPolicy);

            builder.feed(makeConnectionChunk("ERRF"));

            should(errors.length).eql(1);
            should(errors[0].error).be.instanceOf(TCPErrorMessageReceivedError);
            should(errors[0].statusCode.name).eql(StatusCodes.BadTcpInternalError.name);
            should(errors[0].requestId).eql(null);
            should(messages.length).eql(0);
        });

        it(`CM-3 ${name}: an abort chunk that follows an error in the same data does not resume the builder`, async () => {
            const { builder, errors, messages } = makeBuilder(securityMode, securityPolicy);
            const chunks = await makeMessageChunks(securityMode, securityPolicy, 100);
            const abort = makeChunk("MSGA", uint32(channelId, tokenId, 1, 1), errorBody());

            builder.feed(Buffer.concat([makeConnectionChunk("HELC"), abort, ...chunks]));

            should(errors.length).eql(1);
            should(messages.length).eql(0);
        });

        it(`CM-4 ${name}: reads a message of several chunks`, async () => {
            const { builder, errors, messages } = makeBuilder(securityMode, securityPolicy);
            const chunks = await makeMessageChunks(securityMode, securityPolicy, 3 * chunkSize);
            should(chunks.length).be.greaterThan(2);

            for (const chunk of chunks) builder.feed(chunk);

            should(errors).eql([]);
            should(messages.length).eql(1);
            should(messages[0].results?.[0].value.value).eql(Buffer.alloc(3 * chunkSize, 0xab));
        });
    }
});

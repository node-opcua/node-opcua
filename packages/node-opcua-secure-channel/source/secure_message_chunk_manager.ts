/**
 * @module node-opcua-secure-channel
 */
import { EventEmitter } from "node:events";
import { assert } from "node-opcua-assert";
import { BinaryStream } from "node-opcua-binary-stream";
import {
    ChunkManager,
    type EncryptBufferFunc,
    type IChunkManagerOptions,
    type Mode,
    SequenceHeader,
    type SignBufferAsyncFunc,
    type SignBufferFunc
} from "node-opcua-chunkmanager";
import { AsymmetricAlgorithmSecurityHeader, SymmetricAlgorithmSecurityHeader } from "node-opcua-service-secure-channel";
import type { SealChunkFunc } from "./aead_chunk.js";
import type { SequenceNumberGenerator } from "./sequence_number_generator.js";

export type SecurityHeader = AsymmetricAlgorithmSecurityHeader | SymmetricAlgorithmSecurityHeader;

export function chooseSecurityHeader(msgType: string): SecurityHeader {
    return msgType === "OPN" ? new AsymmetricAlgorithmSecurityHeader() : new SymmetricAlgorithmSecurityHeader();
}

export type VerifyBufferFunc = (chunk: Buffer) => boolean;

export interface SecureMessageChunkManagerOptions {
    chunkSize: number;
    channelId?: number;
    requestId: number;
    signatureLength: number;
    sequenceHeaderSize: number;
    plainBlockSize: number;
    cipherBlockSize: number;
    encryptBufferFunc?: EncryptBufferFunc;
    signBufferFunc?: SignBufferFunc;
    /** asynchronous signing (remote HSM/KMS key) — finish with {@link SecureMessageChunkManager.endAsync}. */
    signBufferAsyncFunc?: SignBufferAsyncFunc;
    verifyBufferFunc?: VerifyBufferFunc;
    /** true for an OpenSecureChannel message that is signed and not encrypted in every security mode */
    signOnly?: boolean;
    /** seals a chunk in one step, for a policy of authenticated encryption: used by SecureChunkWriter only */
    sealBufferFunc?: SealChunkFunc;
}

/**
 * A ChunkManager that writes the message, security and sequence headers of each chunk.
 *
 * Deprecated: use {@link SecureChunkWriter}, which writes the same bytes, for every message type
 * (OpenSecureChannel and asynchronous signing included), with one call and no event (ADR 0001).
 * MessageChunker no longer uses this class; to be removed in the next major version.
 */
export class SecureMessageChunkManager extends EventEmitter {
    #aborted: boolean;
    private readonly msgType: string;
    private readonly channelId: number;
    readonly #sequenceNumberGenerator: SequenceNumberGenerator;
    readonly #securityHeader: SecurityHeader;
    readonly #sequenceHeader: SequenceHeader;
    readonly #chunkManager: ChunkManager;

    constructor(
        mode: Mode,
        msgType: string,
        channelId: number,
        options: SecureMessageChunkManagerOptions,
        securityHeader: SecurityHeader,
        sequenceNumberGenerator: SequenceNumberGenerator
    ) {
        super();
        this.#aborted = false;

        this.msgType = msgType || "OPN";
        this.channelId = channelId || 0;

        this.#securityHeader = securityHeader;
        this.#sequenceNumberGenerator = sequenceNumberGenerator;

        // the maximum size of a message chunk:
        // Note: OPCUA requires that chunkSize is at least 8192
        options.chunkSize = options.chunkSize || 8192;
        if (options.chunkSize <= 8192) {
            // debugLog("Warning: chunkSize is too small !!!!", options.chunkSize);
        }

        const requestId = options.requestId;
        assert(requestId > 0, "expecting a valid request ID");
        this.#sequenceHeader = new SequenceHeader({ requestId, sequenceNumber: -1 });

        const securityHeaderSize = this.#securityHeader.binaryStoreSize();
        const sequenceHeaderSize = this.#sequenceHeader.binaryStoreSize();
        assert(sequenceHeaderSize === 8);
        const headerSize = 12 + securityHeaderSize;

        const params: IChunkManagerOptions = {
            chunkSize: options.chunkSize,
            headerSize: headerSize,
            writeHeaderFunc: (buffer: Buffer, isLast: boolean, totalLength: number) => {
                let finalC = isLast ? "F" : "C";
                finalC = this.#aborted ? "A" : finalC;
                this.write_header(finalC, buffer, totalLength);
            },

            sequenceHeaderSize,
            writeSequenceHeaderFunc: (buffer) => this.writeSequenceHeader(buffer),

            // ---------------------------------------- Signing stuff
            signBufferFunc: options.signBufferFunc,
            signBufferAsyncFunc: options.signBufferAsyncFunc,
            signatureLength: options.signatureLength,

            // ---------------------------------------- Encrypting stuff
            cipherBlockSize: options.cipherBlockSize,
            encryptBufferFunc: options.encryptBufferFunc,
            plainBlockSize: options.plainBlockSize
        };

        this.#chunkManager = new ChunkManager(mode, params);

        this.#chunkManager.on("chunk", (chunk: Buffer, isLast: boolean) => {
            /**
             * @event chunk
             */
            this.emit("chunk", chunk, isLast || this.#aborted);
        });
    }

    public evaluateTotalLengthAndChunks(bodySize: number): { totalLength: number; chunkCount: number } {
        return this.#chunkManager.evaluateTotalLengthAndChunks(bodySize);
    }

    /** the body bytes one chunk carries, once headers, signature and padding are paid for */
    public get maxBodySize(): number {
        return this.#chunkManager.maxBodySize;
    }

    public write_header(finalC: string, buffer: Buffer, length: number): void {
        const stream = new BinaryStream(buffer);

        // message header --------------------------
        // ---------------------------------------------------------------
        // OPC UA Secure Conversation Message Header : Part 6 page 36
        // MessageType     Byte[3]
        // IsFinal         Byte[1]  C : intermediate, F: Final , A: Final with Error
        // MessageSize     UInt32   The length of the MessageChunk, in bytes. This value includes size of the message header.
        // SecureChannelId UInt32   A unique identifier for the ClientSecureChannelLayer assigned by the server.

        stream.writeUInt8(this.msgType.charCodeAt(0));
        stream.writeUInt8(this.msgType.charCodeAt(1));
        stream.writeUInt8(this.msgType.charCodeAt(2));
        stream.writeUInt8(finalC.charCodeAt(0));

        stream.writeUInt32(length);
        stream.writeUInt32(this.channelId);

        assert(stream.length === 12);

        // write Security Header -----------------
        this.#securityHeader.encode(stream);
    }

    public writeSequenceHeader(buffer: Buffer): void {
        const stream = new BinaryStream(buffer);
        // write Sequence Header -----------------
        this.#sequenceHeader.sequenceNumber = this.#sequenceNumberGenerator.next();
        this.#sequenceHeader.encode(stream);
    }

    public write(buffer: Buffer, length?: number): void {
        length = length || buffer.length;
        this.#chunkManager.write(buffer, length);
    }

    public abort(): void {
        this.#aborted = true;
        this.end();
    }

    public end(): void {
        this.#chunkManager.end();
        this.emit("finished");
    }

    /**
     * `end()` for the asynchronous signing mode: "finished" is emitted only
     * once every chunk has been signed and emitted; rejects with the first
     * signing error.
     */
    public async endAsync(): Promise<void> {
        await this.#chunkManager.endAsync();
        this.emit("finished");
    }
}

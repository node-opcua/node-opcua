/**
 * @module node-opcua-secure-channel
 */

import { types } from "node:util";
import chalk from "chalk";
import { assert } from "node-opcua-assert";
import { decodeExpandedNodeId, decodeString } from "node-opcua-basic-types";
import { BinaryStream } from "node-opcua-binary-stream";
import { SequenceHeader } from "node-opcua-chunkmanager";
import {
    type DerivedKeys,
    decryptBufferWithDerivedKeys,
    type IKeyOperations,
    makeSHA1Thumbprint,
    verifyChunkSignatureWithDerivedKeys
} from "node-opcua-crypto/web";
import { checkDebugFlag, hexDump, make_debugLog, make_warningLog } from "node-opcua-debug";
import { type BaseUAObject, getStandardDataTypeFactory } from "node-opcua-factory";
import type { ExpandedNodeId, NodeId } from "node-opcua-nodeid";
import { analyseExtensionObject } from "node-opcua-packet-analyzer";
import type { PacketInfo } from "node-opcua-packet-assembler";
import {
    AsymmetricAlgorithmSecurityHeader,
    CloseSecureChannelRequest,
    coerceMessageSecurityMode,
    MessageSecurityMode
} from "node-opcua-service-secure-channel";
import { decodeStatusCode, type StatusCode, StatusCodes } from "node-opcua-status-code";
import { doTraceChunk, MessageBuilderBase, type MessageBuilderBaseOptions, StatusCodes2 } from "node-opcua-transport";
import { timestamp } from "node-opcua-utils";
import { isAuthenticatedEncryptionKeys, openChunk } from "./aead_chunk.js";
import { retainEncodedBody } from "./encoded_message_body.js";

import { retainEncodedNodesToWrite } from "./encoded_nodes_to_write.js";
import { SymmetricAlgorithmSecurityHeader } from "./secure_channel_service.js";
import { chooseSecurityHeader, type SecurityHeader } from "./secure_message_chunk_manager.js";
import {
    asymmetricDecryptWithKeyOps,
    asymmetricDecryptWithKeyOpsSync,
    type CryptoFactory,
    coerceSecurityPolicy,
    ecdsaSignatureLengthOfCertificate,
    fromURI,
    getAsymmetricKeyType,
    getCryptoFactory,
    hasAsymmetricEncryption,
    SecurityPolicy,
    usesLegacySequenceNumbers
} from "./security_policy.js";
import type { IDerivedKeyProvider } from "./token_stack.js";
import { reduceLength, removePadding } from "./utils.js";

const debugLog = make_debugLog("SecureChannel");
const doDebug = checkDebugFlag("SecureChannel");
const warningLog = make_warningLog("SecureChannel");

/**
 * construct the message to decode. The object is decoded right away, so its fields are not
 * initialised from the schema (the generated constructors, and the hand-written ones such as
 * QualifiedName, take `null` for that). A constructor that does not take `null` gets the usual call.
 */
function constructForDecoding(binaryEncodingNodeId: NodeId): BaseUAObject {
    const factory = getStandardDataTypeFactory();
    const Constructor = factory.getConstructor(binaryEncodingNodeId) as (new (options?: null) => BaseUAObject) | null;
    if (!Constructor) {
        return factory.constructObject(binaryEncodingNodeId) as BaseUAObject; // throws as it always did
    }
    try {
        return new Constructor(null);
    } catch {
        return new Constructor();
    }
}

const defaultObjectFactory = {
    constructObject(binaryEncodingNodeId: NodeId): BaseUAObject {
        return constructForDecoding(binaryEncodingNodeId);
    },
    hasConstructor(binaryEncodingNodeId: ExpandedNodeId): boolean {
        return getStandardDataTypeFactory().hasConstructor(binaryEncodingNodeId);
    }
};

export interface ObjectFactory {
    constructObject: (binaryEncodingNodeId: ExpandedNodeId) => BaseUAObject;
    hasConstructor: (binaryEncodingNodeId: ExpandedNodeId) => boolean;
}

/**
 * The answer of {@link MessageBuilderOptions.onOpenSecureChannelHeader}.
 * @internal node-opcua plumbing: may change in a minor release.
 */
export interface OpenSecureChannelKeyChoice {
    /** the status to refuse the chunk with */
    refuse?: StatusCode;
    /** the key that decrypts the chunk of a policy with asymmetric encryption */
    keyOperations?: IKeyOperations;
    /** true to read the chunk of a policy that signs and does not encrypt */
    acceptSignedOnly?: boolean;
}

/**
 * @internal node-opcua plumbing: may change in a minor release. Applications
 * configure security through OPCUAClient/OPCUAServer options, not here.
 */
export interface MessageBuilderOptions extends MessageBuilderBaseOptions {
    securityMode?: MessageSecurityMode;
    /**
     * The receiver's key as an opaque sign/decrypt object, used to decrypt
     * encrypted OpenSecureChannel chunks. The MessageBuilder never sees raw
     * key material. A provider with the synchronous fast path (local keys)
     * decrypts inline; an asynchronous-only provider (HSM/KMS) is awaited
     * through the chunk pump, later chunks queuing in arrival order.
     */
    keyOperations?: IKeyOperations;
    /**
     * true to read an OpenSecureChannel chunk of a policy with no asymmetric
     * encryption, which is signed and not encrypted. It is off by default:
     * such a chunk is then refused with "is not implemented", and no code for
     * a key on an elliptic curve runs on what a peer sends.
     */
    acceptSignedOnlyOpenSecureChannel?: boolean;
    /**
     * Called with the policy and the header of an OpenSecureChannel chunk,
     * before the chunk is decrypted or verified. The owner chooses there the
     * key that reads the chunk, for an application with a key for each family
     * of policies. Its answer replaces `keyOperations` and
     * `acceptSignedOnlyOpenSecureChannel`; with `refuse` the chunk is
     * refused with that status.
     */
    onOpenSecureChannelHeader?: (
        securityPolicy: SecurityPolicy,
        securityHeader: AsymmetricAlgorithmSecurityHeader
    ) => OpenSecureChannelKeyChoice;
    objectFactory?: ObjectFactory;
    signatureLength?: number;
    name: string;
}

let counter = 0;

export interface MessageBuilder extends MessageBuilderBase {
    on(eventName: "startChunk", eventHandler: (info: PacketInfo, data: Buffer) => void): this;
    on(eventName: "chunk", eventHandler: (chunk: Buffer) => void): this;
    on(eventName: "error", eventHandler: (err: Error, statusCode: StatusCode, requestId: number | null) => void): this;
    on(eventName: "full_message_body", eventHandler: (fullMessageBody: Buffer) => void): this;
    on(
        eventName: "message",
        eventHandler: (
            obj: BaseUAObject,
            msgType: string,
            securityHeader: SecurityHeader,
            requestId: number,
            channelId: number
        ) => void
    ): this;
    on(eventName: "abandon", eventHandler: (requestId: number) => void): this;

    on(eventName: "invalid_message", eventHandler: (obj: BaseUAObject) => void): this;
    on(eventName: "invalid_sequence_number", eventHandler: (expectedSequenceNumber: number, sequenceNumber: number) => void): this;
    on(eventName: "new_token", eventHandler: (tokenId: number) => void): this;

    once(eventName: "startChunk", eventHandler: (info: PacketInfo, data: Buffer) => void): this;
    once(eventName: "chunk", eventHandler: (chunk: Buffer) => void): this;
    once(eventName: "error", eventHandler: (err: Error, statusCode: StatusCode, requestId: number | null) => void): this;
    once(eventName: "full_message_body", eventHandler: (fullMessageBody: Buffer) => void): this;
    once(
        eventName: "message",
        eventHandler: (
            obj: BaseUAObject,
            msgType: string,
            securityHeader: SecurityHeader,
            requestId: number,
            channelId: number
        ) => void
    ): this;
    once(eventName: "abandon", eventHandler: (requestId: number) => void): this;

    once(eventName: "invalid_message", eventHandler: (obj: BaseUAObject) => void): this;
    once(
        eventName: "invalid_sequence_number",
        eventHandler: (expectedSequenceNumber: number, sequenceNumber: number) => void
    ): this;
    once(eventName: "new_token", eventHandler: (tokenId: number) => void): this;

    prependListener(eventName: "startChunk", eventHandler: (info: PacketInfo, data: Buffer) => void): this;
    prependListener(eventName: "chunk", eventHandler: (chunk: Buffer) => void): this;
    prependListener(eventName: "error", eventHandler: (err: Error, statusCode: StatusCode, requestId: number | null) => void): this;
    prependListener(eventName: "full_message_body", eventHandler: (fullMessageBody: Buffer) => void): this;
    prependListener(
        eventName: "message",
        eventHandler: (
            obj: BaseUAObject,
            msgType: string,
            securityHeader: SecurityHeader,
            requestId: number,
            channelId: number
        ) => void
    ): this;
    prependListener(eventName: "abandon", eventHandler: (requestId: number) => void): this;

    prependListener(eventName: "invalid_message", eventHandler: (obj: BaseUAObject) => void): this;
    prependListener(
        eventName: "invalid_sequence_number",
        eventHandler: (expectedSequenceNumber: number, sequenceNumber: number) => void
    ): this;
    prependListener(eventName: "new_token", eventHandler: (tokenId: number) => void): this;

    prependOnceListener(eventName: "startChunk", eventHandler: (info: PacketInfo, data: Buffer) => void): this;
    prependOnceListener(eventName: "chunk", eventHandler: (chunk: Buffer) => void): this;
    prependOnceListener(
        eventName: "error",
        eventHandler: (err: Error, statusCode: StatusCode, requestId: number | null) => void
    ): this;
    prependOnceListener(eventName: "full_message_body", eventHandler: (fullMessageBody: Buffer) => void): this;
    prependOnceListener(
        eventName: "message",
        eventHandler: (
            obj: BaseUAObject,
            msgType: string,
            securityHeader: SecurityHeader,
            requestId: number,
            channelId: number
        ) => void
    ): this;
    prependOnceListener(eventName: "abandon", eventHandler: (requestId: number) => void): this;

    prependOnceListener(eventName: "invalid_message", eventHandler: (obj: BaseUAObject) => void): this;
    prependOnceListener(
        eventName: "invalid_sequence_number",
        eventHandler: (expectedSequenceNumber: number, sequenceNumber: number) => void
    ): this;
    prependOnceListener(eventName: "new_token", eventHandler: (tokenId: number) => void): this;

    emit(eventName: "startChunk", info: PacketInfo, data: Buffer): boolean;
    emit(eventName: "chunk", chunk: Buffer): boolean;
    emit(eventName: "error", err: Error, statusCode: StatusCode, requestId: number | null): boolean;
    emit(eventName: "full_message_body", fullMessageBody: Buffer): boolean;
    emit(
        eventName: "message",
        obj: BaseUAObject,
        msgType: string,
        securityHeader: SecurityHeader,
        requestId: number,
        channelId: number
    ): boolean;
    emit(eventName: "invalid_message", object: BaseUAObject): boolean;
    emit(eventName: "invalid_sequence_number", expectedSequenceNumber: number, sequenceNumber: number): boolean;
    emit(eventName: "new_token", tokenId: number): boolean;
    emit(eventName: "abandon"): boolean;
}

/**
 * @internal node-opcua plumbing: may change in a minor release.
 */
// biome-ignore lint/suspicious/noUnsafeDeclarationMerging: interface adds typed members/overloads for this class
export class MessageBuilder extends MessageBuilderBase {
    public securityPolicy: SecurityPolicy;
    public securityMode: MessageSecurityMode;
    public securityHeader?: SecurityHeader;
    /**
     * The signature of the last OpenSecureChannel chunk that was read and verified. A policy with
     * SecureChannelEnhancements uses the signature of the first request and of the first response
     * (OPC 10000-6, 6.7.5).
     */
    public openSecureChannelSignature: Buffer | null = null;
    /**
     * Bytes that the signature of the next OpenSecureChannel chunk covers after the bytes of the
     * chunk: the signature of the first request, for the first response. They are used one time.
     */
    public openSecureChannelSignedSuffix: Buffer | null = null;

    protected id: string;
    /**
     * @internal a MSG request its server answers from its bytes, without its objects: called with the
     * numeric id of its type (namespace 0), the message body and the offset of its fields; true when it did
     */
    public rawRequestHandler: ((typeId: number, body: Buffer, offset: number) => boolean) | null = null;
    /**
     * The largest OPN (OpenSecureChannel) chunk the builder reads, in bytes: a security header with
     * a certificate chain, a nonce and a signature fit well within it.
     */
    public static readonly maxOpenSecureChannelChunkSize = 64 * 1024;
    readonly #objectFactory: ObjectFactory;
    #previousSequenceNumber: number;
    readonly #derivedKeyProvider: IDerivedKeyProvider;
    #keyOperations: IKeyOperations | null;
    #acceptSignedOnlyOpenSecureChannel: boolean;
    readonly #onOpenSecureChannelHeader: MessageBuilderOptions["onOpenSecureChannelHeader"];

    /**
     *
     * @param derivedKeyProvider the key for client signing verification
     * @param options
     */
    constructor(derivedKeyProvider: IDerivedKeyProvider, options: MessageBuilderOptions) {
        super(options);

        this.#derivedKeyProvider = derivedKeyProvider;

        options = options || {};

        this.id = (options.name ? options.name : "Id") + counter++;

        this.#keyOperations = options.keyOperations || null;
        this.#acceptSignedOnlyOpenSecureChannel = options.acceptSignedOnlyOpenSecureChannel === true;
        this.#onOpenSecureChannelHeader = options.onOpenSecureChannelHeader;
        this.securityPolicy = SecurityPolicy.Invalid; // not known yet, we will need to call setSecurity
        this.securityMode = options.securityMode || MessageSecurityMode.Invalid; // not known yet
        this.#objectFactory = options.objectFactory || defaultObjectFactory;
        assert(
            typeof this.#objectFactory.constructObject === "function",
            " the objectFactory must provide a constructObject method"
        );
        this.#previousSequenceNumber = -1; // means unknown
        assert(Number.isFinite(this.#previousSequenceNumber));
    }

    public setSecurity(securityMode: MessageSecurityMode, securityPolicy: SecurityPolicy): void {
        // can only be called once
        assert(this.securityMode === MessageSecurityMode.Invalid, "security already set");
        this.securityPolicy = coerceSecurityPolicy(securityPolicy);
        this.securityMode = coerceMessageSecurityMode(securityMode);
        assert(this.securityPolicy !== SecurityPolicy.Invalid);
        assert(this.securityMode !== MessageSecurityMode.Invalid);
    }

    public dispose(): void {
        super.dispose();
        this.securityHeader = undefined;
        this.#keyOperations = null;
    }

    protected override _read_headersEx(binaryStream: BinaryStream): boolean | Promise<boolean> {
        if (!super._read_headers(binaryStream)) {
            return false;
        }

        /* c8 ignore start */
        if (!this.messageHeader) {
            throw new Error("internal error");
        }
        /* c8 ignore stop */

        try {
            const msgType = this.messageHeader.msgType;

            if (msgType === "HEL" || msgType === "ACK") {
                this.securityPolicy = SecurityPolicy.None;
            } else if (msgType === "ERR") {
                // extract Error StatusCode and additional message
                binaryStream.length = 8;
                const errorCode = decodeStatusCode(binaryStream);
                const message = decodeString(binaryStream);

                /* c8 ignore start */
                if (doDebug) {
                    debugLog(chalk.red.bold(" ERROR RECEIVED FROM SENDER"), chalk.cyan(errorCode.toString()), message);
                    debugLog(hexDump(binaryStream.buffer));
                }
                /* c8 ignore stop */
                if (doTraceChunk) {
                    warningLog(
                        timestamp(),
                        chalk.red("   >$$ "),
                        chalk.red(this.messageHeader.msgType),
                        chalk.red(`nbChunk = ${this.messageChunks.length.toString().padStart(3)}`),
                        chalk.red(`totalLength = ${this.totalMessageSize.toString().padStart(8)}`),
                        "l=",
                        this.messageHeader.length.toString().padStart(6),
                        errorCode.toString(),
                        message
                    );
                }
                return true;
            } else {
                if (msgType === "OPN") {
                    // OPC 10000-6 6.7.2: IsFinal is always "F" for an OPN message, so it is one chunk.
                    // Refuse another chunk, and a large one, before it is decrypted.
                    if (this.messageHeader.isFinal !== "F") {
                        return this._report_error(
                            StatusCodes2.BadTcpMessageTypeInvalid,
                            `an OpenSecureChannel message must be one final chunk (IsFinal = ${this.messageHeader.isFinal})`
                        );
                    }
                    if (binaryStream.buffer.length > MessageBuilder.maxOpenSecureChannelChunkSize) {
                        return this._report_error(
                            StatusCodes2.BadTcpMessageTooLarge,
                            `an OpenSecureChannel chunk is limited to ${MessageBuilder.maxOpenSecureChannelChunkSize} bytes: got ${binaryStream.buffer.length}`
                        );
                    }
                }
                this.securityHeader = chooseSecurityHeader(msgType);
                this.securityHeader.decode(binaryStream);

                if (msgType === "OPN") {
                    const asymmetricAlgorithmSecurityHeader = this.securityHeader as AsymmetricAlgorithmSecurityHeader;

                    const securityPolicyFromResponse = fromURI(asymmetricAlgorithmSecurityHeader.securityPolicyUri);
                    if (securityPolicyFromResponse === SecurityPolicy.Invalid) {
                        warningLog("Invalid Security Policy", this.securityPolicy);
                        return this._report_error(StatusCodes2.BadSecurityChecksFailed, "Invalid Security Policy (1)");
                    }
                    if (this.securityPolicy === SecurityPolicy.Invalid) {
                        this.securityPolicy = securityPolicyFromResponse;
                    }
                    if (securityPolicyFromResponse !== this.securityPolicy) {
                        warningLog("Invalid Security Policy", this.securityPolicy);
                        return this._report_error(StatusCodes2.BadSecurityChecksFailed, "Invalid Security Policy (2)");
                    }
                }

                const decrypted = this.#_decrypt(binaryStream);
                if (decrypted instanceof Promise) {
                    // remote (async-only) key-operations provider: finish the
                    // header processing once the OPN payload is decrypted
                    return decrypted.then(
                        (ok) => (ok ? this.#_after_decrypt(binaryStream) : false),
                        (err: Error) => {
                            warningLog(chalk.red("Error"), err.message);
                            return this._report_error(StatusCodes2.BadTcpInternalError, `Internal Error ${err.message}`);
                        }
                    );
                }
                if (!decrypted) {
                    return false;
                }
                return this.#_after_decrypt(binaryStream);
            }
            return true;
        } catch (err) {
            warningLog(chalk.red("Error"), (err as Error).message);
            return this._report_error(StatusCodes2.BadTcpInternalError, `Internal Error ${(err as Error).message}`);
        }
    }

    /** the tail of header processing, once the (possibly awaited) decryption is done. */
    #_after_decrypt(binaryStream: BinaryStream): boolean {
        try {
            /* c8 ignore start */
            if (!this.messageHeader) {
                throw new Error("internal error");
            }
            /* c8 ignore stop */
            this.sequenceHeader = new SequenceHeader();
            this.sequenceHeader.decode(binaryStream);

            /* c8 ignore start */
            if (doDebug) {
                debugLog(" Sequence Header", this.sequenceHeader);
            }
            /* c8 ignore stop */
            /* c8 ignore start */
            if (doTraceChunk) {
                console.log(
                    chalk.cyan(timestamp()),
                    chalk.green("   >$$ "),
                    chalk.green(this.messageHeader.msgType),
                    chalk.green(`nbChunk = ${this.messageChunks.length.toString().padStart(3)}`),
                    chalk.green(`totalLength = ${this.totalMessageSize.toString().padStart(8)}`),
                    "l=",
                    this.messageHeader.length.toString().padStart(6),
                    "s=",
                    this.sequenceHeader.sequenceNumber.toString().padEnd(4),
                    "r=",
                    this.sequenceHeader.requestId.toString().padEnd(4)
                );
            }
            /* c8 ignore stop */
            if (!this.#_validateSequenceNumber(this.sequenceHeader.sequenceNumber)) {
                return false;
            }
            return true;
        } catch (err) {
            warningLog(chalk.red("Error"), (err as Error).message);
            return this._report_error(StatusCodes2.BadTcpInternalError, `Internal Error ${(err as Error).message}`);
        }
    }

    protected override _decodeMessageBody(fullMessageBody: Buffer): boolean {
        /* c8 ignore start */
        if (!this.messageHeader || !this.securityHeader) {
            return this._report_error(StatusCodes2.BadTcpInternalError, "internal error");
        }
        /* c8 ignore stop */

        const msgType = this.messageHeader.msgType;
        /* c8 ignore start */
        if (msgType === "HEL" || msgType === "ACK" || msgType === "ERR") {
            // invalid message type
            return this._report_error(StatusCodes2.BadTcpMessageTypeInvalid, "Invalid message type ( HEL/ACK/ERR )");
        }
        /* c8 ignore stop */
        if (!this.sequenceHeader) {
            return this._report_error(StatusCodes2.BadTcpInternalError, "internal error: sequenceHeader not decoded yet");
        }
        const sequenceHeader = this.sequenceHeader;

        if (msgType === "CLO" && fullMessageBody.length === 0 && this.sequenceHeader) {
            // The Client closes the connection by sending a CloseSecureChannel request and closing the
            // socket gracefully. When the Server receives this Message, it shall release all resources
            // allocated for the channel. The body of the CloseSecureChannel request is empty. The Server
            // does not send a CloseSecureChannel response.
            const objMessage1 = new CloseSecureChannelRequest();
            this.emit("message", objMessage1, msgType, this.securityHeader, this.sequenceHeader.requestId, this.channelId);
            return true;
        }

        const binaryStream = new BinaryStream(fullMessageBody);

        // read expandedNodeId:
        let id: ExpandedNodeId;
        let requestHeaderStart = 0;
        try {
            id = decodeExpandedNodeId(binaryStream);
            requestHeaderStart = binaryStream.length;
        } catch (err) {
            // this may happen if the message is not well formed or has been altered
            // we better off reporting an error and abort the communication
            return this._report_error(
                StatusCodes2.BadTcpInternalError,
                `decodeExpandedNodeId ${types.isNativeError(err) ? err.message : ""}`
            );
        }

        if (
            this.rawRequestHandler &&
            msgType === "MSG" &&
            id.namespace === 0 &&
            typeof id.value === "number" &&
            this.rawRequestHandler(id.value, fullMessageBody, requestHeaderStart)
        ) {
            return true;
        }

        if (!this.#objectFactory.hasConstructor(id)) {
            // the datatype NodeId is not supported by the server and unknown in the factory
            // we better off reporting an error and abort the communication
            return this._report_error(StatusCodes.BadNotSupported, `cannot construct object with nodeID ${id.toString()}`);
        }

        // construct the object
        const objMessage = this.#objectFactory.constructObject(id);

        if (!objMessage) {
            return this._report_error(StatusCodes.BadNotSupported, `cannot construct object with nodeID ${id}`);
        } else {
            if (this.#_safe_decode_message_body(fullMessageBody, objMessage, binaryStream)) {
                retainEncodedBody(objMessage, objMessage.schema.name, fullMessageBody);
                const nodesToWrite = (objMessage as { nodesToWrite?: unknown[] | null }).nodesToWrite;
                if (objMessage.schema.name === "WriteRequest" && nodesToWrite && nodesToWrite.length > 0) {
                    try {
                        retainEncodedNodesToWrite(nodesToWrite, fullMessageBody, requestHeaderStart);
                    } catch {
                        // without them, the WriteValues are encoded again where needed
                    }
                }
                /* c8 ignore start */
                if (doDebug) {
                    const o = objMessage as BaseUAObject & {
                        responseHeader?: { requestHandle: unknown };
                        requestHeader?: { requestHandle: unknown };
                    };
                    const requestHandle = o.responseHeader
                        ? o.responseHeader.requestHandle
                        : o.requestHeader
                          ? o.requestHeader.requestHandle
                          : "";

                    debugLog(
                        this.id,
                        "message size =",
                        `${this.totalMessageSize}`.padEnd(8),
                        " body size   =",
                        `${this.totalBodySize}`.padEnd(8),
                        " requestHandle = ",
                        requestHandle,
                        objMessage.constructor.name
                    );
                }
                /* c8 ignore stop */
                try {
                    /**
                     * notify the observers that a full message has been received
                     * @event message
                     * @param  objMessage the decoded message object
                     * @param  msgType the message type ( "HEL","ACK","OPN","CLO" or "MSG" )
                     * @param  the request Id
                     */
                    this.emit("message", objMessage, msgType, this.securityHeader, sequenceHeader.requestId, this.channelId);
                } catch (err) {
                    // this code catches a uncaught exception somewhere in one of the event handler
                    // this indicates a bug in the code that uses this class
                    // please check the stack trace to find the problem

                    /* c8 ignore start */
                    if (doDebug) {
                        debugLog(err);
                    }
                    /* c8 ignore stop */
                    warningLog(chalk.red("MessageBuilder : ERROR DETECTED IN 'message' event handler"), (err as Error).message);
                    if (types.isNativeError(err)) {
                        warningLog(err.message);
                        // warningLog(err.stack);
                    }
                }
            } else {
                warningLog(`cannot decode message  for valid object of type ${id.toString()} ${objMessage.constructor.name}`);
                this.emit("invalid_message", objMessage);
                /* c8 ignore start */
                doDebug &&
                    debugLog(
                        this.id,
                        "message size =",
                        `${this.totalMessageSize}`.padEnd(8),
                        " body size   =",
                        `${this.totalBodySize}`.padEnd(8),
                        objMessage.constructor.name
                    );
                /* c8 ignore stop */
                warningLog(objMessage.toString());

                // we don't report an error here, we just ignore the message
                return false; // this._report_error(message);
            }
        }
        return true;
    }

    #usesLegacySequenceNumbers(): boolean {
        const cryptoFactory = getCryptoFactory(this.securityPolicy);
        return !cryptoFactory || usesLegacySequenceNumbers(cryptoFactory);
    }

    #_validateSequenceNumber(sequenceNumber: number): boolean {
        // checking that sequenceNumber is increasing
        assert(Number.isFinite(this.#previousSequenceNumber));
        assert(Number.isFinite(sequenceNumber) && sequenceNumber >= 0);

        let expectedSequenceNumber: number;
        if (this.#previousSequenceNumber !== -1) {
            expectedSequenceNumber = this.#previousSequenceNumber + 1;
            if (expectedSequenceNumber !== sequenceNumber) {
                // The numbers go back to the start (OPC 10000-6, 6.7.2.4): with the earlier rule to a
                // number below 1024, after a number greater than UInt32.MaxValue - 1024 is reached; with
                // the other rule to 0, after the largest UInt32.
                const wrapped = this.#usesLegacySequenceNumbers()
                    ? this.#previousSequenceNumber >= 0xffffffff - 1024 && sequenceNumber < 1024
                    : this.#previousSequenceNumber === 0xffffffff && sequenceNumber === 0;
                if (wrapped) {
                    expectedSequenceNumber = sequenceNumber;
                }
            }

            if (expectedSequenceNumber !== sequenceNumber) {
                const errMessage = `Invalid Sequence Number found ( expected ${expectedSequenceNumber}, got ${sequenceNumber})`;

                /* c8 ignore next */
                doDebug && debugLog(chalk.red.bold(errMessage));
                /**
                 * notify the observers that a message with an invalid sequence number has been received.
                 * @event invalid_sequence_number
                 * @param  expected sequence Number
                 * @param  actual sequence Number
                 */
                this.emit("invalid_sequence_number", expectedSequenceNumber, sequenceNumber);
                return this._report_error(StatusCodes2.BadTcpInternalError, errMessage);
            }
        }
        /* c8 ignore start */
        if (doDebug) {
            debugLog(chalk.yellow.bold(`${this.id} Sequence Number = `), sequenceNumber);
        }
        /* c8 ignore stop */
        this.#previousSequenceNumber = sequenceNumber;
        return true;
    }

    #_decrypt_OPN(binaryStream: BinaryStream): boolean | Promise<boolean> {
        assert(this.securityPolicy !== SecurityPolicy.None);
        assert(this.securityPolicy !== SecurityPolicy.Invalid);
        assert(this.securityMode !== MessageSecurityMode.None);
        assert(this.securityHeader instanceof AsymmetricAlgorithmSecurityHeader);

        const asymmetricAlgorithmSecurityHeader = this.securityHeader as AsymmetricAlgorithmSecurityHeader;

        /* c8 ignore start */
        if (doDebug) {
            debugLog("securityHeader = {");
            debugLog("              securityPolicyId: ", asymmetricAlgorithmSecurityHeader.securityPolicyUri);
            debugLog(
                "             senderCertificate: ",
                makeSHA1Thumbprint(asymmetricAlgorithmSecurityHeader.senderCertificate).toString("hex")
            );
            debugLog("};");
        }
        /* c8 ignore stop */

        /* c8 ignore start */
        if (doDebug) {
            // OpcUA part 2 V 1.02 page 15
            // 4.11 OPC UA Security Related Services
            // [...]
            // The OPC UA Client sends its Public Key in a Digital Certificate and secret information with the
            // OpenSecureChannel service Message to the Server. This Message is secured by applying
            // Asymmetric Encryption with the Server's Public Key and by generating Asymmetric Signatures with
            // the Client's Private Key. However the Digital Certificate is sent unencrypted so that the receiver can
            // use it to verify the Asymmetric Signature.
            // [...]
            //

            /* c8 ignore next */
            debugLog(chalk.cyan("EN------------------------------"));
            // xx debugLog(hexDump(binaryStream.buffer, 32, 0xFFFFFFFF));
            debugLog("---------------------- SENDER CERTIFICATE");
            debugLog("thumbprint ", makeSHA1Thumbprint(asymmetricAlgorithmSecurityHeader.senderCertificate).toString("hex"));
        }
        /* c8 ignore stop */
        /* c8 ignore start */
        if (doTraceChunk) {
            const thumb = makeSHA1Thumbprint(asymmetricAlgorithmSecurityHeader.senderCertificate).toString("hex");
            warningLog(timestamp(), ` >$$ securityPolicyId:  ${asymmetricAlgorithmSecurityHeader.securityPolicyUri} ${thumb} `);
        }
        /* c8 ignore stop */

        const cryptoFactory = getCryptoFactory(this.securityPolicy);
        /* c8 ignore start */
        if (!cryptoFactory) {
            return this._report_error(
                StatusCodes2.BadTcpInternalError,
                ` Security Policy ${this.securityPolicy} is not implemented yet`
            );
        }
        /* c8 ignore stop */

        if (this.#onOpenSecureChannelHeader) {
            // the owner has a key for each family of policies: it gives the key of this policy
            const choice = this.#onOpenSecureChannelHeader(this.securityPolicy, asymmetricAlgorithmSecurityHeader);
            if (choice.refuse) {
                return this._report_error(
                    choice.refuse,
                    `the security policy ${this.securityPolicy} is not available: ${choice.refuse.name}`
                );
            }
            this.#keyOperations = choice.keyOperations || null;
            this.#acceptSignedOnlyOpenSecureChannel = choice.acceptSignedOnly === true;
        }

        if (
            this.#acceptSignedOnlyOpenSecureChannel &&
            getAsymmetricKeyType(cryptoFactory) === "ec" &&
            !hasAsymmetricEncryption(cryptoFactory)
        ) {
            // The message is signed with the key of the sender and it is not encrypted, whatever the
            // security mode (OPC 10000-6, 6.8.1). The thumbprint says which certificate the sender means.
            if (!asymmetricAlgorithmSecurityHeader.receiverCertificateThumbprint) {
                return this._report_error(
                    StatusCodes2.BadTcpInternalError,
                    "Expecting a receiverCertificateThumbprint in the OpenSecureChannel message as securityMode is not None"
                );
            }
            return this.#_decrypt_OPN_tail(binaryStream, asymmetricAlgorithmSecurityHeader, cryptoFactory, false);
        }
        if (getAsymmetricKeyType(cryptoFactory) !== "rsa" || !hasAsymmetricEncryption(cryptoFactory)) {
            return this._report_error(
                StatusCodes2.BadTcpInternalError,
                `the OpenSecureChannel message of the policy ${this.securityPolicy} is not implemented`
            );
        }

        // The message has been signed  with sender private key and has been encrypted with receiver public key.
        // We shall decrypt it with the receiver private key.
        const buf = binaryStream.buffer.subarray(binaryStream.length);

        if (asymmetricAlgorithmSecurityHeader.receiverCertificateThumbprint) {
            if (this.securityMode === MessageSecurityMode.None) {
                warningLog("receiverCertificateThumbprint is not null but securityMode is None");
            }
            // this mean that the message has been encrypted ....

            const keyOperations = this.#keyOperations;
            if (!keyOperations) {
                return this._report_error(
                    StatusCodes2.BadTcpInternalError,
                    "expecting key operations to decrypt an encrypted OpenSecureChannel message"
                );
            }

            // the receiver's key size sets the plain block: above 256 bytes (keys larger than 2048 bits)
            // the padding ends with an ExtraPaddingSize byte (OPC 10000-6 6.7.2.5)
            const applyDecryptedBuffer = (decryptedBuffer: Buffer, modulusLength: number): boolean => {
                // replace decrypted buffer in initial buffer
                decryptedBuffer.copy(binaryStream.buffer, binaryStream.length);
                // adjust length
                binaryStream.buffer = binaryStream.buffer.subarray(0, binaryStream.length + decryptedBuffer.length);

                /* c8 ignore start */
                if (doDebug) {
                    debugLog(chalk.cyan("DE-----------------------------"));
                    // debugLog(hexDump(binaryStream.buffer));
                    debugLog(chalk.cyan("-------------------------------"));
                    const thumbprint = makeSHA1Thumbprint(asymmetricAlgorithmSecurityHeader.senderCertificate);
                    debugLog("Certificate thumbprint:", thumbprint.toString("hex"));
                }
                /* c8 ignore stop */
                const plainBlockSize = modulusLength - cryptoFactory.blockPaddingSize;
                return this.#_decrypt_OPN_tail(
                    binaryStream,
                    asymmetricAlgorithmSecurityHeader,
                    cryptoFactory,
                    true,
                    plainBlockSize
                );
            };

            if (typeof keyOperations.decryptBlockSync !== "function" || typeof keyOperations.getKeyMetadataSync !== "function") {
                // remote (async-only) key-operations provider: decrypt through
                // its asynchronous interface — the chunk pump holds later
                // chunks in order while this settles
                return Promise.all([
                    asymmetricDecryptWithKeyOps(cryptoFactory, buf, keyOperations),
                    keyOperations.getKeyMetadata()
                ]).then(
                    ([decryptedBuffer, { modulusLength }]) => applyDecryptedBuffer(decryptedBuffer, modulusLength),
                    (err: Error) =>
                        // Cannot asymmetrically decrypt, may be the certificate used by the other party to encrypt
                        // this package is wrong
                        this._report_error(StatusCodes2.BadTcpInternalError, `Cannot decrypt OPN package ${err.message}`)
                );
            }

            try {
                const decryptedBuffer = asymmetricDecryptWithKeyOpsSync(cryptoFactory, buf, keyOperations);
                return applyDecryptedBuffer(decryptedBuffer, keyOperations.getKeyMetadataSync().modulusLength);
            } catch (err) {
                // Cannot asymmetrically decrypt, may be the certificate used by the other party to encrypt
                // this package is wrong
                return this._report_error(StatusCodes2.BadTcpInternalError, `Cannot decrypt OPN package ${(err as Error).message}`);
            }
        }
        if (this.securityMode !== MessageSecurityMode.None) {
            return this._report_error(
                StatusCodes2.BadTcpInternalError,
                "Expecting a encrypted OpenSecureChannel message as securityMode is not None"
            );
        }

        return this.#_decrypt_OPN_tail(binaryStream, asymmetricAlgorithmSecurityHeader, cryptoFactory, false);
    }

    /** signature verification and padding removal — the tail of OPN decryption, shared by the sync and async paths. */
    #_decrypt_OPN_tail(
        binaryStream: BinaryStream,
        asymmetricAlgorithmSecurityHeader: AsymmetricAlgorithmSecurityHeader,
        cryptoFactory: CryptoFactory,
        wasEncrypted: boolean,
        plainBlockSize = 0
    ): boolean {
        const chunk = binaryStream.buffer;

        const suffix = this.openSecureChannelSignedSuffix;
        this.openSecureChannelSignedSuffix = null;
        // the verification of the policy: RSA, or ECDSA for a key on a curve
        const { signatureLength, signatureIsOK } = suffix
            ? this.#_verifyOpenSecureChannelWithSuffix(cryptoFactory, chunk, asymmetricAlgorithmSecurityHeader, suffix)
            : cryptoFactory.asymmetricVerifyChunk(cryptoFactory, chunk, asymmetricAlgorithmSecurityHeader.senderCertificate);

        if (!signatureIsOK) {
            /* c8 ignore start */
            if (doDebug) {
                debugLog(hexDump(binaryStream.buffer));
            }
            /* c8 ignore stop */
            return this._report_error(
                StatusCodes2.BadTcpInternalError,
                "Sign and Encrypt asymmetricVerify : Invalid packet signature"
            );
        }

        this.openSecureChannelSignature = Buffer.from(chunk.subarray(chunk.length - signatureLength));

        // remove signature
        binaryStream.buffer = reduceLength(binaryStream.buffer, signatureLength);

        // remove padding
        if (wasEncrypted) {
            binaryStream.buffer = removePadding(binaryStream.buffer, plainBlockSize);
        }

        return true; // success
    }

    /**
     * the verification of a chunk whose signature covers the bytes of the chunk and then `suffix`:
     * the first OpenSecureChannel response of a policy with SecureChannelEnhancements
     */
    #_verifyOpenSecureChannelWithSuffix(
        cryptoFactory: CryptoFactory,
        chunk: Buffer,
        securityHeader: AsymmetricAlgorithmSecurityHeader,
        suffix: Buffer
    ): { signatureLength: number; signatureIsOK: boolean } {
        const signatureLength = ecdsaSignatureLengthOfCertificate(cryptoFactory, securityHeader.senderCertificate);
        if (!signatureLength || chunk.length <= signatureLength) {
            return { signatureLength: 0, signatureIsOK: false };
        }
        try {
            const signedBytes = Buffer.concat([chunk.subarray(0, chunk.length - signatureLength), suffix]);
            const signatureIsOK = cryptoFactory.asymmetricVerify(
                signedBytes,
                chunk.subarray(chunk.length - signatureLength),
                securityHeader.senderCertificate
            );
            return { signatureLength, signatureIsOK };
        } catch {
            return { signatureLength, signatureIsOK: false };
        }
    }

    #_decrypt_MSG(binaryStream: BinaryStream): boolean {
        /* c8 ignore start */
        if (!(this.securityHeader instanceof SymmetricAlgorithmSecurityHeader)) {
            throw new Error("Internal error : expecting a SymmetricAlgorithmSecurityHeader");
        }
        /* c8 ignore stop */
        assert(this.securityMode !== MessageSecurityMode.None);
        assert(this.securityMode !== MessageSecurityMode.Invalid);
        assert(this.securityPolicy !== SecurityPolicy.None);
        assert(this.securityPolicy !== SecurityPolicy.Invalid);

        const symmetricAlgorithmSecurityHeader = this.securityHeader;
        // Check  security token
        // securityToken may have been renewed
        const derivedKeys = this.#derivedKeyProvider.getDerivedKey(symmetricAlgorithmSecurityHeader.tokenId);
        /* c8 ignore start */
        if (!derivedKeys || derivedKeys.signatureLength === 0) {
            this.#derivedKeyProvider.getDerivedKey(symmetricAlgorithmSecurityHeader.tokenId);
            return this._report_error(
                StatusCodes2.BadSecureChannelTokenUnknown,
                `Security token data for token ${symmetricAlgorithmSecurityHeader.tokenId} doesn't exist`
            );
        }
        /* c8 ignore stop */

        if (isAuthenticatedEncryptionKeys(derivedKeys)) {
            return this.#_open_MSG(binaryStream, derivedKeys);
        }

        // We shall decrypt it with the receiver private key.
        const buf = binaryStream.buffer.subarray(binaryStream.length);

        if (this.securityMode === MessageSecurityMode.SignAndEncrypt) {
            const decryptedBuffer = decryptBufferWithDerivedKeys(buf, derivedKeys);

            // replace decrypted buffer in initial buffer
            decryptedBuffer.copy(binaryStream.buffer, binaryStream.length);

            // adjust length (symmetric decryption keeps it: no new view then)
            if (decryptedBuffer.length !== buf.length) {
                binaryStream.buffer = binaryStream.buffer.subarray(0, binaryStream.length + decryptedBuffer.length);
            }

            /* c8 ignore start */
            if (doDebug) {
                debugLog(chalk.cyan("DE-----------------------------"));
                debugLog(hexDump(binaryStream.buffer));
                debugLog(chalk.cyan("-------------------------------"));
            }
            /* c8 ignore stop */
        }

        // now check signature ....
        const chunk = binaryStream.buffer;

        const signatureIsOK = verifyChunkSignatureWithDerivedKeys(chunk, derivedKeys);
        if (!signatureIsOK) {
            return this._report_error(
                StatusCodes2.BadTcpInternalError,
                "_decrypt_MSG : Sign and Encrypt (derived keys) : Invalid packet signature"
            );
        }

        // remove the signature, and the padding (OPC 10000-6 6.7.2.5: its last byte is PaddingSize, symmetric
        // blocks are 16 bytes, so no ExtraPaddingSize) in one view
        let end = chunk.length - derivedKeys.signatureLength;
        if (this.securityMode === MessageSecurityMode.SignAndEncrypt) {
            end -= chunk[end - 1] + 1;
        }
        binaryStream.buffer = chunk.subarray(0, end);

        return true;
    }

    /**
     * A chunk of a policy with authenticated encryption: the tag is checked with the keys of the TokenId
     * of the chunk and the number of the last chunk received (the initialization vector of the chunk
     * is made with it), then the tag is removed. There is no padding.
     */
    #_open_MSG(binaryStream: BinaryStream, derivedKeys: DerivedKeys): boolean {
        const chunk = binaryStream.buffer;
        // the last chunk received in this direction, the one of the OpenSecureChannel for the first message
        const previous = this.#previousSequenceNumber === -1 ? 0 : this.#previousSequenceNumber;
        if (!openChunk(chunk, derivedKeys, this.securityMode === MessageSecurityMode.SignAndEncrypt, previous)) {
            return this._report_error(
                StatusCodes2.BadTcpInternalError,
                "_decrypt_MSG : Sign and Encrypt (authenticated encryption) : Invalid packet tag"
            );
        }
        binaryStream.buffer = chunk.subarray(0, chunk.length - derivedKeys.signatureLength);
        return true;
    }

    #_decrypt(binaryStream: BinaryStream) {
        /* c8 ignore start */
        if (!this.messageHeader) {
            throw new Error("internal error");
        }
        /* c8 ignore stop */
        const msgType = this.messageHeader.msgType;

        /* c8 ignore start */
        if (msgType !== "OPN" && this.securityPolicy === SecurityPolicy.Invalid) {
            throw new Error(`internal error : invalid securityPolicy${this.securityPolicy}`);
        }
        /* c8 ignore stop */
        // note: securityPolicy might still be Invalid when MSGType == OPN

        // check if security is active or not
        if (this.securityPolicy === SecurityPolicy.None) {
            this.securityMode = MessageSecurityMode.None;
            assert(this.securityMode === MessageSecurityMode.None, "expecting securityMode = None when securityPolicy is None");
            return true; // nothing to do
        }

        if (msgType === "OPN") {
            return this.#_decrypt_OPN(binaryStream);
        } else {
            return this.#_decrypt_MSG(binaryStream);
        }
    }

    #_safe_decode_message_body(fullMessageBody: Buffer, objMessage: BaseUAObject, binaryStream: BinaryStream) {
        try {
            // de-serialize the object from the binary stream
            objMessage.decode(binaryStream);
        } catch (err) {
            if (types.isNativeError(err)) {
                warningLog("Decode message error : ", err.message);

                /* c8 ignore start */
                if (doDebug) {
                    debugLog(err.stack);
                    debugLog(hexDump(fullMessageBody));
                    analyseExtensionObject(fullMessageBody, 0, 0);

                    debugLog(" ---------------- block");
                    let i = 0;
                    this.messageChunks.forEach((messageChunk) => {
                        debugLog(" ---------------- chunk i=", i++);
                        debugLog(hexDump(messageChunk));
                    });
                }
                /* c8 ignore stop */
            }
            return false;
        }
        return true;
    }
}

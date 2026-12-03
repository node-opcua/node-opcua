/**
 * @module node-opcua-transport
 */

import { EventEmitter } from "node:events";
import chalk from "chalk";

import { checkDebugFlag, hexDump, make_debugLog, make_errorLog, make_warningLog } from "node-opcua-debug";
import { ObjectRegistry } from "node-opcua-object-registry";
import { PacketAssembler, PacketAssemblerErrorCode } from "node-opcua-packet-assembler";
import type { CallbackWithData, ErrorCallback, StatusCode } from "node-opcua-status-code";
import { readRawMessageHeader } from "./message_builder_base.js";
import { StatusCodes2 } from "./status_codes.js";
import { TCPErrorMessage } from "./TCPErrorMessage.js";
import { packTcpMessage } from "./tools.js";
import { doTraceIncomingChunk } from "./utils.js";

const debugLog = make_debugLog("TRANSPORT");
const doDebug = checkDebugFlag("TRANSPORT");
const errorLog = make_errorLog("TRANSPORT");
const warningLog = make_warningLog("TRANSPORT");

const doDebugFlow = false;

export interface ISocketLike extends EventEmitter {
    remoteAddress?: string;
    remotePort?: number;

    write(data: string | Buffer, callback?: (err?: Error | null) => undefined | undefined): void;
    end(): void;
    setKeepAlive(enable?: boolean, initialDelay?: number): this;
    setNoDelay(noDelay?: boolean): this;
    setTimeout(timeout: number, callback?: () => void): this;
    /** optional: the bytes written and not yet sent (net.Socket has it) */
    readonly writableLength?: number;
    /** optional: a socket that can hold its writes lets the transport send a tick's worth of chunks at once */
    cork?(): void;
    uncork?(): void;

    destroy(err?: Error): void;
    destroyed: boolean;

    on(event: "close", listener: (hadError: boolean) => void): this;
    on(event: "connect", listener: () => void): this;
    on(event: "data", listener: (data: Buffer) => void): this;
    on(event: "end", listener: () => void): this;
    on(event: "error", listener: (err: Error) => void): this;
    on(event: "timeout", listener: () => void): this;
    once(event: "close", listener: (hadError: boolean) => void): this;
    once(event: "drain", listener: () => void): this;
    once(event: "connect", listener: () => void): this;
    once(event: "data", listener: (data: Buffer) => void): this;
    once(event: "end", listener: () => void): this;
    once(event: "error", listener: (err: Error) => void): this;
    once(event: "timeout", listener: () => void): this;
    prependListener(event: "close", listener: (hadError: boolean) => void): this;
    prependListener(event: "connect", listener: () => void): this;
    prependListener(event: "data", listener: (data: Buffer) => void): this;
    prependListener(event: "end", listener: () => void): this;
    prependListener(event: "error", listener: (err: Error) => void): this;
    prependListener(event: "timeout", listener: () => void): this;
}

export interface IMockSocket extends ISocketLike {
    invalid?: boolean;
    // [key: string]: any;
    write(data: string | Buffer, callback?: (err?: Error) => void): void;
    destroy(): void;
    end(): void;

    setKeepAlive(enable?: boolean, initialDelay?: number): this;
    setNoDelay(noDelay?: boolean): this;
    setTimeout(timeout: number, callback?: () => void): this;
}

const defaultFakeSocket = {
    invalid: true,
    destroyed: false,
    destroy(_err?: Error) {
        this.destroyed = true;
        errorLog("MockSocket.destroy");
    },

    end() {
        errorLog("MockSocket.end");
    },

    write(_data: string | Buffer, callback?: (err?: Error) => undefined | undefined): void {
        /** */
        if (callback) {
            callback();
        }
    },

    setKeepAlive(_enable?: boolean, _initialDelay?: number) {
        return this;
    },
    setNoDelay(_noDelay?: boolean) {
        return this;
    },
    setTimeout(_timeout: number, _callback?: () => void) {
        return this;
    }
};

let fakeSocket: IMockSocket = defaultFakeSocket as IMockSocket;

export function setFakeTransport(mockSocket: IMockSocket): void {
    fakeSocket = mockSocket;
}

export function getFakeTransport(): ISocketLike {
    if (fakeSocket.invalid) {
        throw new Error("getFakeTransport: setFakeTransport must be called first  - BadProtocolVersionUnsupported");
    }
    process.nextTick(() => fakeSocket.emit("connect"));

    return fakeSocket;
}

let counter = 0;

export interface TCP_transportEvents {
    /**
     * notify the observers that a message chunk has been received
     * @event chunk
     * @param message_chunk the message chunk
     */
    chunk: [messageChunk: Buffer];
    /**
     * notify the observers that the transport layer has been disconnected.
     * @event close
     */
    close: [err: Error | null];
}
export class TCP_transport extends EventEmitter<TCP_transportEvents> {
    private static registry = new ObjectRegistry();
    /**
     * the size of the header in bytes
     * @default  8
     */
    public static readonly headerSize = 8;

    /**
     * indicates the version number of the OPCUA protocol used
     * @default  0
     */
    public protocolVersion: number;
    public maxMessageSize: number;
    public maxChunkCount: number;
    public sendBufferSize: number;
    public receiveBufferSize: number;

    public bytesWritten: number;
    public bytesRead: number;
    public chunkWrittenCount: number;
    public chunkReadCount: number;
    public name: string;

    public _socket: ISocketLike | null;
    #_closedEmitted: Error | string | undefined = undefined;

    #_timerId: NodeJS.Timeout | null;
    #_theCallback?: (err?: Error | null, data?: Buffer) => void;
    #_on_error_during_one_time_message_receiver: ((hadError: boolean) => void) | undefined;
    #packetAssembler?: PacketAssembler;
    #_timeout: number;
    #_isDisconnecting = false;
    /** the socket whose writes are being held until the end of the current tick, if any */
    #corkedSocket: ISocketLike | null = null;
    protected _theCloseError: Error | null = null;

    constructor() {
        super();

        this.name = this.constructor.name + counter;
        counter += 1;

        this._socket = null;

        this.#_timerId = null;
        this.#_timeout = 5000; // 5  seconds timeout
        this.#_theCallback = undefined;

        this.maxMessageSize = 0;
        this.maxChunkCount = 0;
        this.receiveBufferSize = 0;
        this.sendBufferSize = 0;
        this.protocolVersion = 0;

        this.bytesWritten = 0;
        this.bytesRead = 0;

        this.chunkWrittenCount = 0;
        this.chunkReadCount = 0;

        TCP_transport.registry.register(this);
    }

    public toString() {
        let str = "\n";
        str += ` name.............. = ${this.name}\n`;
        str += ` protocolVersion... = ${this.protocolVersion}\n`;
        str += ` maxMessageSize.... = ${this.maxMessageSize}\n`;
        str += ` maxChunkCount..... = ${this.maxChunkCount}\n`;
        str += ` receiveBufferSize. = ${this.receiveBufferSize}\n`;
        str += ` sendBufferSize.... = ${this.sendBufferSize}\n`;
        str += ` bytesRead......... = ${this.bytesRead}\n`;
        str += ` bytesWritten...... = ${this.bytesWritten}\n`;
        str += ` chunkWrittenCount. = ${this.chunkWrittenCount}\n`;
        str += ` chunkReadCount.... = ${this.chunkReadCount}\n`;
        str += ` closeEmitted ? ....= ${this.#_closedEmitted}\n`;
        return str;
    }

    public setLimits({
        receiveBufferSize,
        sendBufferSize,
        maxMessageSize,
        maxChunkCount
    }: {
        receiveBufferSize: number;
        sendBufferSize: number;
        maxMessageSize: number;
        maxChunkCount: number;
    }) {
        this.receiveBufferSize = receiveBufferSize;
        this.sendBufferSize = sendBufferSize;
        this.maxMessageSize = maxMessageSize;
        this.maxChunkCount = maxChunkCount;

        if (maxChunkCount !== 0) {
            if (maxMessageSize / sendBufferSize > maxChunkCount) {
                const expectedMaxChunkCount = Math.ceil(maxMessageSize / sendBufferSize);
                warningLog(
                    `Warning: maxChunkCount is not big enough : maxMessageSize / sendBufferSize ${expectedMaxChunkCount} > maxChunkCount ${maxChunkCount}`
                );
            }
            if (maxMessageSize / receiveBufferSize > maxChunkCount) {
                const expectedMaxChunkCount = Math.ceil(maxMessageSize / receiveBufferSize);
                warningLog(
                    `Warning: maxChunkCount is not big enough :maxMessageSize / sendBufferSize ${expectedMaxChunkCount} > maxChunkCount ${maxChunkCount}`
                );
            }
        }

        // the limits are negotiated from a chunk handler (HEL or ACK), while the assembler may
        // still hold the bytes that follow in the same socket read: adjust it in place.
        if (this.#packetAssembler) {
            this.#packetAssembler.setMaxChunkSize(this.receiveBufferSize);
        } else {
            this.#_install_packetAssembler();
        }
    }

    public get timeout(): number {
        return this.#_timeout;
    }
    public set timeout(value: number) {
        // a timer already running keeps its original duration; the new value applies
        // to the next one-time message receiver.
        doDebug && debugLog(`Setting socket ${this.name} timeout = ${value}`);
        this.#_timeout = value;
    }

    public dispose(): void {
        this._cleanup_timers();
        this.#flushCorkedSocket();
        if (this._socket) {
            const gracefully = false;
            if (gracefully) {
                // close the connection gracefully
                this._socket.end();
            } else {
                // close the connection forcefully
                this._socket.destroy(new Error("ClientTCP_transport disposed"));
            }
            //         this._socket.removeAllListeners();
            this._socket = null;
        }
        TCP_transport.registry.unregister(this);
    }

    /**
     * write the message_chunk on the socket.

     * @param messageChunk
     */
    /** the bytes written to the socket and not sent yet; 0 for a socket that does not say */
    public get queuedBytes(): number {
        return this._socket?.writableLength ?? 0;
    }

    /**
     * calls `listener` once the socket has sent what it holds. Only meaningful above the socket's
     * highWaterMark, which is when net.Socket emits "drain"; a socket holding nothing calls back
     * on the next turn.
     */
    public onceDrained(listener: () => void): void {
        const socket = this._socket;
        if (!socket?.writableLength) {
            setImmediate(listener);
            return;
        }
        socket.once("drain", listener);
    }

    public write(messageChunk: Buffer, callback?: (err?: Error | null) => undefined | undefined): void {
        // the chunk comes from our own chunk manager: the length field (offset 4) and the
        // isFinal byte (offset 3, one of "F", "C", "A") are checked without decoding the header.
        // An inconsistent chunk is a programming error, reported through the callback (or
        // the log) rather than thrown, because write() also runs from socket event handlers
        // where a throw is uncatchable.
        let err: Error | null = null;
        if (messageChunk.length < 8) {
            err = new Error(`invalid message chunk: ${messageChunk.length} bytes, shorter than the 8-byte header`);
        } else if (messageChunk.readUInt32LE(4) !== messageChunk.length) {
            err = new Error(
                `invalid message chunk: header announces ${messageChunk.readUInt32LE(4)} bytes, chunk has ${messageChunk.length}`
            );
        } else if (messageChunk[3] !== 0x46 && messageChunk[3] !== 0x43 && messageChunk[3] !== 0x41) {
            err = new Error(`invalid message chunk: unknown chunk type ${JSON.stringify(String.fromCharCode(messageChunk[3]))}`);
        }
        if (err) {
            errorLog(this.name, err.message);
            callback?.(err);
            return;
        }
        this._write_chunk(messageChunk, callback);
    }

    public isDisconnecting(): boolean {
        return !this._socket || this.#_isDisconnecting;
    }
    /**
     * disconnect the TCP layer and close the underlying socket.
     * The ```"close"``` event will be emitted to the observers with err=null.
     *
     */
    public disconnect(callback: ErrorCallback): void {
        if (!this._socket || this.#_isDisconnecting) {
            if (!this.#_isDisconnecting) {
                this.#_isDisconnecting = true;
                this.dispose();
            }
            callback();
            return;
        }
        this.#_isDisconnecting = true;

        this._cleanup_timers();

        this._socket.prependOnceListener("close", () => {
            this._emitClose(null);
            setImmediate(() => {
                callback();
            });
        });

        this.#flushCorkedSocket();
        this._socket?.destroy(new Error("ClientTCP_transport disconnected"));
        this._socket = null;
    }

    public isValid(): boolean {
        return this._socket !== null && !this._socket.destroyed;
    }

    protected _write_chunk(messageChunk: Buffer, callback?: (err?: Error | null) => undefined): void {
        if (this._socket !== null) {
            this.bytesWritten += messageChunk.length;
            this.chunkWrittenCount++;
            this.#corkUntilEndOfTick(this._socket);
            this._socket.write(messageChunk, callback);
        } else {
            callback?.();
        }
    }

    /**
     * hold the chunks written during the current tick and hand them to the socket in one go.
     *
     * A peer that pipelines its requests gets them delivered in a single "data" event, and the
     * responses are then produced one after the other within the same tick. Written one by one,
     * each response costs a system call, and that call is the largest single item of a Read
     * transaction. Corked, they leave together in one writev, at the end of the very same tick:
     * nothing is delayed to a later turn of the event loop.
     *
     * process.nextTick runs once the promise continuations in flight have drained when it is
     * scheduled from one of them, which is where a server writes its responses. Scheduled from
     * synchronous code it runs before them: chunks written by later continuations are then held
     * again and leave in a second write, which is no worse than not holding them.
     */
    #corkUntilEndOfTick(socket: ISocketLike): void {
        if (this.#corkedSocket === socket || !socket.cork || !socket.uncork) {
            return;
        }
        this.#flushCorkedSocket();
        this.#corkedSocket = socket;
        socket.cork();
        process.nextTick(() => {
            if (this.#corkedSocket === socket) {
                this.#flushCorkedSocket();
            }
        });
    }

    /**
     * send what is being held, now. To be called before the socket is ended or destroyed:
     * destroying a socket discards the chunks it still holds.
     */
    #flushCorkedSocket(): void {
        const socket = this.#corkedSocket;
        if (socket) {
            this.#corkedSocket = null;
            socket.uncork?.();
        }
    }

    #_install_packetAssembler() {
        // note: the previous assembler (if any) may still be inside feed(), when the socket is
        //       replaced from one of its own handlers. Its listeners are left in place, and
        //       ignore whatever it emits once it is no longer the current one.
        const packetAssembler = new PacketAssembler({
            readChunkFunc: readRawMessageHeader,
            minimumSizeInBytes: TCP_transport.headerSize,
            maxChunkSize: this.receiveBufferSize //Math.max(this.receiveBufferSize, this.sendBufferSize)
        });
        this.#packetAssembler = packetAssembler;

        packetAssembler.on("chunk", (chunk: Buffer) => {
            if (this.#packetAssembler !== packetAssembler) return;
            this._on_message_chunk_received(chunk);
        });

        packetAssembler.on("error", (err, code) => {
            if (this.#packetAssembler !== packetAssembler) return;
            let statusCode = StatusCodes2.BadTcpMessageTooLarge;
            switch (code) {
                case PacketAssemblerErrorCode.ChunkSizeExceeded:
                    statusCode = StatusCodes2.BadTcpMessageTooLarge;
                    break;
                default:
                    statusCode = StatusCodes2.BadTcpInternalError;
            }

            this.sendErrorMessage(statusCode, err.message);
            this.prematureTerminate(new Error(`Packet Assembler : ${err.message}`), statusCode);
        });
    }

    protected _install_socket(socket: ISocketLike): void {
        // note: it is possible that a transport may be recycled and re-used again after a connection break.
        // Callers (connect/init) catch this and report it through their callback.
        if (!socket) {
            throw new Error("TCP_transport#_install_socket: expecting a socket");
        }
        if (this._socket) {
            throw new Error("TCP_transport#_install_socket: already have a socket");
        }
        this._socket = socket;
        this.#_closedEmitted = undefined;
        this._theCloseError = null;

        this._socket.setKeepAlive(true);
        // Setting true for noDelay will immediately fire off data each time socket.write() is called.
        this._socket.setNoDelay(true);
        // set socket timeout
        /* c8 ignore next */
        doDebug && debugLog(`  TCP_transport#install => setting ${this.name} _socket.setTimeout to `, this.timeout);
        // let use a large timeout here to make sure that we not conflict with our internal timeout
        this._socket.setTimeout(this.timeout, () => {});

        /* c8 ignore next */
        doDebug && debugLog("  TCP_transport#_install_socket ", this.name);

        this.#_install_packetAssembler();

        this._socket
            .on("data", (data: Buffer) => this._on_socket_data(data))
            .on("close", (hadError) => this._on_socket_close(hadError))
            .on("end", () => this._on_socket_end())
            .on("error", (err: Error) => this._on_socket_error(err))
            .on("timeout", () => this._on_socket_timeout());
    }

    public sendErrorMessage(statusCode: StatusCode, extraErrorDescription: string | null): void {
        // When the Client receives an Error Message it reports the error to the application and closes the TransportConnection gracefully.
        // If a Client encounters a fatal error, it shall report the error to the application and send a CloseSecureChannel Message.
        /* c8 ignore start */
        if (doDebug) {
            debugLog(chalk.red(" sendErrorMessage        ") + chalk.cyan(statusCode.toString()));
            debugLog(chalk.red(" extraErrorDescription   ") + chalk.cyan(extraErrorDescription));
        }
        /* c8 ignore stop */

        const reason = `${statusCode.toString()}:${extraErrorDescription || ""} `;
        const errorResponse = new TCPErrorMessage({
            statusCode,
            reason
        });
        const messageChunk = packTcpMessage("ERR", errorResponse);
        this.write(messageChunk);
    }

    public prematureTerminate(err: Error, statusCode: StatusCode): void {
        // https://reference.opcfoundation.org/v104/Core/docs/Part6/6.7.3/

        /* c8 ignore next */
        doDebug && debugLog("prematureTerminate", err ? err.message : "", statusCode.toString(), "has socket = ", !!this._socket);

        doDebugFlow && errorLog("prematureTerminate from", "has socket = ", !!this._socket, new Error().stack);

        if (this._socket) {
            // a new Error rather than rewriting err.message: some Error subclasses
            // (AssertionError for one) expose message through a getter only.
            const error = new Error(`premature socket termination ${err.message} `);
            // we consider this as an error
            const _s = this._socket;
            this._socket = null;
            this.#flushCorkedSocket();
            _s.destroy(error);
            this.dispose();
        }
    }
    public forceConnectionBreak() {
        const socket = this._socket;
        if (!socket) return;
        socket.emit("error", new Error("ECONNRESET"));
        this.#flushCorkedSocket();
        socket.destroy(new Error("ECONNRESET"));
    }

    /**

     *
     * install a one time message receiver callback
     *
     * Rules:
     * * TCP_transport will not emit the ```message``` event, while the "one time message receiver" is in operation.
     * * the TCP_transport will wait for the next complete message chunk and call the provided callback func
     *   ```callback(null, messageChunk); ```
     *
     * if a messageChunk is not received within ```TCP_transport.timeout``` or if the underlying socket reports
     * an error, the callback function will be called with an Error.
     *
     */
    protected _install_one_time_message_receiver(callback: CallbackWithData): void {
        if (this.#_theCallback || this.#_timerId || this.#_on_error_during_one_time_message_receiver) {
            // the pending receiver keeps its callback; only the new request is refused.
            callback(new Error("TCP_transport: a one-time message receiver is already pending"));
            return;
        }
        this._start_one_time_message_receiver(callback);
    }

    private _fulfill_pending_promises(err: Error | null, data?: Buffer): boolean {
        if (!this.#_theCallback) return false;
        doDebugFlow && errorLog("_fulfill_pending_promises from", new Error().stack);
        const callback = this.#_theCallback;
        this.#_theCallback = undefined;
        callback(err, data);
        return true;
    }

    private _on_message_chunk_received(messageChunk: Buffer) {
        if (doTraceIncomingChunk) {
            warningLog("Transport", this.name);
            warningLog(hexDump(messageChunk));
        }
        const hadCallback = this._fulfill_pending_promises(null, messageChunk);
        this.chunkReadCount++;
        if (!hadCallback) {
            this.emit("chunk", messageChunk);
        }
    }

    private _cleanup_timers() {
        if (this.#_timerId) {
            clearTimeout(this.#_timerId);
            this.#_timerId = null;
        }
    }

    private _start_one_time_message_receiver(callback: CallbackWithData) {
        const _cleanUp = () => {
            this._cleanup_timers();
            if (this.#_on_error_during_one_time_message_receiver) {
                this._socket?.removeListener("close", this.#_on_error_during_one_time_message_receiver);
                this.#_on_error_during_one_time_message_receiver = undefined;
            }
        };

        const onTimeout = () => {
            _cleanUp();
            this._fulfill_pending_promises(new Error(`Timeout(A) in waiting for data on socket(timeout was = ${this.timeout} ms)`));
            this.dispose();
        };
        // Setup timeout detection timer ....
        this.#_timerId = setTimeout(() => {
            this.#_timerId = null;
            onTimeout();
        }, this.timeout);

        // also monitored
        if (this._socket) {
            // to do = intercept socket error as well
            this.#_on_error_during_one_time_message_receiver = (hadError: boolean) => {
                const err = new Error(`ERROR in waiting for data on socket(timeout was = ${this.timeout} ms) hadError${hadError} `);
                this._emitClose(err);
                this._fulfill_pending_promises(err);
            };
            this._socket.prependOnceListener("close", this.#_on_error_during_one_time_message_receiver);
        }

        const _callback = callback;
        this.#_theCallback = (err?: Error | null, data?: Buffer) => {
            _cleanUp();
            this.#_theCallback = undefined;
            _callback(err ?? null, data);
        };
    }

    private _on_socket_data(data: Buffer): void {
        /* c8 ignore start */
        if (!this.#packetAssembler) {
            // data arriving after dispose(): nothing to feed it to
            return;
        }
        /* c8 ignore stop */
        this.bytesRead += data.length;
        if (data.length === 0) {
            return;
        }
        try {
            this.#packetAssembler.feed(data);
        } catch (err) {
            // whatever goes wrong while assembling or dispatching a chunk (including in
            // the "chunk" listeners) must not escape the socket data handler: node would
            // turn it into an uncaught exception and take the process down. Close this
            // connection with the error instead.
            const error = err instanceof Error ? err : new Error(String(err));
            errorLog(this.name, "error while processing incoming data:", error.message);
            this._theCloseError = error;
            this.prematureTerminate(error, StatusCodes2.BadTcpInternalError);
        }
    }

    private _on_socket_close(hadError: boolean) {
        /* c8 ignore start */
        if (doDebug) {
            debugLog(chalk.red(` SOCKET CLOSE ${this.name}: `), chalk.yellow("had_error ="), chalk.cyan(hadError.toString()));
        }
        /* c8 ignore stop */
        this.dispose();
        if (this.#_theCallback) return;
        // if (hadError) {
        //     if (this._socket) {
        //         this._socket.destroy();
        //     }
        // }
        this._emitClose();
    }

    protected _emitClose(err?: Error | null) {
        err = err || this._theCloseError;
        doDebugFlow && warningLog("_emitClose ", err?.message || "", "from", new Error().stack);

        if (!this.#_closedEmitted) {
            this.#_closedEmitted = err || "noError";
            this.emit("close", err || null);
            // if (this._theCallback) {
            //     const callback = this._theCallback;
            //     this._theCallback = undefined;
            //     callback(err || null);
            // }
        } else {
            const prevClose = this.#_closedEmitted instanceof Error ? this.#_closedEmitted.message : this.#_closedEmitted;
            /* c8 ignore start */
            if (doDebug) {
                debugLog("Already emitted close event", prevClose);
                debugLog("err = ", err?.message, err);
            }
            /* c8 ignore stop */
        }
    }

    private _on_socket_end() {
        /* c8 ignore next */
        doDebug && debugLog(chalk.red(` SOCKET END: ${this.name} `), "is disconnecting  ", this.isDisconnecting());
        if (this.isDisconnecting()) {
            return;
        }
        //
        /* c8 ignore next */
        doDebug && debugLog(`${chalk.red(" Transport Connection ended")} ${this.name} `);
        const err = new Error(`${this.name}: socket has been disconnected by third party`);
        /* c8 ignore start */
        if (doDebug) {
            debugLog(" bytesRead    = ", this.bytesRead);
            debugLog(" bytesWritten = ", this.bytesWritten);
        }
        /* c8 ignore stop */
        this._theCloseError = err;

        this._fulfill_pending_promises(new Error(`Connection aborted - ended by server: ${err ? err.message : ""} `));
    }

    private _on_socket_error(err: Error) {
        /* c8 ignore next */
        doDebug && debugLog(chalk.red(` _on_socket_error:  ${this.name} `), chalk.yellow(err.message));
        // node The "close" event will be called directly following this event.
        // this._emitClose(err);
    }

    private _on_socket_timeout() {
        const msg = `socket timeout: timeout = ${this.timeout}  ${this.name} `;
        doDebug && debugLog(msg);
        this.prematureTerminate(new Error(msg), StatusCodes2.BadTimeout);
    }
}

import type net from "node:net";
import chalk from "chalk";
import { hexDump, make_debugLog, make_errorLog } from "node-opcua-debug";
import { describeWithLeakDetector as describe } from "node-opcua-leak-detector";
import { type ErrorCallback, StatusCode, StatusCodes } from "node-opcua-status-code";
import { compare_buffers } from "node-opcua-utils";
import should from "should";
import sinon from "sinon";

const debugLog = make_debugLog("TEST");
const errorLog = make_errorLog("TEST");

import { FakeServer } from "../dist/test_helpers/index.js";

// One port per test. The server is rebuilt in beforeEach, and re-binding a single
// fixed port that many times loses a race under load: close() resolves only once
// every connection has ended, so the next bind can arrive before the previous
// listener has let go. That is an EADDRINUSE that moves around, and it took master
// red. the client transport suite rebuilds its FakeServer for every test.
//
// Written out rather than computed: a port derived as `base + i` binds a number
// that appears nowhere, which no scanner can check for collisions.
const port1 = 5700;
const port2 = 5701;
const port3 = 5702;
const port4 = 5703;
const port5 = 5704;
const port6 = 5705;
const port7 = 5706;
const port8 = 5707;
const port9 = 5708;
const port10 = 5709;
const port11 = 5710;
const port12 = 5711;
const port13 = 5804;
const port14 = 5805;
const port15 = 5806;
const port16 = 5821;
const port17 = 5822;
const port18 = 5823;
const port19 = 5824;
const port20 = 5825;
const port21 = 5827;
const ports = [
    port1,
    port2,
    port3,
    port4,
    port5,
    port6,
    port7,
    port8,
    port9,
    port10,
    port11,
    port12,
    port13,
    port14,
    port15,
    port16,
    port17,
    port18,
    port19,
    port20,
    port21
];
let portIndex = 0;

import { BinaryStream } from "../../node-opcua/dist/index.js";
import {
    AcknowledgeMessage,
    ClientTCP_transport,
    packTcpMessage,
    TCP_transport,
    TCPErrorMessage,
    writeTCPMessageHeader
} from "../dist/source/index.js";

describe("testing ClientTCP_transport", function (this: Mocha.Suite) {
    this.timeout(Math.max(15 * 1000, this.timeout()));

    let clientTransport: ClientTCP_transport;
    let spyOnClose: sinon.SinonSpy;
    let spyOnConnect: sinon.SinonSpy;
    let spyOnConnectionBreak: sinon.SinonSpy;

    let fakeServer: FakeServer;
    let endpointUrl: string;

    beforeEach((done) => {
        clientTransport = new ClientTCP_transport({});

        clientTransport.timeout = 50000; // very long timeout;

        spyOnClose = sinon.spy();
        clientTransport.on("close", spyOnClose);

        spyOnConnect = sinon.spy();
        clientTransport.on("connect", spyOnConnect);

        spyOnConnectionBreak = sinon.spy();
        clientTransport.on("connection_break", spyOnConnectionBreak);

        fakeServer = new FakeServer({ port: ports[portIndex++] });
        fakeServer.initialize(() => {
            endpointUrl = fakeServer.url;
            done();
        });
    });

    afterEach((done) => {
        clientTransport.disconnect((_err) => {
            spyOnConnect.callCount.should.be.oneOf([0, 1]);
            spyOnClose.callCount.should.be.oneOf([0, 1]);
            if (spyOnConnect.callCount === 1) {
                spyOnClose.callCount.should.equal(1);
            }

            clientTransport.removeAllListeners();
            fakeServer.shutdown((err) => {
                done(err);
            });
        });
    });

    const fakeAcknowledgeMessage = new AcknowledgeMessage({
        protocolVersion: 0,
        receiveBufferSize: 8192,
        sendBufferSize: 8192,
        maxMessageSize: 100000,
        maxChunkCount: 600000
    });

    it("TCS-1 should create and connect to a client TCP", (done) => {
        const spyOnServerWrite = sinon.spy((socket, data) => {
            should.exist(data);
            // received Fake HEL Message
            // send Fake ACK response
            const messageChunk = packTcpMessage("ACK", fakeAcknowledgeMessage);
            socket.write(messageChunk);
        });

        fakeServer.pushResponse(spyOnServerWrite);

        clientTransport.connect(endpointUrl, (_err) => {
            spyOnConnect.callCount.should.eql(1);
            spyOnClose.callCount.should.eql(0);
            spyOnConnectionBreak.callCount.should.eql(0);
            spyOnServerWrite.callCount.should.eql(1);

            clientTransport.disconnect((err) => {
                spyOnConnect.callCount.should.eql(1);
                spyOnClose.callCount.should.eql(1);
                spyOnConnectionBreak.callCount.should.eql(0);
                spyOnServerWrite.callCount.should.eql(1);

                done(err);
            });
        });
    });

    it("TCS-2 should report a time out error if trying to connect to a non responding server", (done) => {
        const spyOnServerWrite = sinon.spy((_socket, _data) => {
            // DO NOTHING !!
        });
        fakeServer.pushResponse(spyOnServerWrite);

        clientTransport.timeout = 500; // very short timeout;

        clientTransport.connect(endpointUrl, (err) => {
            if (err) {
                err.message.should.containEql("Timeout");

                spyOnConnect.callCount.should.eql(0);
                spyOnClose.callCount.should.eql(0);
                spyOnConnectionBreak.callCount.should.eql(0);
                spyOnServerWrite.callCount.should.eql(1);

                done();
            } else {
                done(new Error("Should have raised a timeout error"));
            }
        });
    });

    it("TCS-3 should report an error if the server close the socket unexpectedly", (done) => {
        const spyOnServerWrite = sinon.spy((socket, data) => {
            should.exist(data);
            // received Fake HEL Message
            // Pretend the message is malformed or that the server crashed for some reason : abort now !
            socket.end();
        });
        fakeServer.pushResponse(spyOnServerWrite);

        clientTransport.timeout = 1000; // very short timeout;

        clientTransport.connect(endpointUrl, (err) => {
            if (err) {
                err.message.should.match(/Connection aborted/);
                spyOnConnect.callCount.should.eql(0);
                spyOnClose.callCount.should.eql(0);
                spyOnConnectionBreak.callCount.should.eql(0);

                done();
            } else {
                done(new Error("Should have raised a connection error"));
            }
        });
    });

    function makeError(statusCode: StatusCode) {
        should(statusCode).be.instanceOf(StatusCode);
        return new TCPErrorMessage({ statusCode: statusCode, reason: statusCode.description });
    }

    it("TCS-4 should report an error if the server reports a protocol version mismatch", (done) => {
        const spyOnServerWrite = sinon.spy((socket, _data) => {
            // received Fake HEL Message

            // Pretend the protocol version is wrong.
            const errorResponse = makeError(StatusCodes.BadProtocolVersionUnsupported);
            const messageChunk = packTcpMessage("ERR", errorResponse);
            socket.write(messageChunk);

            setImmediate(() => {
                socket.end();
            });
        });
        fakeServer.pushResponse(spyOnServerWrite);

        clientTransport.timeout = 1000; // very short timeout;

        clientTransport.connect(endpointUrl, (err) => {
            if (err) {
                err.message.should.match(/The applications do not have compatible protocol versions/);

                spyOnConnect.callCount.should.eql(0);
                spyOnClose.callCount.should.eql(0);
                spyOnConnectionBreak.callCount.should.eql(0);

                done();
            } else {
                done(new Error("transport.connect should have raised a connection error"));
            }
        });
    });

    // build a TCP message header (msgType + chunkType 'F' + total length) followed by
    // `payload`, but force the advertised total length so that the chunk is self-consistent
    // for the packet assembler yet shorter than what the message decoder expects.
    function makeRawChunk(msgType: "ACK" | "ERR" | "MSG", payload: Buffer) {
        const buffer = Buffer.alloc(8 + payload.length);
        const stream = new BinaryStream(buffer);
        writeTCPMessageHeader(msgType, "F", buffer.length, stream);
        payload.copy(buffer, 8);
        return buffer;
    }

    it("TCS-4b should report an error (and not crash) on a truncated ACK response", (done) => {
        const spyOnServerWrite = sinon.spy((socket, _data) => {
            // ACK/F chunk whose advertised length (8) carries no payload at all, instead
            // of the mandatory 20 bytes of Acknowledge fields. Note: the server deliberately
            // keeps the connection open so that the client is responsible for closing it.
            socket.write(makeRawChunk("ACK", Buffer.alloc(0)));
        });
        fakeServer.pushResponse(spyOnServerWrite);

        clientTransport.timeout = 1000;

        clientTransport.connect(endpointUrl, (err) => {
            if (err) {
                err.message.should.match(/malformed or truncated/);
                spyOnConnect.callCount.should.eql(0);
                // the failed handshake must not leave a half-open socket behind
                should.not.exist((clientTransport as unknown as { _socket: net.Socket | null })._socket);
                done();
            } else {
                done(new Error("transport.connect should have raised a connection error"));
            }
        });
    });

    it("TCS-4c should report an error (and not crash) on a truncated ERR response", (done) => {
        const spyOnServerWrite = sinon.spy((socket, _data) => {
            // ERR/F chunk carrying a StatusCode but no Reason string. The server keeps the
            // connection open so that the client is responsible for closing it.
            const payload = Buffer.alloc(4);
            payload.writeUInt32LE(StatusCodes.BadCommunicationError.value, 0);
            socket.write(makeRawChunk("ERR", payload));
        });
        fakeServer.pushResponse(spyOnServerWrite);

        clientTransport.timeout = 1000;

        clientTransport.connect(endpointUrl, (err) => {
            if (err) {
                err.message.should.match(/malformed or truncated/);
                spyOnConnect.callCount.should.eql(0);
                // the failed handshake must not leave a half-open socket behind
                should.not.exist((clientTransport as unknown as { _socket: net.Socket | null })._socket);
                done();
            } else {
                done(new Error("transport.connect should have raised a connection error"));
            }
        });
    });

    // an Acknowledge payload: protocolVersion, receiveBufferSize, sendBufferSize,
    // maxMessageSize, maxChunkCount
    function makeAckPayload(receiveBufferSize: number, sendBufferSize: number) {
        const payload = Buffer.alloc(20);
        payload.writeUInt32LE(0, 0);
        payload.writeUInt32LE(receiveBufferSize, 4);
        payload.writeUInt32LE(sendBufferSize, 8);
        payload.writeUInt32LE(100000, 12);
        payload.writeUInt32LE(0, 16);
        return payload;
    }

    function shouldFailHandshake(reply: Buffer, expectedError: RegExp, done: Mocha.Done) {
        // the server keeps the connection open so that the client is responsible for closing it.
        fakeServer.pushResponse(sinon.spy((socket, _data) => socket.write(reply)));

        clientTransport.timeout = 1000;

        clientTransport.connect(endpointUrl, (err) => {
            if (err) {
                should(err.message).match(expectedError);
                spyOnConnect.callCount.should.eql(0);
                // the failed handshake must not leave a half-open socket behind
                should.not.exist((clientTransport as unknown as { _socket: net.Socket | null })._socket);
                done();
            } else {
                done(new Error("transport.connect should have raised a connection error"));
            }
        });
    }

    it("TCS-4d should report an error (and not crash) on an ACK whose receiveBufferSize is below the header size - #1782", (done) => {
        shouldFailHandshake(makeRawChunk("ACK", makeAckPayload(4, 8192)), /invalid buffer size/, done);
    });

    it("TCS-4e should report an error (and not crash) on an ACK with a zero sendBufferSize - #1782", (done) => {
        shouldFailHandshake(makeRawChunk("ACK", makeAckPayload(8192, 0)), /invalid buffer size/, done);
    });

    it("TCS-4f should report an error (and not crash) when HEL is answered by neither ACK nor ERR - #1782", (done) => {
        shouldFailHandshake(makeRawChunk("MSG", makeAckPayload(4, 8192)), /unexpected message type/, done);
    });

    it("TCS-4g should close the connection with the error, not crash, when a chunk listener throws", (done) => {
        // the throw happens inside the socket "data" handler, where nothing but the
        // transport itself can catch it: before the fix it was an uncaught exception.
        const message1 = Buffer.alloc(10);
        const spyOnServerWrite = sinon.spy((socket: net.Socket, data: Buffer) => {
            if (spyOnServerWrite.callCount === 1) {
                socket.write(packTcpMessage("ACK", fakeAcknowledgeMessage));
            } else {
                socket.write(data); // echo the chunk back
            }
        });
        fakeServer.pushResponse(spyOnServerWrite);
        fakeServer.pushResponse(spyOnServerWrite);

        clientTransport.timeout = 1000;

        clientTransport.on("chunk", () => {
            throw new Error("listener failure");
        });
        clientTransport.on("close", (err) => {
            should(err).be.instanceOf(Error);
            should((err as Error).message).match(/listener failure/);
            done();
        });

        clientTransport.connect(endpointUrl, (err) => {
            should.not.exist(err);
            const chunk = Buffer.alloc(18);
            writeTCPMessageHeader("MSG", "F", chunk.length, new BinaryStream(chunk));
            message1.copy(chunk, 8);
            clientTransport.write(chunk);
        });
    });

    it("TCS-4h write() should report an inconsistent chunk through the callback instead of throwing", (done) => {
        fakeServer.pushResponse(
            sinon.spy((socket: net.Socket, _data: Buffer) => socket.write(packTcpMessage("ACK", fakeAcknowledgeMessage)))
        );
        clientTransport.timeout = 1000;
        clientTransport.connect(endpointUrl, (err) => {
            should.not.exist(err);
            // header announces 100 bytes, the chunk has 18
            const chunk = Buffer.alloc(18);
            writeTCPMessageHeader("MSG", "F", 100, new BinaryStream(chunk));
            clientTransport.write(chunk, (err2) => {
                should(err2).be.instanceOf(Error);
                should((err2 as Error).message).match(/header announces 100 bytes/);
                done();
                return undefined;
            });
        });
    });

    it("TCS-5 should connect and forward subsequent message chunks after a valid HEL/ACK transaction", (done) => {
        // lets build the subsequent message
        const message1 = Buffer.alloc(10);
        message1.writeUInt32BE(0xdeadbeef, 0);
        message1.writeUInt32BE(0xfefefefe, 4);
        message1.writeUInt16BE(0xffff, 8);

        let counter = 1;
        const spyOnServerWrite = sinon.spy((socket, data) => {
            debugLog(chalk.cyan.bold("\ncounter = "), counter);
            debugLog(chalk.yellow.bold(hexDump(data)));
            if (counter === 1) {
                // HEL/ACK transaction
                const messageChunk = packTcpMessage("ACK", fakeAcknowledgeMessage);
                counter += 1;
                socket.write(messageChunk);
            } else if (counter === 2) {
                counter += 1;
                data.length.should.equal(18);

                compare_buffers(data.slice(8), message1);
                socket.write(data);
            } else {
                errorLog(" UNWANTED PACKET");
            }
            counter.should.be.lessThan(4);
        });
        fakeServer.pushResponse(spyOnServerWrite);
        fakeServer.pushResponse(spyOnServerWrite);
        fakeServer.pushResponse(spyOnServerWrite);

        clientTransport.timeout = 1000; // very short timeout;

        clientTransport.on("chunk", (message_chunk) => {
            debugLog(chalk.cyan.bold(hexDump(message_chunk)));
            compare_buffers(message_chunk.slice(8), message1);

            spyOnConnect.callCount.should.eql(1);
            spyOnClose.callCount.should.eql(0);
            spyOnConnectionBreak.callCount.should.eql(0);

            spyOnServerWrite.callCount.should.eql(2);

            done();
        });

        /**
         * ```createChunk``` is used to construct a pre-allocated chunk to store up to ```length``` bytes of data.
         * The created chunk includes a prepended header for ```chunk_type``` of size ```self.headerSize```.
         *
         * @method createChunk
         * @param msgType
         * @param chunkType {String} chunk type. should be 'F' 'C' or 'A'
         * @param length
         * @return a buffer object with the required length representing the chunk.
         *
         * Note:
         *  - only one chunk can be created at a time.
         *  - a created chunk should be committed using the ```write``` method before an other one is created.
         */
        function createChunk(msgType: "MSG", chunkType: "A" | "F", headerSize: number, length: number) {
            should(msgType).eql("MSG");
            const totalLength = length + headerSize;
            const buffer = Buffer.alloc(totalLength);
            const stream = new BinaryStream(buffer);
            writeTCPMessageHeader("MSG", chunkType, totalLength, stream);
            return buffer;
        }
        clientTransport.connect(endpointUrl, (err) => {
            if (err) {
                errorLog(chalk.bgWhite.red(" err = "), err.message);
            }
            should.not.exist(err);
            const buf = createChunk("MSG", "F", TCP_transport.headerSize, message1.length);
            message1.copy(buf, TCP_transport.headerSize, 0, message1.length);
            clientTransport.write(buf);
        });
    });

    it("TCS-6 should close the socket and emit a close event when disconnect() is called", (done) => {
        let counter = 1;

        let server_confirms_that_server_socket_has_been_closed = false;
        let transport_confirms_that_close_event_has_been_processed = false;

        const spyOnServerWrite = sinon.spy((socket, data) => {
            debugLog(chalk.cyan.bold("\ncounter = "), counter);
            debugLog(chalk.yellow.bold(hexDump(data)));
            if (counter === 1) {
                // HEL/ACK transaction
                const messageChunk = packTcpMessage("ACK", fakeAcknowledgeMessage);
                counter += 1;
                socket.write(messageChunk);
                return;
            }
            throw new Error("unexpected data received");
        });
        fakeServer.pushResponse(spyOnServerWrite);
        fakeServer.pushResponse(spyOnServerWrite);

        fakeServer.on("end", () => {
            server_confirms_that_server_socket_has_been_closed = true;
        });

        clientTransport.timeout = 1000; // very short timeout;

        clientTransport.on("close", (err) => {
            transport_confirms_that_close_event_has_been_processed.should.eql(false, "close event shall only be received once");
            transport_confirms_that_close_event_has_been_processed = true;
            should(err).be.eql(null, "close event shall have err===null, when disconnection is initiated by the client itself");
        });

        clientTransport.connect(endpointUrl, (err) => {
            if (err) {
                errorLog(chalk.bgWhite.red(" err = "), err.message);
            }
            should.not.exist(err);
            server_confirms_that_server_socket_has_been_closed.should.equal(false);
            transport_confirms_that_close_event_has_been_processed.should.equal(false);
            clientTransport.disconnect((err) => {
                if (err) {
                    errorLog(chalk.bgWhite.red(" err = "), err.message);
                }
                should.not.exist(err);
                // Both flags are set from socket 'close' handlers, which are events, not
                // continuations: a single setImmediate is not a guarantee that either has
                // run. It held while the machine was idle and stopped holding under the
                // parallel runner - the EADDRINUSE on this file was masking it. Wait for
                // the condition instead of assuming a tick is enough.
                const deadline = Date.now() + 2000;
                const check = () => {
                    const settled =
                        server_confirms_that_server_socket_has_been_closed &&
                        transport_confirms_that_close_event_has_been_processed;
                    if (!settled && Date.now() < deadline) {
                        setImmediate(check);
                        return;
                    }
                    server_confirms_that_server_socket_has_been_closed.should.equal(true);
                    transport_confirms_that_close_event_has_been_processed.should.equal(true);
                    done(err);
                };
                setImmediate(check);
            });
        });
    });

    it("TCS-7 should dispose the socket and emit a close event when socket is closed by the other end", (done) => {
        let counter = 1;

        let _server_confirms_that_server_socket_has_been_closed = false;
        let transport_confirms_that_close_event_has_been_processed = false;

        const spyOnServerWrite = sinon.spy((socket, data) => {
            debugLog(chalk.cyan.bold("\ncounter = "), counter);
            debugLog(chalk.yellow.bold(hexDump(data)));
            if (counter === 1) {
                // HEL/ACK transaction
                const messageChunk = packTcpMessage("ACK", fakeAcknowledgeMessage);
                counter += 1;
                socket.write(messageChunk);

                setTimeout(() => {
                    debugLog(" Aborting server ");
                    socket.end(); // close after 10 ms
                }, 10);
            } else if (counter === 2) {
                //
            } else {
                throw new Error("unexpected data received");
            }
        });
        fakeServer.pushResponse(spyOnServerWrite);

        fakeServer.on("end", () => {
            _server_confirms_that_server_socket_has_been_closed = true;
        });

        clientTransport.timeout = 1000; // very short timeout;
        clientTransport.on("close", (err) => {
            transport_confirms_that_close_event_has_been_processed.should.eql(false, "close event shall only be received once");

            transport_confirms_that_close_event_has_been_processed = true;

            should(err).be.instanceOf(
                Error,
                "the close event should pass a valid Error object because disconnection is caused by external event"
            );

            done();
        });

        clientTransport.connect(endpointUrl, (err) => {
            should.not.exist(err);
        });
    });

    it("TCS-8 should send 'close' event on internal timeout - #1205", (done) => {
        clientTransport.timeout = 100;

        const spyOnServerWrite = sinon.spy((socket, data) => {
            should.exist(data);
            // received Fake HEL Message
            // send Fake ACK response
            const messageChunk = packTcpMessage("ACK", fakeAcknowledgeMessage);
            socket.write(messageChunk);
        });
        fakeServer.pushResponse(spyOnServerWrite);

        clientTransport.on("connect", () => {
            console.log("A - transport connected");
        });

        clientTransport.on("close", () => {
            clearTimeout(timeoutId);
            done();
        });

        clientTransport.connect(endpointUrl, () => {
            console.log("B - transport connected");
            console.log("C - now doing nothing, waiting for timeout to occur");
        });

        console.log("transport.timeout ", clientTransport.timeout);

        const timeoutId = setTimeout(() => {
            done(new Error("TEST: the ClientTCP_transport didn't receive the socket_close event as the communication timed out"));
        }, clientTransport.timeout + 10000);
    });

    it("TCS-10 should release socket immediately when HEL/ACK fails", (done) => {
        const spyOnServerWrite = sinon.spy((_socket: net.Socket, _data: Buffer) => {
            // server accepts TCP connection but sends no HEL response
        });
        fakeServer.pushResponse(spyOnServerWrite);

        clientTransport.timeout = 500;

        let destroyCalled = false;
        let endCalled = false;

        type OnAckResponse = (externalCallback: ErrorCallback, err: Error | null, data?: Buffer) => void;
        type ClientTCPTransportPrivate = { _on_ACK_response: OnAckResponse; _socket: net.Socket | null };
        const clientTCPTransportProto = ClientTCP_transport.prototype as unknown as ClientTCPTransportPrivate;

        const origOnAckResponse = clientTCPTransportProto._on_ACK_response;
        const stub = sinon.stub(clientTCPTransportProto, "_on_ACK_response").callsFake(function patchedOnAck(
            this: ClientTCPTransportPrivate,
            externalCallback,
            err,
            data
        ) {
            if (err || !data) {
                const sock = this._socket;
                if (sock) {
                    const origEnd = sock.end.bind(sock);
                    const origDestroy = sock.destroy.bind(sock);
                    sock.end = ((...args: Parameters<typeof origEnd>) => {
                        endCalled = true;
                        return origEnd(...args);
                    }) as typeof sock.end;
                    sock.destroy = (...args: Parameters<typeof origDestroy>) => {
                        destroyCalled = true;
                        return origDestroy(...args);
                    };
                }
            }
            return origOnAckResponse.call(this, externalCallback, err, data);
        });

        let restored = false;
        const restoreStub = () => {
            if (restored) return;
            restored = true;
            stub.restore();
        };
        // safety net: ensure the stub is restored even if the connect callback never fires
        const safetyTimer = setTimeout(restoreStub, clientTransport.timeout + 5000);
        safetyTimer.unref?.();

        try {
            clientTransport.connect(endpointUrl, (err) => {
                clearTimeout(safetyTimer);
                try {
                    should.exist(err);
                    should(err?.message).containEql("Timeout");
                    should.not.exist(
                        (clientTransport as unknown as { _socket: net.Socket | null })._socket,
                        "_socket reference must be cleared after failure"
                    );
                    endCalled.should.eql(false, "socket.end() must not be called");
                    destroyCalled.should.eql(true, "socket.destroy() must be called");
                    spyOnConnect.callCount.should.eql(0);
                    done();
                } catch (e) {
                    done(e as Error);
                } finally {
                    restoreStub();
                }
            });
        } catch (e) {
            clearTimeout(safetyTimer);
            restoreStub();
            throw e;
        }
    });

    it("TCS-9 should returns an error if url has invalid port", (done) => {
        clientTransport.connect("opc.tcp://localhost:XXXXX/SomeAddress", (err) => {
            if (err) {
                const regexp_1 = /EADDRNOTAVAIL|ECONNREFUSED/; // node v0.10
                const regexp_2 = /port(" option)* should be/; // node >v0.10 < 9.000
                const regexp_3 = /Port should be > 0 and < 65536. Received NaN/; // node >= 9.00
                const regexp_4 = /ERR_SOCKET_BAD_PORT|Port should be >= 0 and < 65536. Received NaN./; // node > 10.20
                const regexp_5 = /ERR_SOCKET_BAD_PORT|Port should be >= 0 and < 65536. Received type number/; // node > 19.0
                const regexp_6 = /Invalid endpoint url/; // URL parsing
                const test1 = !!err.message.match(regexp_1);
                const test2 = !!err.message.match(regexp_2);
                const test3 = !!err.message.match(regexp_3);
                const test4 = !!err.message.match(regexp_4);
                const test5 = !!err.message.match(regexp_5);
                const test6 = !!err.message.match(regexp_6);
                (test1 || test2 || test3 || test4 || test5 || test6).should.eql(
                    true,
                    `expecting one of those error message. got: ${err.message}`
                );
                done();
            } else {
                done(new Error("Should have raised a connection error"));
            }
        });
    });

    it("TCS-11 should release the socket on a well-formed ERR reply when the server holds the connection open", (done) => {
        const spyOnServerWrite = sinon.spy((socket: net.Socket, _data: Buffer) => {
            // A well-formed ERR whose StatusCode does not appear on the client's
            // backoff abort list. The server deliberately keeps the connection open,
            // so the client is responsible for tearing the socket down - as it
            // already does on the malformed and no-data failure paths.
            const errorResponse = makeError(StatusCodes.BadTcpServerTooBusy);
            socket.write(packTcpMessage("ERR", errorResponse));
        });
        fakeServer.pushResponse(spyOnServerWrite);

        clientTransport.timeout = 1000;

        clientTransport.connect(endpointUrl, (err) => {
            if (err) {
                err.message.should.match(/BadTcpServerTooBusy/);
                spyOnConnect.callCount.should.eql(0);
                // the failed handshake must not leave a half-open socket behind
                should.not.exist((clientTransport as unknown as { _socket: net.Socket | null })._socket);
                done();
            } else {
                done(new Error("transport.connect should have raised a connection error"));
            }
        });
    });

    it("TCS-12 should not throw when connect() is retried on the same transport after a well-formed ERR", (done) => {
        const spyOnServerWrite = sinon.spy((socket: net.Socket, _data: Buffer) => {
            const errorResponse = makeError(StatusCodes.BadTcpServerTooBusy);
            socket.write(packTcpMessage("ERR", errorResponse));
        });
        fakeServer.pushResponse(spyOnServerWrite);

        clientTransport.timeout = 1000;

        clientTransport.connect(endpointUrl, (err1) => {
            should.exist(err1);
            should.not.exist((clientTransport as unknown as { _socket: net.Socket | null })._socket);

            // Re-enter connect() on the SAME transport object, exactly as the backoff
            // retry does. Before the fix a leaked socket was still installed and
            // _install_socket threw "already have a socket" synchronously
            // out of the reconnection timer and crashing the process. The retry here
            // targets a refused port so it fails cleanly through the callback instead.
            let synchronousThrow: Error | null = null;
            try {
                clientTransport.connect("opc.tcp://localhost:1", (err2) => {
                    should.exist(err2);
                    should(synchronousThrow).eql(null);
                    done();
                });
            } catch (e) {
                synchronousThrow = e as Error;
                done(new Error(`connect() retry threw synchronously: ${synchronousThrow.message}`));
            }
        });
    });

    it("TCS-13 should close the connection when the bytes following ACK in the same packet announce an oversized chunk", (done) => {
        const spyOnServerWrite = sinon.spy((socket, _data) => {
            // a chunk header announcing far more than the receive buffer just negotiated
            const oversizedChunkHeader = Buffer.alloc(8);
            oversizedChunkHeader.write("MSGF", 0, "ascii");
            oversizedChunkHeader.writeUInt32LE(0x7fffffff, 4);
            socket.write(Buffer.concat([packTcpMessage("ACK", fakeAcknowledgeMessage), oversizedChunkHeader]));
        });
        fakeServer.pushResponse(spyOnServerWrite);

        clientTransport.on("chunk", (_messageChunk) => {
            done(new Error("Not expecting a message"));
        });
        clientTransport.on("close", () => {
            spyOnConnect.callCount.should.eql(1);
            done();
        });
        clientTransport.connect(endpointUrl, (err) => {
            should.not.exist(err);
        });
    });

    it("TCS-14 should keep the receive buffer size it sent in its Hello when the Acknowledge announces a larger one", (done) => {
        const ownReceiveBufferSize = 64 * 1024;
        // the transport of beforeEach never connected: replace it by one with its own Hello sizes
        clientTransport.removeAllListeners();
        clientTransport.dispose();
        clientTransport = new ClientTCP_transport({ receiveBufferSize: ownReceiveBufferSize });
        clientTransport.on("connect", spyOnConnect);
        clientTransport.on("close", spyOnClose);

        const largeAcknowledgeMessage = new AcknowledgeMessage({
            protocolVersion: 0,
            receiveBufferSize: 0xffffffff,
            sendBufferSize: 0xffff,
            maxMessageSize: 0xffffffff,
            maxChunkCount: 0xffffffff
        });
        const spyOnServerWrite = sinon.spy((socket, _data) => {
            // a chunk header announcing more than the client said it can receive
            const largeChunkHeader = Buffer.alloc(8);
            largeChunkHeader.write("MSGF", 0, "ascii");
            largeChunkHeader.writeUInt32LE(4 * ownReceiveBufferSize, 4);
            socket.write(Buffer.concat([packTcpMessage("ACK", largeAcknowledgeMessage), largeChunkHeader]));
        });
        fakeServer.pushResponse(spyOnServerWrite);

        clientTransport.on("chunk", (_messageChunk) => {
            done(new Error("Not expecting a message"));
        });
        clientTransport.on("close", () => {
            spyOnConnect.callCount.should.eql(1);
            should(clientTransport.receiveBufferSize).eql(ownReceiveBufferSize);
            // the values of the server still apply to what the client sends
            should(clientTransport.parameters?.receiveBufferSize).eql(0xffffffff);
            done();
        });
        clientTransport.connect(endpointUrl, (err) => {
            should.not.exist(err);
        });
    });
});

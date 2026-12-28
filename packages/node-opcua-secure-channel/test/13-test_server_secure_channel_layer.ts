import type { EventEmitter } from "node:events";
import os from "node:os";
import { BinaryStream } from "node-opcua-binary-stream";
import { hexDump } from "node-opcua-crypto";
import { make_debugLog } from "node-opcua-debug";
import { redirectToFile } from "node-opcua-debug/nodeJS.js";
import type { BaseUAObject } from "node-opcua-factory";
import { describeWithLeakDetector as describe } from "node-opcua-leak-detector";
import { GetEndpointsResponse } from "node-opcua-service-endpoints";
import { StatusCodes } from "node-opcua-status-code";
import { HelloMessage } from "node-opcua-transport";
import * as fixtures from "node-opcua-transport/testFixtures.js";
import { helloMessage1 } from "node-opcua-transport/testFixtures.js"; // HEL
import { TransportPairDirect } from "node-opcua-transport/testHelpers.js";
import { OpenSecureChannelRequest, ReadRequest, SecurityTokenRequestType, ServiceFault } from "node-opcua-types";
import should from "should";
import sinon from "sinon";
import {
    AsymmetricAlgorithmSecurityHeader,
    type Message,
    MessageBuilder,
    MessageChunker,
    MessageSecurityMode,
    SecurityPolicy,
    ServerSecureChannelLayer,
    type ServerSecureChannelParent,
    SymmetricAlgorithmSecurityHeader
} from "../dist/source/index.js";

const assertThrow = async (func: () => Promise<void>, errRegEx: RegExp) => {
    let hasThrown = false;
    try {
        await func();
    } catch (err) {
        hasThrown = true;
        (err as Error).message.should.match(errRegEx);
    }
    hasThrown.should.equal(true, "Function should have thrown an exception");
};

const waitUntilCondition = (predicate: () => boolean, timeout: number, message: string): Promise<void> => {
    const start = Date.now();
    return new Promise<void>((resolve, reject) => {
        const interval = setInterval(() => {
            if (predicate()) {
                clearInterval(interval);
                resolve();
            } else if (Date.now() - start > timeout) {
                clearInterval(interval);
                reject(new Error(`Timeout waiting for condition : ${message}`));
            }
        }, 100);
    });
};
function waitForEvent<T>(emitter: EventEmitter, eventName: string, timeout: number): Promise<T> {
    return new Promise<T>((resolve, reject) => {
        const timer = setTimeout(() => {
            reject(new Error(`Timeout waiting for event ${eventName}`));
        }, timeout);
        emitter.once(eventName, (...args: unknown[]) => {
            clearTimeout(timer);
            resolve(args[0] as T);
        });
    });
}

async function decodeClientMessage(packet: Buffer): Promise<BaseUAObject> {
    const messageBuilder = new MessageBuilder({ getDerivedKey: () => null }, { name: "test client" });
    messageBuilder.setSecurity(MessageSecurityMode.None, SecurityPolicy.None);
    const messagePromise = waitForEvent<BaseUAObject>(messageBuilder, "message", 1000);
    messageBuilder.feed(packet);
    try {
        return await messagePromise;
    } finally {
        messageBuilder.dispose();
    }
}

async function terminiateSecureChannelLayer(serverSecureChannel: ServerSecureChannelLayer): Promise<void> {
    return new Promise((resolve) => {
        serverSecureChannel.close(() => {
            serverSecureChannel.dispose();
            resolve();
        });
    });
}

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function openServerSecureChannel(channelId = 10, timeout = 1000) {
    const transportPair = new TransportPairDirect();
    const serverSecureChannel = new ServerSecureChannelLayer({
        parent: null as unknown as ServerSecureChannelParent,
        timeout
    });
    serverSecureChannel.setSecurity(MessageSecurityMode.None, SecurityPolicy.None);
    serverSecureChannel.channelId = channelId;

    const initPromise = new Promise<void>((resolve, reject) => {
        serverSecureChannel.init(transportPair.server, (err) => (err ? reject(err) : resolve()));
    });
    await pause(10);
    transportPair.client.write(Buffer.from(fixtures.helloMessage1));
    await initPromise;

    const openResponsePromise = waitForEvent<Buffer>(transportPair.client, "data", 1000);
    transportPair.client.write(Buffer.from(fixtures.openChannelRequest1));
    await openResponsePromise;
    await waitUntilCondition(() => serverSecureChannel.isOpened, 1000, "secure channel to open");
    return { transportPair, serverSecureChannel };
}

async function closeServerSecureChannel(transportPair: TransportPairDirect, serverSecureChannel: ServerSecureChannelLayer) {
    await terminiateSecureChannelLayer(serverSecureChannel);
    await new Promise<void>((resolve) => transportPair.shutdown(() => resolve()));
}

async function withSuppressedConsoleOutput(action: () => Promise<void>): Promise<void> {
    return new Promise<void>((resolve, reject) => {
        let actionError: Error | undefined;
        redirectToFile(
            "decode_fault_queue.log",
            (done) => {
                action().then(
                    () => done(),
                    (err: Error) => {
                        actionError = err;
                        done();
                    }
                );
            },
            () => (actionError ? reject(actionError) : resolve())
        );
    });
}

const _debugLog = make_debugLog("13-test_server_secure_channel_layer");

describe("testing ServerSecureChannelLayer ", function (this: Mocha.Context) {
    this.timeout(Math.max(10000, this.timeout()));

    it("KK1 should create a ServerSecureChannelLayer", () => {
        const serverSecureChannel = new ServerSecureChannelLayer({ parent: null as unknown as ServerSecureChannelParent });
        serverSecureChannel.setSecurity(MessageSecurityMode.None, SecurityPolicy.None);
        serverSecureChannel.timeout.should.be.greaterThan(100);

        serverSecureChannel.dispose();
    });

    it("KK2 should end with a timeout if no message is received from client", async () => {
        const transportPair = new TransportPairDirect();

        const serverSecureChannel = new ServerSecureChannelLayer({
            parent: null as unknown as ServerSecureChannelParent,
            timeout: 50 // very short timeout
        });

        serverSecureChannel.setSecurity(MessageSecurityMode.None, SecurityPolicy.None);
        serverSecureChannel.timeout.should.eql(50);

        const spyAbort = sinon.spy();
        serverSecureChannel.on("abort", spyAbort);

        // the socket is opened but an Hello Message will never be sent
        // causeing the serverSecureChannel to timeout

        await assertThrow(async () => {
            await new Promise<void>((resolve, reject) => {
                serverSecureChannel.init(transportPair.server, (err) => (err ? reject(err) : resolve()));
            });
        }, /timeout/);

        spyAbort.callCount.should.eql(1, "expecting abort event to be raised only once");

        // note: if init fails, we may not call serverSecureChannel.close() !
    });

    it("KK3 should end with a timeout if HEL/ACK is OK but no further message is received from client", async () => {
        const transportPair = new TransportPairDirect();

        const timeout = 1000;
        const serverSecureChannel = new ServerSecureChannelLayer({
            parent: null as unknown as ServerSecureChannelParent,
            timeout: timeout
        });
        serverSecureChannel.setSecurity(MessageSecurityMode.None, SecurityPolicy.None);

        try {
            const abortSpy = sinon.spy();
            serverSecureChannel.on("abort", abortSpy);

            const abortPromise = waitForEvent<Error>(serverSecureChannel, "abort", 20 * timeout);

            // #region  set up secure channel until HEL/ACK
            const initPromise = new Promise<void>((resolve, reject) => {
                serverSecureChannel.init(transportPair.server, (err) => (err ? reject(err) : resolve()));
            });
            await pause(10);
            transportPair.client.write(helloMessage1);
            await initPromise;
            // #endregion

            // now the server has received a valid HELLO request and has sent back an ACKNOWLEDGE
            // but the client does not send the expected OpenSecureChannelRequest
            // so the server shall timeout and emit an "abort" event

            const err = await abortPromise;
            should.exist(err);

            err.message.should.match(/Timeout waiting for OpenChannelRequest/);
        } finally {
            await terminiateSecureChannelLayer(serverSecureChannel);
        }
    });

    it("KK4 should return an error and shutdown if first message is not OpenSecureChannelRequest ", async () => {
        const transportPair = new TransportPairDirect();

        const serverSecureChannel = new ServerSecureChannelLayer({
            parent: null as unknown as ServerSecureChannelParent
        });
        serverSecureChannel.setSecurity(MessageSecurityMode.None, SecurityPolicy.None);

        serverSecureChannel.timeout = 1000;

        try {
            // #region  set up secure channel until HEL/ACK
            const initPromise = new Promise<void>((resolve, reject) => {
                serverSecureChannel.init(transportPair.server, (err) => (err ? reject(err) : resolve()));
            });
            await pause(10);
            transportPair.client.write(helloMessage1);
            await initPromise;
            // #endregion

            console.log("!!! WRITING INVALID MESSAGE !!!");
            const abortPromise = waitForEvent<Error>(serverSecureChannel, "abort", 20 * serverSecureChannel.timeout);

            // send a a second message which is not an OpenSecureChannelRequest
            const { getEndpointsRequest1 } = fixtures; // GetEndpointsRequest
            transportPair.client.write(getEndpointsRequest1);

            const err = await abortPromise;
            console.log("abort message received with ", err.message);
            should.exist(err, "expecting an error here");
            should.exist((err as Error).message);
            (err as Error).message.should.match(/Expecting OpenSecureChannelRequest/);
        } finally {
            await terminiateSecureChannelLayer(serverSecureChannel);
        }

        // send a invalid TCP message
    });

    it("KK5 should handle a OpenSecureChannelRequest and pass no err in the init callback ", async () => {
        const transportPair = new TransportPairDirect();

        // Given a ServerSecureChannelLayer
        const serverSecureChannel = new ServerSecureChannelLayer({
            parent: null as unknown as ServerSecureChannelParent,
            timeout: 1000
        });
        serverSecureChannel.setSecurity(MessageSecurityMode.None, SecurityPolicy.None);

        // #region  set up secure channel until HEL/ACK
        const initPromise = new Promise<void>((resolve, reject) => {
            serverSecureChannel.init(transportPair.server, (err) => (err ? reject(err) : resolve()));
        });
        await pause(10);
        const { helloMessage1 } = fixtures; // HEL
        transportPair.client.write(helloMessage1);
        await initPromise;
        // #endregion

        // at this time, serverSecureChannel has not recevied OpenSecureChannelRequest yet
        serverSecureChannel.isOpened.should.equal(false);

        // #region send a valid OpenSecureChannelRequest
        const { openChannelRequest1 } = fixtures; // OPN
        transportPair.client.write(openChannelRequest1);
        // #endregion

        // now the server has received a valid OpenSecureChannelRequest
        // and shall have sent back an OpenSecureChannelResponse
        await waitUntilCondition(() => serverSecureChannel.isOpened, 2000, "isOpened");

        // serverSecureChannel should now be ready to accept messages

        await terminiateSecureChannelLayer(serverSecureChannel);
    });

    it("KK6 should handle a OpenSecureChannelRequest start emitting subsequent messages ", async () => {
        const transportPair = new TransportPairDirect();

        const serverSecureChannel = new ServerSecureChannelLayer({
            parent: null as unknown as ServerSecureChannelParent
        });
        serverSecureChannel.setSecurity(MessageSecurityMode.None, SecurityPolicy.None);
        serverSecureChannel.timeout = 50;
        serverSecureChannel.channelId = 8;

        // #region  set up secure channel until HEL/ACK
        const initPromise = new Promise<void>((resolve, reject) => {
            serverSecureChannel.init(transportPair.server, (err) => (err ? reject(err) : resolve()));
        });
        await pause(10);
        const { helloMessage1 } = fixtures; // HEL
        transportPair.client.write(helloMessage1);
        await initPromise;
        // #endregion

        // send OpenChannelRequest
        const { openChannelRequest1 } = fixtures; // OPN
        transportPair.client.write(openChannelRequest1);

        await waitUntilCondition(
            () => serverSecureChannel.isOpened,
            1000,
            "expecting ServerSecureChannel to enter the IsOpened state"
        );

        const onMessageSpy = sinon.spy();
        serverSecureChannel.on("message", onMessageSpy);

        const { getEndpointsRequest1 } = fixtures; // GetEndPoints
        getEndpointsRequest1.writeInt16LE(serverSecureChannel.channelId, 8);
        transportPair.client.write(getEndpointsRequest1);

        await waitUntilCondition(() => onMessageSpy.callCount >= 1, 1000, "expecting to receive a 'message' event");

        const message = onMessageSpy.getCall(0).args[0];
        message.request.schema.name.should.equal("GetEndpointsRequest");

        await terminiateSecureChannelLayer(serverSecureChannel);
    });

    it("KK7 should handle a CloseSecureChannelRequest directly and emit a abort event", async () => {
        const transportPair = new TransportPairDirect();

        const serverSecureChannel = new ServerSecureChannelLayer({
            parent: null as unknown as ServerSecureChannelParent
        });
        serverSecureChannel.setSecurity(MessageSecurityMode.None, SecurityPolicy.None);
        serverSecureChannel.timeout = 50;
        serverSecureChannel.init(transportPair.server, (err) => {
            should.not.exist(err);
        });

        let nb_on_message_calls = 0;
        const response = new GetEndpointsResponse();
        serverSecureChannel.on("message", (message) => {
            console.log("message ", message.request.toString());
            message.request.schema.name.should.not.equal("CloseSecureChannelRequest");
            nb_on_message_calls.should.equal(0);
            nb_on_message_calls += 1;

            message.request.schema.name.should.equal("GetEndpointsRequest");
            serverSecureChannel.send_response("MSG", response, message, () => {
                /** */
            });
        });

        serverSecureChannel.on("abort", () => {
            console.log("Receive Abort");
        });
        async function send(message: Buffer): Promise<void> {
            await new Promise((resolve) => {
                transportPair.client.once("data", resolve);
                transportPair.client.write(message);
            });
        }
        async function send2(message: Buffer): Promise<void> {
            await new Promise((resolve) => {
                serverSecureChannel.once("abort", resolve);
                transportPair.client.write(message);
            });
        }
        console.log("writing Hello");
        const { helloMessage1 } = fixtures; // HEL
        await send(helloMessage1);

        console.log("writing fake_OpenSecureChannelRequest");
        const { openChannelRequest1 } = fixtures; // OPN
        await send(openChannelRequest1);

        console.log("writing fake_GetEndpointsRequest");
        const { getEndpointsRequest1 } = fixtures; // GEP
        getEndpointsRequest1.writeInt16LE(serverSecureChannel.channelId, 8);
        await send(getEndpointsRequest1);

        console.log("writing fake_CloseSecureChannelRequest");
        const { closeSecureChannelRequest1 } = fixtures; // CLO
        closeSecureChannelRequest1.writeInt16LE(serverSecureChannel.channelId, 8);
        await send2(closeSecureChannelRequest1);
        console.log("done with fake_CloseSecureChannelRequest");

        serverSecureChannel.dispose();

        transportPair.shutdown(() => {
            /** */
        });
    });

    function testCorruptedOpenSecureChannel(messages: Buffer[], done: () => void) {
        const transportPair = new TransportPairDirect();

        let server_has_emitted_the_abort_message = false;
        const serverSecureChannel = new ServerSecureChannelLayer({
            parent: null as unknown as ServerSecureChannelParent
        });
        serverSecureChannel.setSecurity(MessageSecurityMode.None, SecurityPolicy.None);

        serverSecureChannel.timeout = 1000;

        let err: Error | null | undefined;
        serverSecureChannel.init(transportPair.server, (_err) => {
            err = _err;

            serverSecureChannel.close(() => {
                serverSecureChannel.dispose();
                server_has_emitted_the_abort_message.should.equal(true);
                // the abort is reported through the "abort" event, not through init's
                // callback, which is what FUZZ7 asserts for the same helper. The line that
                // stood here expected an error message instead, behind a `?.` that meant it
                // never ran for any of FUZZ4-6, the only callers there have ever been.
                should.not.exist(err);
                done();
            });
        });

        serverSecureChannel.on("abort", () => {
            server_has_emitted_the_abort_message = true;
        });

        for (const m of messages) {
            transportPair.client.write(m);
        }
    }
    it("FUZZ4- should not crash with a corrupted openChannelRequest message", (done) => {
        const { helloMessage1, getEndpointsRequest1 } = fixtures;
        testCorruptedOpenSecureChannel([helloMessage1, getEndpointsRequest1], done);
    });

    it("FUZZ5- should not crash with a corrupted openChannelRequest message", (done) => {
        const { helloMessage1, altered_openChannelRequest1 } = fixtures; // HEL
        testCorruptedOpenSecureChannel([helloMessage1, altered_openChannelRequest1], done);
    });

    it("FUZZ6- should not crash with a corrupted openChannelRequest message", (done) => {
        const { helloMessage1, altered_openChannelRequest2 } = fixtures; // HEL
        testCorruptedOpenSecureChannel([helloMessage1, altered_openChannelRequest2], done);
    });

    it("FUZZ7- should answer a corrupted request with ServiceFault without crashing", async () => {
        const transportPair = new TransportPairDirect();
        const serverSecureChannel = new ServerSecureChannelLayer({
            parent: null as unknown as ServerSecureChannelParent,
            timeout: 1000
        });
        serverSecureChannel.setSecurity(MessageSecurityMode.None, SecurityPolicy.None);
        serverSecureChannel.channelId = 10; // match altered_getEndpointsRequest1
        const abortSpy = sinon.spy();
        const messageSpy = sinon.spy();
        serverSecureChannel.on("abort", abortSpy);

        try {
            const initPromise = new Promise<void>((resolve, reject) => {
                serverSecureChannel.init(transportPair.server, (err) => (err ? reject(err) : resolve()));
            });
            await pause(10);
            transportPair.client.write(Buffer.from(fixtures.helloMessage1));
            await initPromise;

            const openResponsePromise = waitForEvent<Buffer>(transportPair.client, "data", 1000);
            transportPair.client.write(Buffer.from(fixtures.openChannelRequest1));
            await openResponsePromise;
            await waitUntilCondition(() => serverSecureChannel.isOpened, 1000, "secure channel to open");
            serverSecureChannel.on("message", messageSpy);

            const faultPacketPromise = waitForEvent<Buffer>(transportPair.client, "data", 1000);
            transportPair.client.write(Buffer.from(fixtures.altered_getEndpointsRequest1));
            const fault = await decodeClientMessage(await faultPacketPromise);
            fault.should.be.instanceOf(ServiceFault);
            const serviceFault = fault as ServiceFault;
            serviceFault.responseHeader.serviceResult.should.eql(StatusCodes.BadEncodingLimitsExceeded);
            serviceFault.responseHeader.requestHandle.should.eql(1);
            messageSpy.callCount.should.eql(0);
            abortSpy.callCount.should.eql(0);
        } finally {
            await terminiateSecureChannelLayer(serverSecureChannel);
            await new Promise<void>((resolve) => transportPair.shutdown(() => resolve()));
        }
    });

    it("should answer a request body decode error with ServiceFault and keep the channel usable", async () => {
        const transportPair = new TransportPairDirect();
        const serverSecureChannel = new ServerSecureChannelLayer({
            parent: null as unknown as ServerSecureChannelParent,
            timeout: 1000
        });
        serverSecureChannel.setSecurity(MessageSecurityMode.None, SecurityPolicy.None);
        const abortSpy = sinon.spy();
        const messageSpy = sinon.spy();
        serverSecureChannel.on("abort", abortSpy);

        try {
            const initPromise = new Promise<void>((resolve, reject) => {
                serverSecureChannel.init(transportPair.server, (err) => (err ? reject(err) : resolve()));
            });
            await pause(10);
            transportPair.client.write(Buffer.from(fixtures.helloMessage1));
            await initPromise;

            const openResponsePromise = waitForEvent<Buffer>(transportPair.client, "data", 1000);
            transportPair.client.write(Buffer.from(fixtures.openChannelRequest1));
            await openResponsePromise;
            await waitUntilCondition(() => serverSecureChannel.isOpened, 1000, "secure channel to open");
            serverSecureChannel.on("message", messageSpy);

            const truncatedRequest = Buffer.from(fixtures.getEndpointsRequest1);
            const truncatedLength = truncatedRequest.length - 1;
            truncatedRequest.writeUInt32LE(truncatedLength, 4);
            truncatedRequest.writeUInt32LE(serverSecureChannel.channelId, 8);
            const malformedRequest = truncatedRequest.subarray(0, truncatedLength);
            const faultPacketPromise = waitForEvent<Buffer>(transportPair.client, "data", 1000);
            transportPair.client.write(malformedRequest);

            const fault = await decodeClientMessage(await faultPacketPromise);
            fault.should.be.instanceOf(ServiceFault);
            const serviceFault = fault as ServiceFault;
            serviceFault.responseHeader.serviceResult.should.eql(StatusCodes.BadDecodingError);
            serviceFault.responseHeader.requestHandle.should.eql(1);
            messageSpy.callCount.should.eql(0);
            abortSpy.callCount.should.eql(0);

            const validRequest = Buffer.from(fixtures.getEndpointsRequest1);
            validRequest.writeUInt32LE(serverSecureChannel.channelId, 8);
            validRequest.writeUInt32LE(3, 16);
            validRequest.writeUInt32LE(2, 20);
            const validResponsePacketPromise = waitForEvent<Buffer>(transportPair.client, "data", 1000);
            serverSecureChannel.on("message", (message) => {
                serverSecureChannel.send_response("MSG", new GetEndpointsResponse(), message);
            });
            transportPair.client.write(validRequest);

            const validResponse = await decodeClientMessage(await validResponsePacketPromise);
            validResponse.schema.name.should.eql("GetEndpointsResponse");
            messageSpy.callCount.should.eql(1);
        } finally {
            await terminiateSecureChannelLayer(serverSecureChannel);
            await new Promise<void>((resolve) => transportPair.shutdown(() => resolve()));
        }
    });

    it("should answer a decode failure for an object without a request header", async () => {
        const { transportPair, serverSecureChannel } = await openServerSecureChannel();
        const abortSpy = sinon.spy();
        const messageSpy = sinon.spy();
        serverSecureChannel.on("abort", abortSpy);
        serverSecureChannel.on("message", messageSpy);

        try {
            const responsePacket = Buffer.from(fixtures.getEndpointsRequest1);
            responsePacket.writeUInt32LE(serverSecureChannel.channelId, 8);
            responsePacket.writeUInt16LE(634, 26); // ReadResponse_Encoding_DefaultBinary
            const truncatedLength = responsePacket.length - 1;
            responsePacket.writeUInt32LE(truncatedLength, 4);
            const faultPacketPromise = waitForEvent<Buffer>(transportPair.client, "data", 1000);
            transportPair.client.write(responsePacket.subarray(0, truncatedLength));

            const fault = await decodeClientMessage(await faultPacketPromise);
            fault.should.be.instanceOf(ServiceFault);
            const serviceFault = fault as ServiceFault;
            serviceFault.responseHeader.serviceResult.isNotGood().should.eql(true);
            serviceFault.responseHeader.requestHandle.should.eql(0);
            messageSpy.callCount.should.eql(0);
            abortSpy.callCount.should.eql(0);
        } finally {
            await closeServerSecureChannel(transportPair, serverSecureChannel);
        }
    });

    it("should drain 2000 queued decode faults without stack growth", async function () {
        this.timeout(30000);
        await withSuppressedConsoleOutput(async () => {
            const { transportPair, serverSecureChannel } = await openServerSecureChannel(10, 5000);
            const abortSpy = sinon.spy();
            serverSecureChannel.on("abort", abortSpy);

            try {
                const heldMessages: Message[] = [];
                serverSecureChannel.on("message", (message) => heldMessages.push(message));

                const makePacket = (sequenceNumber: number): Buffer => {
                    const packet = Buffer.from(fixtures.getEndpointsRequest1);
                    packet.writeUInt32LE(serverSecureChannel.channelId, 8);
                    packet.writeUInt32LE(sequenceNumber, 16);
                    packet.writeUInt32LE(sequenceNumber, 20);
                    return packet;
                };
                const truncate = (packet: Buffer): Buffer => {
                    const truncatedLength = packet.length - 1;
                    packet.writeUInt32LE(truncatedLength, 4);
                    return packet.subarray(0, truncatedLength);
                };

                for (let sequenceNumber = 2; sequenceNumber <= 5; sequenceNumber++) {
                    transportPair.client.write(makePacket(sequenceNumber));
                }
                heldMessages.length.should.eql(4);

                const responsePackets: Buffer[] = [];
                transportPair.client.on("data", (packet: Buffer) => responsePackets.push(packet));

                const nonRequest = makePacket(6);
                nonRequest.writeUInt16LE(634, 26); // ReadResponse_Encoding_DefaultBinary
                transportPair.client.write(truncate(nonRequest));
                for (let sequenceNumber = 7; sequenceNumber <= 2005; sequenceNumber++) {
                    transportPair.client.write(truncate(makePacket(sequenceNumber)));
                }
                responsePackets.length.should.eql(0);

                for (const message of heldMessages) {
                    serverSecureChannel.send_response("MSG", new GetEndpointsResponse(), message);
                }

                responsePackets.length.should.eql(2004);
                const firstFault = await decodeClientMessage(responsePackets[1]);
                firstFault.should.be.instanceOf(ServiceFault);
                const serviceFault = firstFault as ServiceFault;
                serviceFault.responseHeader.serviceResult.isNotGood().should.eql(true);
                serviceFault.responseHeader.requestHandle.should.eql(0);
                heldMessages.length.should.eql(4);
                abortSpy.callCount.should.eql(0);
            } finally {
                await closeServerSecureChannel(transportPair, serverSecureChannel);
            }
        });
    });

    it("KK8 should not accept message with too large chunk", async () => {
        const transportPair = new TransportPairDirect();

        const serverSecureChannel = new ServerSecureChannelLayer({
            parent: null as unknown as ServerSecureChannelParent
        });
        serverSecureChannel.setSecurity(MessageSecurityMode.None, SecurityPolicy.None);
        serverSecureChannel.timeout = 100000;

        let _initialized = false;
        serverSecureChannel.init(transportPair.server, (err) => {
            _initialized = true;
            should.not.exist(err);
        });

        async function send(chunk: Buffer): Promise<Buffer> {
            return await new Promise((resolve) => {
                transportPair.client.once("data", (data: Buffer) => {
                    resolve(data);
                });
                transportPair.client.write(chunk);
            });
        }

        async function send1(msg: string, request: BaseUAObject) {
            const l = request.binaryStoreSize();

            // craft a HELLO Message
            const b = new BinaryStream(l + 8);
            b.writeInt8(msg[0].charCodeAt(0));
            b.writeInt8(msg[1].charCodeAt(0));
            b.writeInt8(msg[2].charCodeAt(0));
            b.writeInt8("F".charCodeAt(0));
            b.writeUInt32(0);
            request.encode(b);
            b.buffer.writeInt32LE(b.length, 4);

            console.log(`sending\n${hexDump(b.buffer)}`);

            const rep = await send(b.buffer);
            console.log(`receiving\n${hexDump(rep)}`);
            return rep;
        }
        async function sendHello() {
            const helloMessage = new HelloMessage({
                protocolVersion: 0, // UInt32;
                receiveBufferSize: 8 * 1024, // UInt32;
                sendBufferSize: 8 * 1024,
                maxMessageSize: 16 * 1024,
                maxChunkCount: 2,
                endpointUrl: `opc.tcp://${os.hostname()}:1234/SomeEndpoint`
            });
            await send1("HEL", helloMessage);
        }

        let _requestId = 1;

        async function send2(msg: "OPN" | "MSG", request: BaseUAObject, tweakingFunc?: (chunk: Buffer) => Buffer) {
            const securityHeader =
                msg === "OPN"
                    ? new AsymmetricAlgorithmSecurityHeader({
                          securityPolicyUri: SecurityPolicy.None
                      })
                    : new SymmetricAlgorithmSecurityHeader({});

            const messageChunker = new MessageChunker({
                securityMode: MessageSecurityMode.None
            });

            return await new Promise((resolve, reject) => {
                transportPair.client.once("data", (chunk) => {
                    _requestId += 1;
                    console.log(`receiving\n${hexDump(chunk)}`);
                    resolve(chunk);
                });
                transportPair.client.once("error", (err) => {
                    reject(err);
                });
                messageChunker.chunkSecureMessage(
                    msg,
                    {
                        channelId: serverSecureChannel.channelId,
                        securityHeader,
                        securityOptions: {
                            requestId: 1,
                            chunkSize: 8192,
                            signatureLength: 0,
                            cipherBlockSize: 0,
                            plainBlockSize: 0, // not used
                            sequenceHeaderSize: 0
                        }
                    },
                    request,
                    (chunk: Buffer | null) => {
                        if (chunk) {
                            if (tweakingFunc) {
                                chunk = tweakingFunc(chunk);
                            }
                            console.log(`sending\n${hexDump(chunk)}`);
                            transportPair.client.write(chunk);
                        } else {
                            console.log("done.");
                        }
                    }
                );
            });
        }

        async function sendOpenChannel() {
            const openChannelRequest = new OpenSecureChannelRequest({
                clientNonce: undefined,
                clientProtocolVersion: 0,
                requestHeader: {},
                requestType: SecurityTokenRequestType.Issue,
                requestedLifetime: 100000,
                securityMode: MessageSecurityMode.None
            });
            return await send2("OPN", openChannelRequest);
        }

        async function sendTooLargeChunkMessage() {
            return await send2("MSG", new ReadRequest({}), (chunk) => {
                chunk.writeUInt32LE(0xffff, 4);
                return chunk;
            });
        }

        await sendHello();
        await sendOpenChannel();
        await sendTooLargeChunkMessage();

        // console.log(serverSecureChannel.transport);

        await new Promise<void>((resolve) => {
            serverSecureChannel.close(() => {
                serverSecureChannel.dispose();
                resolve();
            });
        });
        transportPair.shutdown(() => {
            /** */
        });
    });
});

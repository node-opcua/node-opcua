import { describeWithLeakDetector as describe } from "node-opcua-leak-detector";
import { GetEndpointsRequest } from "node-opcua-service-endpoints";
import { AcknowledgeMessage, packTcpMessage } from "node-opcua-transport";
import { openSecureChannelResponse1 } from "node-opcua-transport/testFixtures.js";
import should from "should";

import { ClientSecureChannelLayer } from "../dist/source/index.js";
import { MockServerTransport } from "../dist/test_helpers/index.js";

// an intermediate MSG chunk ("C"): message header, channel id, symmetric security header
// (token id) and sequence header (sequence number, request id), with no body
function makeIntermediateChunk(channelId: number, tokenId: number, sequenceNumber: number, requestId: number): Buffer {
    const chunk = Buffer.alloc(24);
    chunk.write("MSGC", 0, "ascii");
    chunk.writeUInt32LE(chunk.length, 4);
    chunk.writeUInt32LE(channelId, 8);
    chunk.writeUInt32LE(tokenId, 12);
    chunk.writeUInt32LE(sequenceNumber, 16);
    chunk.writeUInt32LE(requestId, 20);
    return chunk;
}

describe("ClientSecureChannelLayer receives within the sizes of its own Hello", function (this: Mocha.Suite) {
    this.timeout(Math.max(20 * 1000, this.timeout()));

    it("should refuse a response with more chunks than its own maxChunkCount when the Acknowledge allows more", (done) => {
        const ownMaxChunkCount = 2;

        // the server announces a much larger chunk count than the client asked for
        const largeAcknowledgeMessage = new AcknowledgeMessage({
            protocolVersion: 0,
            receiveBufferSize: 8192,
            sendBufferSize: 8192,
            maxMessageSize: 0,
            maxChunkCount: 600000
        });

        let clientSecureChannel: ClientSecureChannelLayer;

        const mock = new MockServerTransport([
            packTcpMessage("ACK", largeAcknowledgeMessage),
            () => openSecureChannelResponse1,
            // the request: answer with one chunk more than the client asked for.
            // The chunks carry the request id of the request (offset 20 of an unencrypted MSG chunk).
            function (this: MockServerTransport) {
                const channelId = clientSecureChannel.channelId;
                const tokenId = clientSecureChannel.activeSecurityToken?.tokenId ?? 0;
                // the OpenSecureChannel response carried sequence number 1
                const replies: Buffer[] = [];
                for (let i = 0; i < ownMaxChunkCount + 1; i++) {
                    replies.push(makeIntermediateChunk(channelId, tokenId, 2 + i, lastRequestId));
                }
                return replies;
            }
        ]);
        let lastRequestId = 0;
        mock.mockTransport.server.prependListener("data", (data: Buffer) => {
            if (data.subarray(0, 3).toString("ascii") === "MSG") {
                lastRequestId = data.readUInt32LE(20);
            }
        });

        clientSecureChannel = new ClientSecureChannelLayer({
            transportSettings: { maxChunkCount: ownMaxChunkCount }
        });

        clientSecureChannel.create("fake://localhost:2033/SomeAddress", (err) => {
            if (err) {
                return done(err);
            }
            // without a refusal, the client keeps waiting for the rest of the message
            let accepted = false;
            const timer = setTimeout(() => {
                accepted = true;
                clientSecureChannel.close(() => {
                    done(new Error("the client accepted more chunks than the maxChunkCount of its Hello"));
                });
            }, 2000);

            clientSecureChannel.performMessageTransaction(new GetEndpointsRequest({}), (err) => {
                clearTimeout(timer);
                if (accepted) {
                    return; // the request is cancelled by the close above, which reports the failure
                }
                try {
                    should.exist(err);
                    should(err?.message).match(/max chunk count exceeded: 2/);
                    done();
                } catch (e) {
                    done(e as Error);
                }
            });
        });
    });
});

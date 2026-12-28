import "should";
import { make_debugLog } from "node-opcua-debug";
import { redirectToFile } from "node-opcua-debug/nodeJS.js";
import { StatusCodes } from "node-opcua-status-code";
import * as packets from "node-opcua-transport/testFixtures.js";
import should from "should";
import sinon from "sinon";
import { MessageBuilder, MessageSecurityMode, SecurityPolicy } from "../dist/source/index.js";
import type { IDerivedKeyProvider } from "../dist/source/token_stack.js";

const _debugLog = make_debugLog("09-test_message_builder");

describe("MessageBuilder", () => {
    const derivedKeyProvider: IDerivedKeyProvider = {
        getDerivedKey(_tokenId: number) {
            return null;
        }
    };

    it("should raise a error event if a HEL or ACK packet is fed instead of a MSG packet ", (done) => {
        const messageBuilder = new MessageBuilder(derivedKeyProvider, {
            name: "MessageBuilder"
        });

        let full_message_body_event_received = false;
        let on_message__received = false;

        messageBuilder
            .on("message", (_message) => {
                on_message__received = true;
            })
            .on("full_message_body", (_full_message_body) => {
                full_message_body_event_received = true;
            })
            .on("error", (err, statusCode) => {
                should(err).be.instanceOf(Error);
                should(statusCode.name).eql("BadTcpMessageTypeInvalid");
                should(on_message__received).eql(false);
                // refused on its header: no message body is assembled
                should(full_message_body_event_received).eql(false);
                done();
            });

        messageBuilder.feed(packets.helloMessage1); // HEL message
    });

    /**
     *  utility test function that verifies that the messageBuilder sends
     *  a error event, without crashing when a bad packet is processed.
     * @param test_case_name
     * @param bad_packet
     * @param done
     */
    function test_behavior_with_bad_packet(test_case_name: string, bad_packet: Buffer, expectError: boolean, done: () => void) {
        redirectToFile(
            `MessageBuilder_${test_case_name}.log`,
            () => {
                const messageBuilder = new MessageBuilder(derivedKeyProvider, {
                    name: "MessageBuilder"
                });

                let full_message_body_event_received = false;
                let on_message__received = false;

                messageBuilder
                    .on("message", (_message) => {
                        on_message__received = true;
                    })
                    .on("full_message_body", (_full_message_body) => {
                        full_message_body_event_received = true;
                    })
                    .on("invalid_message", (_err) => {
                        expectError.should.eql(false);
                        on_message__received.should.equal(false);
                        full_message_body_event_received.should.equal(true);
                        done();
                    })
                    .on("error", (err) => {
                        err.should.be.instanceOf(Error);
                        expectError.should.eql(true);
                        done();
                    });

                messageBuilder.feed(bad_packet); // OpenSecureChannel message
            },
            () => {
                /** */
            }
        );
    }

    it("should raise an error if the embedded object id is not known", (done) => {
        const bad_packet = Buffer.from(packets.openChannelRequest1);

        // alter the packet id to scrap the message ID
        // this will cause the message builder not to find the embedded object constructor.
        bad_packet.writeUInt8(255, 80);
        bad_packet.writeUInt8(255, 81);
        bad_packet.writeUInt8(255, 82);

        test_behavior_with_bad_packet("bad_object_id_error", bad_packet, true, done);
    });

    it("should raise an invalid_message if the embedded object failed to be decoded", (done) => {
        const bad_packet = Buffer.from(packets.openChannelRequest1);

        // alter the packet id  to scrap the inner data
        // this will cause the decode function to fail and raise an exception
        bad_packet.writeUInt8(10, 0x65);
        bad_packet.writeUInt8(11, 0x66);
        bad_packet.writeUInt8(255, 0x67);

        test_behavior_with_bad_packet("corrupted_message_error", bad_packet, false, done);
    });

    it("should classify a decode limit error as BadEncodingLimitsExceeded", () => {
        const messageBuilder = new MessageBuilder(derivedKeyProvider, { name: "MessageBuilder" });
        messageBuilder.setSecurity(MessageSecurityMode.None, SecurityPolicy.None);
        const invalidMessageSpy = sinon.spy();
        const messageSpy = sinon.spy();
        const errorSpy = sinon.spy();
        messageBuilder.on("invalid_message", invalidMessageSpy);
        messageBuilder.on("message", messageSpy);
        messageBuilder.on("error", errorSpy);

        try {
            messageBuilder.feed(Buffer.from(packets.altered_getEndpointsRequest1));
            invalidMessageSpy.callCount.should.eql(1);
            invalidMessageSpy.getCall(0).args[1].should.eql(StatusCodes.BadEncodingLimitsExceeded);
            messageSpy.callCount.should.eql(0);
            errorSpy.callCount.should.eql(0);
        } finally {
            messageBuilder.dispose();
        }
    });

    it("should classify an array truncated by the message boundary as BadDecodingError", () => {
        const messageBuilder = new MessageBuilder(derivedKeyProvider, { name: "MessageBuilder" });
        messageBuilder.setSecurity(MessageSecurityMode.None, SecurityPolicy.None);
        const invalidMessageSpy = sinon.spy();
        const errorSpy = sinon.spy();
        messageBuilder.on("invalid_message", invalidMessageSpy);
        messageBuilder.on("error", errorSpy);

        try {
            const packet = Buffer.from(packets.getEndpointsRequest1);
            const arrayLengthOffset = packet.length - 8;
            packet.writeUInt32LE(1, arrayLengthOffset);
            const truncatedLength = arrayLengthOffset + 4;
            packet.writeUInt32LE(truncatedLength, 4);
            messageBuilder.feed(packet.subarray(0, truncatedLength));
            invalidMessageSpy.callCount.should.eql(1);
            invalidMessageSpy.getCall(0).args[1].should.eql(StatusCodes.BadDecodingError);
            errorSpy.callCount.should.eql(0);
        } finally {
            messageBuilder.dispose();
        }
    });

    it("should emit a 'invalid_sequence_number' event if a message does not have a 1-increased sequence number", async () => {
        const messageBuilder = new MessageBuilder(derivedKeyProvider, {
            name: "MessageBuilder"
        });

        const spyMessage = sinon.spy();
        const spyError = sinon.spy();
        const spyInvalidSequenceNumber = sinon.spy();
        messageBuilder.on("message", spyMessage);
        messageBuilder.on("error", spyError);
        messageBuilder.on("invalid_sequence_number", spyInvalidSequenceNumber);

        // send first messages with sequence number 1
        messageBuilder.feed(packets.openChannelRequest1);

        spyMessage.callCount.should.eql(1); // only first message is accepted, as sequence number is 1
        spyError.callCount.should.eql(0);
        spyInvalidSequenceNumber.callCount.should.eql(0);

        // send a second messages with sequence number 1 ( instead of 2)
        messageBuilder.feed(packets.openChannelRequest1);
        spyMessage.callCount.should.eql(1); // only first message is accepted, as sequence number is 1
        spyError.callCount.should.eql(1);
        spyInvalidSequenceNumber.callCount.should.eql(1);
        spyInvalidSequenceNumber.getCall(0).args[0].should.eql(2, "expected sequence number");
        spyInvalidSequenceNumber.getCall(0).args[1].should.eql(1, "found sequence number");
    });

    it("some random packet - encrypted ", (done) => {
        const messageBuilder = new MessageBuilder(derivedKeyProvider, {
            name: "MessageBuilder"
        });
        messageBuilder.setSecurity(MessageSecurityMode.Sign, SecurityPolicy.Basic256);

        let _err: Error | undefined;
        messageBuilder
            .on("message", (_message) => {
                /** */
            })
            .on("error", (err: Error) => {
                _err = err;
                done();
            })
            .on("invalid_sequence_number", (expected, found) => {
                done(new Error(`should not get there${JSON.stringify({ expected, found })}`));
            });

        messageBuilder.feed(packets.random_packet);

        should.exists(_err);
        should(_err?.message).match(/Invalid message header detected/);
    });
});

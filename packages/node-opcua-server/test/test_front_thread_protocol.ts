import { BinaryStream } from "node-opcua-binary-stream";
import { AttributeIds } from "node-opcua-data-model";
import { DataValue } from "node-opcua-data-value";
import { encodedBodyOf, retainEncodedBodies, retainEncodedBody } from "node-opcua-secure-channel";
import { StatusCodes } from "node-opcua-status-code";
import { DataChangeNotification, PublishRequest, PublishResponse, ReadRequest, WriteValue } from "node-opcua-types";
import { DataType, Variant, VariantArrayType } from "node-opcua-variant";
import should from "should";
import { EncodedResponse } from "../source/front_threads/encoded_response.js";
import {
    decodeDataValues,
    decodeMessageBody,
    decodeMonitoredValues,
    decodeStructures,
    decodeStructuresWith,
    encodeDataValues,
    encodedDataValuesOf,
    encodeMessageBody,
    encodeMonitoredValues,
    encodeStructures,
    transferablesOf
} from "../source/front_threads/protocol.js";

describe("the messages between the engine and the front threads", () => {
    it("carries the WriteValues of a Write in one buffer, decoded back in order", () => {
        const writeValues = Array.from(
            { length: 1000 },
            (_, k) =>
                new WriteValue({
                    nodeId: `ns=1;i=${1000 + k}`,
                    attributeId: AttributeIds.Value,
                    value: new DataValue({ value: new Variant({ dataType: DataType.Int32, value: k }) })
                })
        );
        const bytes = encodeStructures(writeValues);
        should(bytes).be.instanceOf(Uint8Array);
        const decoded = decodeStructures(bytes, WriteValue.prototype);
        should(decoded.length).eql(1000);
        for (let k = 0; k < 1000; k++) {
            should(decoded[k]).be.instanceOf(WriteValue);
            should(decoded[k].nodeId.toString()).eql(`ns=1;i=${1000 + k}`);
            should(decoded[k].attributeId).eql(AttributeIds.Value);
            should(decoded[k].value.value.value).eql(k);
        }
    });

    it("hands a large value over in the buffer it was encoded into, and copies a small one off the pool", () => {
        const large = encodeDataValues([
            new DataValue({
                value: new Variant({
                    dataType: DataType.Int32,
                    arrayType: VariantArrayType.Array,
                    value: new Int32Array(1024 * 1024)
                })
            })
        ]);
        // bytes of their own, of exactly their length: nothing else of a pool travels with them
        should(large.byteOffset).eql(0);
        should(large.buffer.byteLength).eql(large.byteLength);
        should(decodeDataValues(large)[0].value.value.length).eql(1024 * 1024);

        const small = encodeDataValues([new DataValue({ value: new Variant({ dataType: DataType.Double, value: 1 }) })]);
        should(small.byteOffset).eql(0);
        should(small.buffer.byteLength).eql(small.byteLength);
    });

    it("transfers the large payloads of a message only", () => {
        const large = new Uint8Array(1024 * 1024);
        const small = new Uint8Array(100);
        const transfer = transferablesOf([large, small, null, 42, "text"]);
        should(transfer.length).eql(1);
        should(transfer[0]).equal(large.buffer);
    });
});

describe("the count in front of the items of a message between threads", () => {
    /** the bytes of `encode`, with their leading count replaced by one larger than the bytes that follow it */
    function withCount(bytes: Uint8Array, count: number): Uint8Array {
        const copy = new Uint8Array(bytes);
        new DataView(copy.buffer).setUint32(0, count, true);
        return copy;
    }
    const writeValue = new WriteValue({ nodeId: "ns=1;i=1", attributeId: AttributeIds.Value });
    const dataValue = new DataValue({ value: new Variant({ dataType: DataType.Int32, value: 1 }) });
    const decoders: [string, () => void][] = [
        ["decodeStructures", () => decodeStructures(withCount(encodeStructures([writeValue]), 1000), WriteValue.prototype)],
        [
            "decodeStructuresWith",
            () => decodeStructuresWith(withCount(encodeStructures([writeValue]), 1000), () => new WriteValue())
        ],
        ["decodeDataValues", () => decodeDataValues(withCount(encodeDataValues([dataValue]), 1000))],
        ["decodeMonitoredValues", () => decodeMonitoredValues(withCount(encodeMonitoredValues([dataValue]), 1000))]
    ];
    for (const [name, decode] of decoders) {
        it(`${name} refuses a count that the bytes after it cannot hold, before it decodes an item`, () => {
            should(decode).throw(/exceeds the \d+ bytes remaining in the stream/);
        });
    }
    it("encodedDataValuesOf refuses a count that the bytes after it cannot hold, before it reads an item", () => {
        should(() => encodedDataValuesOf(withCount(encodeDataValues([dataValue]), 1000))).throw(
            /encodedDataValuesOf: 1000 values cannot fit in \d+ bytes/
        );
    });
    it("decodeMonitoredValues refuses a value length that the bytes after it cannot hold", () => {
        const bytes = new Uint8Array(encodeMonitoredValues([dataValue]));
        // the count (4 bytes), then the DataValue without its value (its encoding mask only), then the length
        new DataView(bytes.buffer).setUint32(5, 1000, true);
        should(() => decodeMonitoredValues(bytes)).throw(/a value of 1000 bytes exceeds the \d+ bytes remaining/);
    });
    it("still decodes the items when the count is right", () => {
        should(decodeStructures(encodeStructures([writeValue, writeValue]), WriteValue.prototype).length).eql(2);
        should(decodeDataValues(encodeDataValues([dataValue])).length).eql(1);
        should(decodeMonitoredValues(encodeMonitoredValues([dataValue])).length).eql(1);
        should(encodedDataValuesOf(encodeDataValues([dataValue, dataValue])).length).eql(2);
    });
});

describe("a forwarded request or response, as its bytes", () => {
    const publishResponse = () =>
        new PublishResponse({
            responseHeader: { requestHandle: 77, serviceResult: StatusCodes.Good },
            subscriptionId: 5,
            notificationMessage: {
                sequenceNumber: 9,
                notificationData: [
                    new DataChangeNotification({
                        monitoredItems: [
                            { clientHandle: 1, value: new DataValue({ value: { dataType: DataType.Double, value: 2.5 } }) }
                        ]
                    })
                ]
            }
        });

    it("decodes the message body of a response back into its class", () => {
        const decoded = decodeMessageBody<PublishResponse>(encodeMessageBody(publishResponse()));
        should(decoded).be.instanceOf(PublishResponse);
        should(decoded.subscriptionId).eql(5);
        should(decoded.notificationMessage.sequenceNumber).eql(9);
    });

    it("writes the fields of an EncodedResponse as they were encoded, its header decoded for those who look", () => {
        const response = publishResponse();
        const encoded = new EncodedResponse(encodeMessageBody(response), "PublishResponse");
        should(encoded.responseHeader.requestHandle).eql(77);
        should(encoded.schema.encodingDefaultBinary.toString()).eql(response.schema.encodingDefaultBinary?.toString());
        const expected = new BinaryStream(4096);
        response.encode(expected);
        const written = new BinaryStream(4096);
        encoded.encode(written);
        should(written.length).eql(expected.length);
        should(Buffer.compare(written.buffer.subarray(0, written.length), expected.buffer.subarray(0, expected.length))).eql(0);
    });

    it("keeps the body of the request types asked for, as the channel received it", () => {
        retainEncodedBodies(["PublishRequest"]);
        const body = Buffer.from([1, 2, 3]);
        const publish = new PublishRequest({});
        retainEncodedBody(publish, "PublishRequest", body);
        should(Array.from(encodedBodyOf(publish) ?? [])).eql([1, 2, 3]);
        const read = new ReadRequest({});
        retainEncodedBody(read, "ReadRequest", body);
        should(encodedBodyOf(read)).eql(undefined);
    });
});

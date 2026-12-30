import { BinaryStream } from "node-opcua-binary-stream";
import { AttributeIds } from "node-opcua-data-model";
import should from "should";
import { ReadRequest } from "../dist/index.js";

/** the encoding of `withItems`, with the count of its last array replaced by `count` */
function withLastArrayCount(withItems: ReadRequest, withoutItems: ReadRequest, count: number): BinaryStream {
    const stream = new BinaryStream(withItems.binaryStoreSize());
    withItems.encode(stream);
    stream.buffer.writeUInt32LE(count, withoutItems.binaryStoreSize() - 4);
    stream.length = 0;
    return stream;
}

describe("decodeDebug of a structure with an array field", () => {
    const tracer = { trace: () => undefined, dump: () => undefined, encoding_byte: () => undefined };
    const request = (count: number) =>
        new ReadRequest({
            nodesToRead: Array.from({ length: count }, (_, k) => ({ nodeId: `ns=1;i=${k + 1}`, attributeId: AttributeIds.Value }))
        });

    it("reads all the elements of the array", () => {
        const stream = new BinaryStream(request(2).binaryStoreSize());
        request(2).encode(stream);
        stream.length = 0;
        new ReadRequest().decodeDebug(stream, { tracer, name: "ReadRequest" });
        should(stream.length).eql(stream.buffer.length);
    });

    it("refuses an array count that the bytes after it cannot hold, before it decodes an element", () => {
        const stream = withLastArrayCount(request(1), request(0), 1000);
        should(() => new ReadRequest().decodeDebug(stream, { tracer, name: "ReadRequest" })).throw(
            /exceeds the \d+ bytes remaining in the stream/
        );
    });
});

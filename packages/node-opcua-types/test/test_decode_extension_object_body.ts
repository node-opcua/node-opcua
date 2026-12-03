import { encodeNodeId } from "node-opcua-basic-types";
import { BinaryStream } from "node-opcua-binary-stream";
import { decodeExtensionObject, OpaqueStructure } from "node-opcua-extension-object";
import { makeNodeId, type NodeId } from "node-opcua-nodeid";
import should from "should";
import { Argument, EUInformation } from "../dist/index.js";

const marker = 0xcafebabe;

/** NodeId, encoding byte 0x01 (ByteString body), UInt32 length, body, then a UInt32 marker */
function makeExtensionObjectBytes(encodingNodeId: NodeId, body: Buffer | null, declaredLength?: number) {
    const buffer = Buffer.alloc(1024);
    const stream = new BinaryStream(buffer);
    encodeNodeId(encodingNodeId, stream);
    stream.writeUInt8(0x01);
    stream.writeUInt32(declaredLength ?? (body ? body.length : 0xffffffff));
    if (body) {
        for (const byte of body) {
            stream.writeUInt8(byte);
        }
    }
    const bodyEnd = stream.length;
    stream.writeUInt32(marker);
    return { buffer: buffer.subarray(0, stream.length), bodyEnd };
}

function encodeBody(obj: { encode(stream: BinaryStream): void; binaryStoreSize(): number }): Buffer {
    const stream = new BinaryStream(obj.binaryStoreSize());
    obj.encode(stream);
    return stream.buffer;
}

describe("decodeExtensionObject - bodies that do not match the decoded type", () => {
    it("should throw on a null byte string body for a type of another namespace", () => {
        const { buffer } = makeExtensionObjectBytes(makeNodeId(1000, 2), null);
        const stream = new BinaryStream(buffer);
        should(() => decodeExtensionObject(stream)).throw(/expecting a non-empty byte stream for an opaque structure/);
    });

    it("should return an OpaqueStructure for a namespace 0 encoding unknown to the factory", () => {
        const body = Buffer.from([1, 2, 3, 4, 5]);
        const unknownEncodingId = makeNodeId(999999, 0);
        const { buffer, bodyEnd } = makeExtensionObjectBytes(unknownEncodingId, body);
        const stream = new BinaryStream(buffer);
        const obj = decodeExtensionObject(stream);
        should(obj).be.instanceOf(OpaqueStructure);
        const opaque = obj as OpaqueStructure;
        should(opaque.nodeId.toString()).eql(unknownEncodingId.toString());
        should(Buffer.compare(opaque.buffer, body)).eql(0);
        should(stream.length).eql(bodyEnd);
        should(stream.readUInt32()).eql(marker);
    });

    it("should skip to the end of the declared body when the body of a known type cannot be decoded", () => {
        // Argument: an empty String name, then a NodeId whose encoding byte 0x3F is not a valid one
        const body = Buffer.from([0x00, 0x00, 0x00, 0x00, 0x3f, 0x00, 0x00, 0x00]);
        const { buffer, bodyEnd } = makeExtensionObjectBytes(Argument.encodingDefaultBinary as NodeId, body);
        const stream = new BinaryStream(buffer);
        const obj = decodeExtensionObject(stream);
        // the object is returned as constructed, its decoding error is not reported
        should(obj).be.instanceOf(Argument);
        should(stream.length).eql(bodyEnd);
        should(stream.readUInt32()).eql(marker);
    });

    it("should skip trailing bytes inside the declared length of a known type", () => {
        // as when the peer encodes a newer version of the structure with extra fields
        const euInformation = new EUInformation({
            namespaceUri: "http://www.opcfoundation.org/UA/units/un/cefact",
            unitId: 4408652,
            displayName: { text: "°C" },
            description: { text: "degree Celsius" }
        });
        const extra = Buffer.from([0xaa, 0xbb, 0xcc, 0xdd, 0xee]);
        const body = Buffer.concat([encodeBody(euInformation), extra]);
        const { buffer, bodyEnd } = makeExtensionObjectBytes(EUInformation.encodingDefaultBinary as NodeId, body);
        const stream = new BinaryStream(buffer);
        const obj = decodeExtensionObject(stream);
        should(obj).be.instanceOf(EUInformation);
        const decoded = obj as EUInformation;
        should(decoded.namespaceUri).eql(euInformation.namespaceUri);
        should(decoded.unitId).eql(4408652);
        should(decoded.displayName.text).eql("°C");
        should(decoded.description.text).eql("degree Celsius");
        should(stream.length).eql(bodyEnd);
        should(stream.readUInt32()).eql(marker);
    });
});

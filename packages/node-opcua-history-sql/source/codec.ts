/**
 * @module node-opcua-history-sql
 *
 * Binary codec for DataValue <-> BLOB, so a SQL row holds the value exactly as the OPC UA
 * binary encoding defines it (variant, status code, both timestamps, picoseconds).
 */
import { BinaryStream, BinaryStreamSizeCalculator } from "node-opcua-binary-stream";
import { type DataValue, decodeDataValue, encodeDataValue } from "node-opcua-data-value";

/** encode a DataValue to its OPC UA binary form, as a Buffer ready for a BLOB/BYTEA column */
export function encodeDataValueToBytes(dataValue: DataValue): Buffer {
    const size = new BinaryStreamSizeCalculator();
    encodeDataValue(dataValue, size);
    const stream = new BinaryStream(Buffer.alloc(size.length));
    encodeDataValue(dataValue, stream);
    return Buffer.from(stream.buffer.subarray(0, stream.length));
}

/** decode a DataValue from the bytes of a BLOB/BYTEA column */
export function decodeDataValueFromBytes(bytes: Uint8Array): DataValue {
    const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    return decodeDataValue(new BinaryStream(buffer));
}

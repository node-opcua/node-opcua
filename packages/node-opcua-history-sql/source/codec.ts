/**
 * @module node-opcua-history-sql
 *
 * Binary codec for DataValue <-> BLOB, so a SQL row holds the value exactly as the OPC UA
 * binary encoding defines it (variant, status code, both timestamps, picoseconds).
 */
import { BinaryStream } from "node-opcua-binary-stream";
import { type DataValue, decodeDataValue, encodeDataValue } from "node-opcua-data-value";

/** hard ceiling for one encoded DataValue (16 MiB, like the wire path's own caps) */
const MAX_ENCODED_DATA_VALUE = 16 * 1024 * 1024;

/** encode a DataValue to its OPC UA binary form, as a Buffer ready for a BLOB/BYTEA column */
export function encodeDataValueToBytes(dataValue: DataValue): Buffer {
    // one pass into a growable stream: a size calculator would encode the value twice
    const stream = BinaryStream.createGrowable(1024, MAX_ENCODED_DATA_VALUE);
    encodeDataValue(dataValue, stream);
    return Buffer.from(stream.buffer.subarray(0, stream.length));
}

/** decode a DataValue from the bytes of a BLOB/BYTEA column */
export function decodeDataValueFromBytes(bytes: Uint8Array): DataValue {
    const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    return decodeDataValue(new BinaryStream(buffer));
}

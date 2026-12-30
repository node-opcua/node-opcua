// Fixtures for .semgrep/node-opcua.yml. Run: semgrep --test .semgrep/
// Not part of any package: no tsconfig includes this folder.
/* eslint-disable */
declare const Buffer: any;
declare class BinaryStream {
    constructor(n?: number);
    readUInt32(): number;
    readInteger(): number;
    checkArrayLength(n: number): void;
}
declare function decodeUInt32(stream: BinaryStream): number;
declare const MAX_COUNT: number;

function noCheck(stream: BinaryStream) {
    const count = stream.readUInt32();
    // ruleid: alloc-sized-by-decoded-count
    return new Array(count);
}

function noCheckBuffer(stream: BinaryStream) {
    const length = decodeUInt32(stream);
    // ruleid: alloc-sized-by-decoded-count
    return Buffer.alloc(length);
}

function noCheckTypedArray(stream: BinaryStream) {
    const n = stream.readInteger();
    // ruleid: alloc-sized-by-decoded-count
    return new Float64Array(n);
}

function derivedSize(stream: BinaryStream) {
    const n = stream.readUInt32();
    // ruleid: alloc-sized-by-decoded-count
    return Buffer.allocUnsafe(n * 4);
}

function onlyALowerBound(stream: BinaryStream) {
    const count = stream.readInteger();
    if (count <= 0) return [];
    if (count > 0) return [];
    // ruleid: alloc-sized-by-decoded-count
    return new Array(count);
}

function conditionalBound(stream: BinaryStream, max: number) {
    const count = stream.readInteger();
    if (max > 0 && count > max) return [];
    // ruleid: alloc-sized-by-decoded-count
    return new Array(count);
}

function checkedByStream(stream: BinaryStream) {
    const count = stream.readUInt32();
    stream.checkArrayLength(count);
    // ok: alloc-sized-by-decoded-count
    return new Array(count);
}

function checkedAgainstMax(stream: BinaryStream) {
    const length = stream.readUInt32();
    if (length > MAX_COUNT) {
        throw new Error("too large");
    }
    // ok: alloc-sized-by-decoded-count
    return Buffer.alloc(length);
}

function checkedReturn(stream: BinaryStream) {
    const length = stream.readUInt32();
    if (length > MAX_COUNT) return null;
    // ok: alloc-sized-by-decoded-count
    return new Uint8Array(length);
}

function clamped(stream: BinaryStream) {
    const length = Math.min(stream.readUInt32(), MAX_COUNT);
    // ok: alloc-sized-by-decoded-count
    return Buffer.alloc(length);
}

function notFromTheStream(items: unknown[], size: number) {
    // ok: alloc-sized-by-decoded-count
    const a = new Array(items.length);
    // ok: alloc-sized-by-decoded-count
    const b = Buffer.alloc(size);
    return [a, b];
}

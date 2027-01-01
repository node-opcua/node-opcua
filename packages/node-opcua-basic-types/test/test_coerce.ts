import { BinaryStream } from "node-opcua-binary-stream";
import should from "should";

import * as ec from "../dist/index.js";
import {
    coerceBoolean,
    coerceByteString,
    coerceInt32,
    coerceInt64,
    coerceUInt32,
    coerceUInt64,
    encodeInt64,
    Int64ToBigInt
} from "../dist/index.js";

// These suites drive the codecs by name ("coerce" + type). A module namespace has no
// index signature, so the lookup needs a view that does; the shape below is what the
// tests actually use.
type CodecValue = number | number[];
type CodecByName = Record<string, (value?: CodecValue | string | null) => CodecValue>;
const ecByName = ec as unknown as CodecByName;

describe("ByteString", () => {
    it("coerceByteString with an array of integer", () => {
        coerceByteString([1, 2, 3]).toString("hex").should.eql("010203");
    });
    it("coerceByteString with base64 string", () => {
        coerceByteString(Buffer.from([1, 2, 3]).toString("base64"))
            .toString("hex")
            .should.eql("010203");
    });
    it("coerceByteString with a Buffer", () => {
        coerceByteString(Buffer.from([1, 2, 3]))
            .toString("hex")
            .should.eql("010203");
    });
});
describe("coerceUInt32", () => {
    it("coerceUInt32 number", () => {
        coerceUInt32(1).should.eql(1);
    });
    it("coerceUInt32 number", () => {
        coerceUInt32("123").should.eql(123);
    });
    it("coerceUInt32 number", () => {
        coerceUInt32({ value: 56 }).should.eql(56);
    });
});
describe("coerceInt32", () => {
    it("coerceInt32 number", () => {
        coerceInt32(1).should.eql(1);
    });
    it("coerceInt32 number", () => {
        coerceInt32("123").should.eql(123);
    });
    it("coerceInt32 number", () => {
        coerceInt32([0, 56]).should.eql(56);
    });
});

describe("coerceInt64", () => {
    it("should coerce a positive Int32 to Int64", () => {
        coerceInt64(10).should.eql([0x0, 0xa]);
    });
    it("should coerce a negative Int32 to Int64", () => {
        coerceInt64(-1).should.eql([0xffffffff, 0xffffffff]);
    });
    it("should coerce a negative Int32 to Int64", () => {
        coerceInt64(-2).should.eql([0xffffffff, 0xfffffffe]);
    });
    it("should coerce a negative Int32 to Int64", () => {
        coerceInt64(-9).should.eql([0xffffffff, 0xfffffff7]);
    });
});
describe("coerceInt64 and coerceUInt64 with bigint and large negative numbers (issue #1283)", () => {
    const cases: [bigint, number[]][] = [
        [0n, [0, 0]],
        [5n, [0, 5]],
        [0xffffffffn, [0, 0xffffffff]],
        [0x100000000n, [1, 0]],
        [0x1020000003n, [0x10, 0x20000003]],
        [0x7fffffffffffffffn, [0x7fffffff, 0xffffffff]],
        [-1n, [0xffffffff, 0xffffffff]],
        [-0xffffffffn, [0xffffffff, 1]],
        [-0x100000000n, [0xffffffff, 0]],
        [-0x100000001n, [0xfffffffe, 0xffffffff]],
        [-5000000000n, [0xfffffffe, 0xd5fa0e00]],
        [-0x8000000000000000n, [0x80000000, 0]]
    ];
    for (const [value, expected] of cases) {
        it(`should coerce ${value}n`, () => {
            coerceInt64(value).should.eql(expected);
            coerceInt64(value.toString()).should.eql(expected);
            Int64ToBigInt(coerceInt64(value)).should.eql(value);
        });
        if (BigInt(Number(value)) === value) {
            it(`should coerce the number ${value}`, () => {
                coerceInt64(Number(value)).should.eql(expected);
            });
        }
    }
    it("should coerce the largest UInt64", () => {
        coerceUInt64(0xffffffffffffffffn).should.eql([0xffffffff, 0xffffffff]);
    });
    it("should refuse a bigint that does not fit in 64 bits", () => {
        should.throws(() => coerceUInt64(0x10000000000000000n));
    });
    it("should keep the precision of a negative safe integer", () => {
        Int64ToBigInt(coerceInt64(Number.MIN_SAFE_INTEGER)).should.eql(BigInt(Number.MIN_SAFE_INTEGER));
    });
    it("should encode a bigint and a large negative number", () => {
        const stream = new BinaryStream(16);
        encodeInt64(-5000000000n, stream);
        encodeInt64(-5000000000, stream);
        stream.buffer.readBigInt64LE(0).should.eql(-5000000000n);
        stream.buffer.readBigInt64LE(8).should.eql(-5000000000n);
    });
});
describe("coerceUInt64", () => {
    it("should coerce an Int32 into UInt64", () => {
        coerceUInt64(0xff1000).should.eql([0x0, 0xff1000]);
    });
    it("should coerce an long number into UInt64", () => {
        coerceUInt64(0x1020000000).should.eql([0x10, 0x20000000]);
    });

    it("should coerce an long number into UInt64", () => {
        coerceUInt64(0x100020000000).should.eql([0x1000, 0x20000000]);
    });
    it("should coerce an long number into UInt64", () => {
        coerceUInt64(0x100020000000).should.eql([0x1000, 0x20000000]);
    });
    const int64Cases: [string | number, number[]][] = [
        [1, [0x0, 0x1]],
        [-1, [0xffffffff, 0xffffffff]],
        [-2, [0xffffffff, 0xfffffffe]],
        ["1", [0x0, 0x1]],
        ["-1", [0xffffffff, 0xffffffff]],
        ["-2", [0xffffffff, 0xfffffffe]],
        [-32768, [0xffffffff, 0xffff8000]],
        ["0x1000000000", [0x10, 0x0]],
        ["-100000000000000", [4294944012, 4018520064]]
    ];
    int64Cases.forEach(([input, output]) => {
        it(`should coerce ${typeof input}:${input} number  into ${output.map((a) => a.toString(16)).join(",")}`, () => {
            coerceInt64(input).should.eql(output);
        });
    });
});
describe("check coerce various types", () => {
    //
    //        "String",
    //        "Boolean",
    //        "Double",
    //        "Float",
    //        "Guid",
    //        "DateTime",
    //        "NodeId",
    //        "ByteString",

    ["false", "False", "FALSE", "0", 0, 0, false].forEach((input) => {
        it(`coerceBoolean should return false for ${input}`, () => {
            coerceBoolean(input).should.equal(false);
        });
    });
    ["true", "True", "TRUE", "1", 1, 1, true, "SomethingElse"].forEach((input) => {
        it(`coerceBoolean should return true for ${typeof input} ${input}`, () => {
            coerceBoolean(input).should.equal(true);
        });
    });
    it("should have a coerce method for boolean", () => {
        coerceBoolean("false").should.equal(false);
        coerceBoolean("true").should.equal(true);

        coerceBoolean("False").should.equal(false);
        coerceBoolean("True").should.equal(true);

        coerceBoolean("FALSE").should.equal(false);
        coerceBoolean("TRUE").should.equal(true);

        coerceBoolean("SomethingElse").should.equal(true);

        coerceBoolean(0).should.equal(false);
        coerceBoolean(1).should.equal(true);

        coerceBoolean(false).should.equal(false);
        coerceBoolean(true).should.equal(true);

        coerceBoolean("0").should.equal(false);
        coerceBoolean("1").should.equal(true);
    });

    const types = ["Byte", "SByte", "UInt8", "UInt16", "UInt32", "Int8", "Int16", "Int32", "Float", "Double", "Int64", "UInt64"];

    types.forEach((type) => {
        it(`should have a coerce method for ${type}`, () => {
            const coerceFunc = ecByName[`coerce${type}`];
            const randomFunc = ecByName[`random${type}`];
            //xx var isValidFunc = ecByName["isValid" + type];

            should(ec).have.property(`coerce${type}`);
            should(ec).have.property(`random${type}`);
            should(ec).have.property(`isValid${type}`);

            const random_value = randomFunc();

            const value1 = coerceFunc(random_value);
            value1.should.eql(random_value);

            const value2 = coerceFunc(random_value.toString());
            value2.should.eql(random_value);
        });
    });

    function w(str: string, l: number) {
        return `${str}                        `.substring(0, l);
    }

    types.forEach((type) => {
        it(`coerce${w(type, 8)} should preserves null or undefined values `, () => {
            const coerceFunc = ecByName[`coerce${type}`];

            should(ec).have.property(`coerce${type}`);

            const value1 = coerceFunc(null);
            if (Array.isArray(value1)) {
                value1.should.eql([0, 0]);
            } else {
                value1.should.eql(0);
            }
            const value2 = coerceFunc();
            if (Array.isArray(value2)) {
                value2.should.eql([0, 0]);
            } else {
                value2.should.eql(0);
            }
        });
    });
});

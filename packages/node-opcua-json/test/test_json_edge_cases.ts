// Edge cases of the scalar and ExtensionObject codecs that the round-trip suites do not reach:
// out-of-range DateTime, bigint Int64, empty and malformed QualifiedName, and ExtensionObjects
// decoded through a builder (non-zero namespace) or with an array body.

import { QualifiedName } from "node-opcua-data-model";
import { minDate } from "node-opcua-date-time";
import type { NodeId } from "node-opcua-nodeid";
import { ReadValueId } from "node-opcua-types";
import should from "should";

import {
    decodeOPCUA_JSON,
    decodeOPCUA_JSONOld,
    type ExtensionObjectConstructorFuncWithSchema,
    JsonEncodingScheme,
    opcuaJsonDecodeExtensionObject,
    opcuaJsonDecodeQualifiedName,
    opcuaJsonEncodeInt64,
    opcuaJsonEncodeQualifiedNameAsString,
    opcuaJsonEncodeUInt64
} from "../source/index.js";
import { opcuaJsonDecodeDateTime, opcuaJsonEncodeDateTime } from "../source/json_basic_encoding_decoding_date_time.js";
import { fakeBuilder } from "./helper.js";

describe("JSON DateTime encoding range", () => {
    it("clamps a date at or before the OPC UA minimum to 0001-01-01", () => {
        should(opcuaJsonEncodeDateTime(minDate, JsonEncodingScheme.Compact).toISOString()).eql("0001-01-01T00:00:00.000Z");
    });
    it("clamps a date past 9999-12-31 to 9999-12-31T23:59:59Z", () => {
        const farFuture = new Date("+010000-01-01T00:00:00.000Z");
        should(opcuaJsonEncodeDateTime(farFuture, JsonEncodingScheme.Compact).toISOString()).eql("9999-12-31T23:59:59.000Z");
    });
    it("keeps a date inside the range", () => {
        const date = new Date("2026-12-03T10:00:00.000Z");
        should(opcuaJsonEncodeDateTime(date, JsonEncodingScheme.Compact)).equal(date);
    });
    it("reads 0001-01-01 back as the OPC UA minimum (5.4.2.6)", () => {
        should(opcuaJsonDecodeDateTime("0001-01-01T00:00:00Z").getTime()).eql(minDate.getTime());
        should(opcuaJsonDecodeDateTime(new Date("0001-01-01T00:00:00Z")).getTime()).eql(minDate.getTime());
    });
    it("reads a date before 1601-01-01 as the OPC UA minimum", () => {
        should(opcuaJsonDecodeDateTime("1500-06-01T00:00:00Z").getTime()).eql(minDate.getTime());
    });
    it("reads the minimum, 9999-12-31T23:59:59Z and a date in between as they are", () => {
        for (const text of ["1601-01-01T00:00:00.000Z", "9999-12-31T23:59:59.000Z", "2026-12-03T10:00:00.000Z"]) {
            should(opcuaJsonDecodeDateTime(text).toISOString()).eql(text);
        }
    });
});

describe("JSON Int64 encoding of a bigint", () => {
    it("encodes a bigint as its decimal string", () => {
        should(opcuaJsonEncodeInt64(-9223372036854775808n as unknown as number[])).eql("-9223372036854775808");
        should(opcuaJsonEncodeUInt64(18446744073709551615n as unknown as number[])).eql("18446744073709551615");
    });
});

describe("JSON QualifiedName edge cases", () => {
    it("encodes an empty QualifiedName as an empty string in Compact", () => {
        should(opcuaJsonEncodeQualifiedNameAsString(new QualifiedName({}), JsonEncodingScheme.Compact)).eql("");
    });
    it("rejects a nsu= form with no name", () => {
        should(() => opcuaJsonDecodeQualifiedName("nsu=http://acme.com/", fakeBuilder, [])).throw(/Invalid QualifiedName/);
    });
});

/** a builder that answers ReadValueId for any DataType, standing in for a custom structure */
const readValueIdBuilder = {
    getExtensionObjectConstructor(_dataTypeNodeId: NodeId): ExtensionObjectConstructorFuncWithSchema {
        return ReadValueId as unknown as ExtensionObjectConstructorFuncWithSchema;
    }
};

describe("JSON ExtensionObject decoding", () => {
    it("decodes a missing ExtensionObject as null", () => {
        should(opcuaJsonDecodeExtensionObject(null as unknown as { UaTypeId: string }, fakeBuilder, [])).eql(null);
    });

    it("decodes an ExtensionObject of a non-zero namespace through the builder", () => {
        const obj = opcuaJsonDecodeExtensionObject({ UaTypeId: "ns=1;i=1000", AttributeId: 13 }, readValueIdBuilder, []);
        should(obj).be.instanceOf(ReadValueId);
        should((obj as ReadValueId).attributeId).eql(13);
    });

    it("decodes an array body of a non-zero namespace into an array of objects", () => {
        const objs = opcuaJsonDecodeExtensionObject(
            { UaTypeId: "ns=1;i=1000", UaBody: [{ AttributeId: 13 }, { AttributeId: 5 }] } as unknown as { UaTypeId: string },
            readValueIdBuilder,
            []
        );
        should(Array.isArray(objs)).eql(true);
        should((objs as ReadValueId[]).map((o) => o.attributeId)).eql([13, 5]);
    });

    it("refuses a non-zero namespace ExtensionObject without a builder", () => {
        should(() =>
            opcuaJsonDecodeExtensionObject({ UaTypeId: "ns=1;i=1000" }, undefined as unknown as typeof readValueIdBuilder, [])
        ).throw(/extension object builder/);
    });
});

describe("decodeOPCUA_JSON", () => {
    it("decodes a standard structure from its JSON body", () => {
        const obj = decodeOPCUA_JSON(ReadValueId, { AttributeId: 13, IndexRange: "1:3" });
        should(obj).be.instanceOf(ReadValueId);
        should(obj.attributeId).eql(13);
        should(obj.indexRange.toString()).eql("1:3");
    });

    it("refuses an array body", () => {
        should(() => decodeOPCUA_JSON(ReadValueId, [{ AttributeId: 13 }] as unknown as { AttributeId: number })).throw(
            /expected an object/
        );
    });

    it("decodeOPCUA_JSONOld decodes by DataType NodeId and answers null for an unknown one", () => {
        const obj = decodeOPCUA_JSONOld<ReadValueId>("i=626", { AttributeId: 13 });
        should(obj).be.instanceOf(ReadValueId);
        should(obj?.attributeId).eql(13);
        should(decodeOPCUA_JSONOld("i=999999", {})).eql(null);
    });

    it("decodeOPCUA_JSONOld refuses an array body", () => {
        should(() => decodeOPCUA_JSONOld("i=626", [{ AttributeId: 13 }] as unknown as { AttributeId: number })).throw(
            /expected an object/
        );
    });
});

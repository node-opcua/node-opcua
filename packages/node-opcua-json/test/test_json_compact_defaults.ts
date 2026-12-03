// 1.05 CompactEncoding (OPC 10000-6 5.4.1): a Structure whose fields all hold their default value
// is written as its UaTypeId alone. The default test looks at the JSON each field encodes to, so
// it has to know that JSON form for every built-in type: a value that is not a default must be
// kept, and a body of defaults must collapse.

import { DataValue } from "node-opcua-data-value";
import type { ExtensionObject } from "node-opcua-extension-object";
import { StatusCodes } from "node-opcua-status-code";
import { BuildInfo, EnumValueType, KeyValuePair, StatusResult, WriteValue } from "node-opcua-types";
import { DataType, Variant } from "node-opcua-variant";
import should from "should";

import { JsonEncodingScheme, opcuaJsonDecodeExtensionObject, opcuaJsonEncodeExtensionObject } from "../source/index.js";
import { fakeBuilder } from "./helper.js";

function encodeCompact(obj: ExtensionObject): unknown {
    return JSON.parse(JSON.stringify(opcuaJsonEncodeExtensionObject(obj, JsonEncodingScheme.Compact)));
}

function roundTrip(obj: ExtensionObject): ExtensionObject {
    const json = encodeCompact(obj) as { UaTypeId: string };
    return opcuaJsonDecodeExtensionObject(json, fakeBuilder, []) as ExtensionObject;
}

function plain(obj: ExtensionObject): unknown {
    return JSON.parse(JSON.stringify(obj.toJSON()));
}

describe("JSON Compact encoding of default field values", () => {
    describe("a body of default values is written as its UaTypeId alone", () => {
        const cases: [string, ExtensionObject, string][] = [
            ["a Good StatusCode", new StatusResult({}), "i=299"],
            ["an empty DataValue", new WriteValue({}), "i=668"],
            ["a Null Variant", new KeyValuePair({}), "i=14533"],
            ["the minimum DateTime", new BuildInfo({}), "i=338"],
            ["empty LocalizedTexts and a zero Int64", new EnumValueType({}), "i=7594"]
        ];
        for (const [what, obj, typeId] of cases) {
            it(`${obj.schema.name} with ${what}`, () => {
                should(encodeCompact(obj)).eql({ UaTypeId: typeId });
                should(plain(roundTrip(obj))).eql(plain(obj));
            });
        }
    });

    describe("a field that is not a default is kept", () => {
        const cases: [string, ExtensionObject, string, unknown][] = [
            [
                "a LocalizedText with a text",
                new EnumValueType({ displayName: { text: "hello" } }),
                "DisplayName",
                { Text: "hello" }
            ],
            [
                "a LocalizedText with a locale only",
                new EnumValueType({ description: { locale: "fr" } }),
                "Description",
                { Text: null, Locale: "fr" }
            ],
            ["a non-zero Int64", new EnumValueType({ value: [0, 7] }), "Value", "7"],
            ["a DateTime at 1970-01-01", new BuildInfo({ buildDate: new Date(0) }), "BuildDate", "1970-01-01T00:00:00.000Z"],
            [
                "a Bad StatusCode",
                new StatusResult({ statusCode: StatusCodes.BadInternalError }),
                "StatusCode",
                { Code: StatusCodes.BadInternalError.value }
            ],
            [
                "a DataValue with a source timestamp",
                new WriteValue({ value: new DataValue({ sourceTimestamp: new Date("2026-01-01T00:00:00.000Z") }) }),
                "Value",
                { UaType: 0, SourceTimestamp: "2026-01-01T00:00:00.000Z" }
            ],
            [
                "a Variant with a value",
                new KeyValuePair({ value: new Variant({ dataType: DataType.Double, value: 3.5 }) }),
                "Value",
                { UaType: DataType.Double, Value: 3.5 }
            ]
        ];
        for (const [what, obj, fieldName, expected] of cases) {
            it(`${obj.schema.name} with ${what}`, () => {
                const json = encodeCompact(obj) as Record<string, unknown>;
                should(json[fieldName]).eql(expected);
                should(plain(roundTrip(obj))).eql(plain(obj));
            });
        }
    });
});

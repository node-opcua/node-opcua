// A structure field that is an array must keep its falsy elements (0, false, "") when decoded:
// only a null or undefined element skips the decoder.

import { DataTypeFactory, getStandardDataTypeFactory, StructuredTypeSchema } from "node-opcua-factory";
import should from "should";

import { opcuaJsonDecodeExtensionObjectBody } from "../source/index.js";
import { fakeBuilder } from "./helper.js";

describe("JSON decoding of the falsy elements of an array field", () => {
    const dataTypeFactory = new DataTypeFactory([getStandardDataTypeFactory()]);
    const schema = new StructuredTypeSchema({
        name: "FalsyArrays",
        baseType: "Structure",
        fields: [
            { name: "Doubles", fieldType: "Double", isArray: true },
            { name: "Booleans", fieldType: "Boolean", isArray: true },
            { name: "Strings", fieldType: "String", isArray: true },
            { name: "Int32s", fieldType: "Int32", isArray: true }
        ],
        dataTypeFactory
    });

    const body = { Doubles: [0, 1.5], Booleans: [false, true], Strings: ["", "a"], Int32s: [0] };

    it("decodes 0, false and the empty string instead of turning them into undefined", () => {
        const decoded = opcuaJsonDecodeExtensionObjectBody(schema, body, fakeBuilder, []);
        should(decoded).eql({ doubles: [0, 1.5], booleans: [false, true], strings: ["", "a"], int32s: [0] });
    });

    it("still gives undefined for a null or undefined element", () => {
        const decoded = opcuaJsonDecodeExtensionObjectBody(
            schema,
            { Doubles: [null, 1.5, undefined], Booleans: [null], Strings: [undefined], Int32s: [] },
            fakeBuilder,
            []
        ) as Record<string, unknown[]>;
        should(decoded.doubles).eql([undefined, 1.5, undefined]);
        should(decoded.booleans).eql([undefined]);
        should(decoded.strings).eql([undefined]);
        should(decoded.int32s).eql([]);
    });
});

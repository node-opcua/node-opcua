import { describeWithLeakDetector as describe } from "node-opcua-leak-detector";
import { NumericRange } from "node-opcua-numeric-range";
import { StatusCodes } from "node-opcua-status-code";
import { DataType, VariantArrayType } from "node-opcua-variant";
import should from "should";

import { AddressSpace, type Namespace, SessionContext } from "../dist/api/index.js";
import { create_minimalist_address_space_nodeset } from "../testHelpers.js";

const context = SessionContext.defaultContext;

describe("reading String and ByteString values with an index range of two parts", () => {
    let addressSpace: AddressSpace;
    let namespace: Namespace;
    before(() => {
        addressSpace = AddressSpace.create();
        create_minimalist_address_space_nodeset(addressSpace);
        namespace = addressSpace.registerNamespace("Private");
    });
    after(() => {
        addressSpace.dispose();
    });

    it("IRS-1 a String array keeps its elements after a read whose first part covers the whole array", () => {
        const variable = namespace.addVariable({
            accessLevel: "CurrentRead",
            browseName: "Strings",
            dataType: "String",
            valueRank: 1,
            value: { dataType: DataType.String, arrayType: VariantArrayType.Array, value: ["alpha", "beta", "gamma"] }
        });
        const part = variable.readValue(context, new NumericRange("0:9,0:1"));
        part.statusCode.should.eql(StatusCodes.Good);
        should(part.value.value).eql(["al", "be", "ga"]);
        should(variable.readValue().value.value).eql(["alpha", "beta", "gamma"]);
    });

    it("IRS-2 a ByteString array keeps its elements after such a read", () => {
        const variable = namespace.addVariable({
            accessLevel: "CurrentRead",
            browseName: "ByteStrings",
            dataType: "ByteString",
            valueRank: 1,
            value: {
                dataType: DataType.ByteString,
                arrayType: VariantArrayType.Array,
                value: [Buffer.from("alpha"), Buffer.from("beta")]
            }
        });
        const part = variable.readValue(context, new NumericRange("0:9,0:1"));
        part.statusCode.should.eql(StatusCodes.Good);
        should(part.value.value.map((e: Buffer) => e.toString())).eql(["al", "be"]);
        should(variable.readValue().value.value.map((e: Buffer) => e.toString())).eql(["alpha", "beta"]);
    });

    it("IRS-3 an Int64 array has no second dimension: BadIndexRangeNoData, and the array keeps its values", () => {
        const variable = namespace.addVariable({
            accessLevel: "CurrentRead",
            browseName: "Int64s",
            dataType: "Int64",
            valueRank: 1,
            value: {
                dataType: DataType.Int64,
                arrayType: VariantArrayType.Array,
                value: [
                    [0, 1],
                    [0, 2]
                ]
            }
        });
        variable.readValue(context, new NumericRange("0:9,0")).statusCode.should.eql(StatusCodes.BadIndexRangeNoData);
        should(variable.readValue().value.value).eql([
            [0, 1],
            [0, 2]
        ]);
    });

    it("IRS-4 a single String with a range of two parts gives BadIndexRangeNoData", () => {
        const variable = namespace.addVariable({
            browseName: "SingleString",
            dataType: "String",
            value: { dataType: DataType.String, value: "HelloWorld" }
        });
        variable.readValue(context, new NumericRange("0:1,0:1")).statusCode.should.eql(StatusCodes.BadIndexRangeNoData);
        // control: a range of one part selects characters
        should(variable.readValue(context, new NumericRange("0:1")).value.value).eql("He");
    });
});

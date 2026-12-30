import { describeWithLeakDetector as describe } from "node-opcua-leak-detector";
import { NumericRange } from "node-opcua-numeric-range";
import { StatusCodes } from "node-opcua-status-code";
import { DataType, VariantArrayType } from "node-opcua-variant";
import should from "should";

import { AddressSpace, type Namespace, SessionContext } from "../dist/api/index.js";
import { create_minimalist_address_space_nodeset } from "../testHelpers.js";

const context = SessionContext.defaultContext;

describe("reading a matrix with an index range that goes past its rows or columns", () => {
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

    it("IRM-1 the answer has the rows and the columns of the matrix that are in the range", () => {
        const variable = namespace.addVariable({
            accessLevel: "CurrentRead",
            arrayDimensions: [2, 3],
            browseName: "Matrix",
            dataType: "Double",
            valueRank: 2,
            value: { dataType: DataType.Double, arrayType: VariantArrayType.Matrix, dimensions: [2, 3], value: [1, 2, 3, 4, 5, 6] }
        });
        const inside = variable.readValue(context, new NumericRange("0:1,0:1"));
        inside.statusCode.should.eql(StatusCodes.Good);
        should(inside.value.dimensions).eql([2, 2]);
        should(Array.from(inside.value.value)).eql([1, 2, 4, 5]);

        const past = variable.readValue(context, new NumericRange("0:3,0:3"));
        past.statusCode.should.eql(StatusCodes.Good);
        should(past.value.dimensions).eql([2, 3]);
        should(Array.from(past.value.value)).eql([1, 2, 3, 4, 5, 6]);

        const large = variable.readValue(context, new NumericRange("0:999,0:999"));
        large.statusCode.should.eql(StatusCodes.Good);
        should(large.value.dimensions).eql([2, 3]);

        variable.readValue(context, new NumericRange("2:3,0:1")).statusCode.should.eql(StatusCodes.BadIndexRangeNoData);
    });
});

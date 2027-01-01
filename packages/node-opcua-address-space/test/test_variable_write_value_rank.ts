import { DataValue } from "node-opcua-data-value";
import { describeWithLeakDetector as describe } from "node-opcua-leak-detector";
import { nodesets } from "node-opcua-nodesets";
import { NumericRange } from "node-opcua-numeric-range";
import { StatusCodes } from "node-opcua-status-code";
import { DataType, Variant, VariantArrayType, type VariantOptions } from "node-opcua-variant";
import should from "should";
import { AddressSpace, SessionContext, type UAVariable } from "../dist/api/index.js";
import { generateAddressSpace } from "../nodeJS.js";

const context = SessionContext.defaultContext;

describe("a Variable write compares the shape of the value with the ValueRank", () => {
    let addressSpace: AddressSpace;

    before(async () => {
        addressSpace = AddressSpace.create();
        addressSpace.registerNamespace("http://sterfive.com/UA/WriteValueRank/");
        await generateAddressSpace(addressSpace, [nodesets.standard]);
    });
    after(() => {
        addressSpace.dispose();
    });

    const shapes: Record<string, VariantOptions> = {
        scalar: { dataType: DataType.Double, value: 7 },
        array: { dataType: DataType.Double, arrayType: VariantArrayType.Array, value: [7, 8] },
        "matrix 2 x 2": { dataType: DataType.Double, arrayType: VariantArrayType.Matrix, dimensions: [2, 2], value: [7, 8, 9, 10] },
        "matrix 1 x 2 x 2": {
            dataType: DataType.Double,
            arrayType: VariantArrayType.Matrix,
            dimensions: [1, 2, 2],
            value: [7, 8, 9, 10]
        }
    };
    const firstValues: Record<string, VariantOptions> = {
        "-3": { dataType: DataType.Double, value: 1 },
        "-2": { dataType: DataType.Double, value: 1 },
        "-1": { dataType: DataType.Double, value: 1 },
        "0": { dataType: DataType.Double, arrayType: VariantArrayType.Array, value: [1, 2, 3] },
        "1": { dataType: DataType.Double, arrayType: VariantArrayType.Array, value: [1, 2, 3] },
        "2": { dataType: DataType.Double, arrayType: VariantArrayType.Matrix, dimensions: [2, 3], value: [1, 2, 3, 4, 5, 6] }
    };
    // the shapes that each ValueRank takes (OPC 10000-3, 5.6.2)
    const accepted: Record<string, string[]> = {
        "-3": ["scalar", "array"],
        "-2": ["scalar", "array", "matrix 2 x 2", "matrix 1 x 2 x 2"],
        "-1": ["scalar"],
        "0": ["array", "matrix 2 x 2", "matrix 1 x 2 x 2"],
        "1": ["array"],
        "2": ["matrix 2 x 2"]
    };

    let counter = 0;
    function makeVariable(valueRank: number, dataType = DataType.Double, value: VariantOptions = firstValues[`${valueRank}`]) {
        return addressSpace.getOwnNamespace().addVariable({
            browseName: `V${counter++}`,
            dataType,
            valueRank,
            organizedBy: addressSpace.rootFolder.objects,
            value
        }) as UAVariable;
    }
    const write = (variable: UAVariable, value: VariantOptions, indexRange?: string) =>
        indexRange
            ? variable.writeValue(context, new DataValue({ value: new Variant(value) }), NumericRange.coerce(indexRange))
            : variable.writeValue(context, new DataValue({ value: new Variant(value) }));
    const read = (variable: UAVariable) => variable.readValue(context).value;

    for (const valueRank of [-3, -2, -1, 0, 1, 2]) {
        for (const shape of Object.keys(shapes)) {
            const ok = accepted[`${valueRank}`].includes(shape);
            it(`VR ValueRank ${valueRank}: a ${shape} gives ${ok ? "Good" : "BadTypeMismatch"}`, async () => {
                const variable = makeVariable(valueRank);
                const before = read(variable).toString();
                const statusCode = await write(variable, shapes[shape]);
                if (ok) {
                    should(statusCode).eql(StatusCodes.Good);
                    should(read(variable).toString()).eql(new Variant(shapes[shape]).toString());
                } else {
                    should(statusCode).eql(StatusCodes.BadTypeMismatch);
                    should(read(variable).toString()).eql(before);
                }
            });
        }
    }

    it("VR a variable that holds an array with ValueRank -1 still takes an array, and no other shape", async () => {
        // addVariable() gives ValueRank -1 when the application names no rank
        const variable = makeVariable(-1, DataType.Double, firstValues["1"]);
        should(await write(variable, shapes.array)).eql(StatusCodes.Good);
        should(await write(variable, shapes["matrix 2 x 2"])).eql(StatusCodes.BadTypeMismatch);
        should(await write(variable, shapes.scalar)).eql(StatusCodes.Good);
        should(await write(variable, shapes.array)).eql(StatusCodes.BadTypeMismatch);
    });

    it("VR an array of Byte takes a ByteString, and a ByteString takes an array of Byte", async () => {
        const bytes = makeVariable(1, DataType.Byte, { dataType: DataType.Byte, arrayType: VariantArrayType.Array, value: [1, 2] });
        should(await write(bytes, { dataType: DataType.ByteString, value: Buffer.from([3, 4, 5]) })).eql(StatusCodes.Good);
        should(read(bytes).arrayType).eql(VariantArrayType.Array);

        const byteString = makeVariable(-1, DataType.ByteString, { dataType: DataType.ByteString, value: Buffer.from([1]) });
        const statusCode = await write(byteString, {
            dataType: DataType.Byte,
            arrayType: VariantArrayType.Array,
            value: Buffer.from([3, 4])
        });
        should(statusCode).eql(StatusCodes.Good);
        should(read(byteString).arrayType).eql(VariantArrayType.Scalar);
    });

    it("VR a write with an index range still takes a part of the array", async () => {
        const variable = makeVariable(1);
        const part = { dataType: DataType.Double, arrayType: VariantArrayType.Array, value: [20] };
        should(await write(variable, part, "1")).eql(StatusCodes.Good);
        should(Array.from(read(variable).value)).eql([1, 20, 3]);

        const matrix = makeVariable(2);
        const cell = { dataType: DataType.Double, arrayType: VariantArrayType.Matrix, dimensions: [1, 1], value: [50] };
        should(await write(matrix, cell, "1,1")).eql(StatusCodes.Good);
        should(Array.from(read(matrix).value)).eql([1, 2, 3, 4, 50, 6]);
    });
});

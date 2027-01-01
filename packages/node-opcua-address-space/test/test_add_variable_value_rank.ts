import { AttributeIds } from "node-opcua-data-model";
import { DataValue } from "node-opcua-data-value";
import { describeWithLeakDetector as describe } from "node-opcua-leak-detector";
import { nodesets } from "node-opcua-nodesets";
import { StatusCodes } from "node-opcua-status-code";
import { DataType, Variant, VariantArrayType } from "node-opcua-variant";
import should from "should";
import { AddressSpace, type AddVariableOptions, SessionContext, type UAVariable } from "../dist/api/index.js";
import { generateAddressSpace } from "../nodeJS.js";

const context = SessionContext.defaultContext;

describe("addVariable takes the ValueRank from the first value when the application names none", () => {
    let addressSpace: AddressSpace;

    before(async () => {
        addressSpace = AddressSpace.create();
        addressSpace.registerNamespace("http://sterfive.com/UA/AddVariableValueRank/");
        await generateAddressSpace(addressSpace, [nodesets.standard]);
    });
    after(() => {
        addressSpace.dispose();
    });

    let counter = 0;
    const add = (options: Partial<AddVariableOptions>) =>
        addressSpace.getOwnNamespace().addVariable({
            browseName: `V${counter++}`,
            dataType: DataType.Double,
            organizedBy: addressSpace.rootFolder.objects,
            ...options
        } as AddVariableOptions) as UAVariable;
    const rankAttribute = (variable: UAVariable) => variable.readAttribute(context, AttributeIds.ValueRank).value.value;

    const array = { dataType: DataType.Double, arrayType: VariantArrayType.Array, value: [1, 2, 3] };
    const matrix = { dataType: DataType.Double, arrayType: VariantArrayType.Matrix, dimensions: [2, 3], value: [1, 2, 3, 4, 5, 6] };
    const cube = {
        dataType: DataType.Double,
        arrayType: VariantArrayType.Matrix,
        dimensions: [1, 2, 3],
        value: [1, 2, 3, 4, 5, 6]
    };

    it("AVR-1 a scalar, or no value, gives ValueRank -1", () => {
        should(add({ value: { dataType: DataType.Double, value: 1 } }).valueRank).eql(-1);
        should(add({}).valueRank).eql(-1);
    });

    it("AVR-2 an array gives ValueRank 1, in the attribute too", () => {
        const variable = add({ value: array });
        should(variable.valueRank).eql(1);
        should(rankAttribute(variable)).eql(1);
        should(variable.arrayDimensions).eql([0]); // the maximum length is not known
        should(add({ value: new Variant(array) }).valueRank).eql(1);
        should(add({ value: { dataType: DataType.Double, value: [1, 2, 3] } }).valueRank).eql(1);
    });

    it("AVR-3 a matrix gives its number of dimensions", () => {
        should(add({ value: matrix }).valueRank).eql(2);
        should(add({ value: cube }).valueRank).eql(3);
    });

    it("AVR-4 a rank or dimensions that the application names stay", () => {
        should(add({ valueRank: -2, value: array }).valueRank).eql(-2);
        should(add({ valueRank: -1, value: array }).valueRank).eql(-1);
        should(add({ arrayDimensions: [2, 3], value: array }).valueRank).eql(2);
    });

    it("AVR-5 a value that a function gives keeps ValueRank -1", () => {
        const variable = add({ minimumSamplingInterval: 1000, value: { get: () => new Variant(array) } });
        should(variable.valueRank).eql(-1);
    });

    it("AVR-6 a ByteString keeps ValueRank -1, and an array of Byte gives 1", () => {
        const byteString = { dataType: DataType.ByteString, value: Buffer.from([1, 2]) };
        should(add({ dataType: DataType.ByteString, value: byteString }).valueRank).eql(-1);
        const bytes = { dataType: DataType.Byte, arrayType: VariantArrayType.Array, value: Buffer.from([1, 2]) };
        should(add({ dataType: DataType.Byte, value: bytes }).valueRank).eql(1);
    });

    it("AVR-7 an array variable without a named rank refuses a scalar, and takes an array", async () => {
        const variable = add({ value: array });
        const write = (value: object) => variable.writeValue(context, new DataValue({ value: new Variant(value) }));
        should(await write({ dataType: DataType.Double, value: 7 })).eql(StatusCodes.BadTypeMismatch);
        should(await write({ ...array, value: [7, 8] })).eql(StatusCodes.Good);
    });
});

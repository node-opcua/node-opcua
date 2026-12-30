import "should";
import { Range } from "node-opcua-types";
import { DataType, Variant, VariantArrayType } from "node-opcua-variant";
import { isOutsideDeadbandAbsolute, isOutsideDeadbandNone, isOutsideDeadbandPercent } from "../dist/index.js";

function v(value: number) {
    return new Variant({ dataType: "Double", value });
}
function r(low: number, high: number) {
    return new Range({ low, high });
}

describe("test DeadBand Checker", () => {
    const vInt32_1000 = new Variant({ dataType: DataType.Int32, value: 1000 });
    const vInt32_1010 = new Variant({ dataType: DataType.Int32, value: 1010 });

    const vInt32_1000_Array = new Variant({ arrayType: VariantArrayType.Array, dataType: DataType.Int32, value: [1000, 1000] });
    const vInt32_1010_Array = new Variant({ arrayType: VariantArrayType.Array, dataType: DataType.Int32, value: [1010, 982] });

    it("Scalar - DeadbandType.None - should detect difference between two Int scalar", () => {
        isOutsideDeadbandNone(vInt32_1000, vInt32_1010).should.eql(true);
        isOutsideDeadbandNone(vInt32_1000, vInt32_1000).should.eql(false);
    });

    it("Scalar - DeadbandType.Absolute - should detect difference between two Int scalar", () => {
        isOutsideDeadbandAbsolute(vInt32_1000, vInt32_1010, 5).should.eql(true);
        isOutsideDeadbandAbsolute(vInt32_1000, vInt32_1010, 12).should.eql(false);
    });
    it("Scalar - DeadbandType.Percent - should detect difference between two Int scalar", () => {
        isOutsideDeadbandPercent(vInt32_1000, vInt32_1010, 1, r(500, 2000)).should.eql(false);
        isOutsideDeadbandPercent(vInt32_1000, vInt32_1010, 8, r(1000, 1100)).should.eql(true);
    });

    it("Array  - DeadbandType.None - should detect difference between two Int scalar", () => {
        isOutsideDeadbandNone(vInt32_1000_Array, vInt32_1000_Array).should.eql(false);
        isOutsideDeadbandNone(vInt32_1000_Array, vInt32_1010_Array).should.eql(true);
    });

    it("Array  - DeadbandType.Absolute - should detect difference between two Int scalar", () => {
        isOutsideDeadbandAbsolute(vInt32_1000_Array, vInt32_1000_Array, 5).should.eql(false);

        isOutsideDeadbandAbsolute(vInt32_1000_Array, vInt32_1010_Array, 5).should.eql(true);
        isOutsideDeadbandAbsolute(vInt32_1000_Array, vInt32_1010_Array, 10).should.eql(true);
        isOutsideDeadbandAbsolute(vInt32_1000_Array, vInt32_1010_Array, 20).should.eql(false);
    });

    const vInt64_1000 = new Variant({ arrayType: VariantArrayType.Scalar, dataType: DataType.Int64, value: [0, 1000] });
    const vInt64_1010 = new Variant({ arrayType: VariantArrayType.Scalar, dataType: DataType.Int64, value: [0, 1010] });

    // xx console.log("vInt64_1000",vInt64_1000.toString());
    const vInt64_L1000 = new Variant({ arrayType: VariantArrayType.Scalar, dataType: DataType.Int64, value: [1, 1000] });
    const vInt64_L1010 = new Variant({ arrayType: VariantArrayType.Scalar, dataType: DataType.Int64, value: [1, 1010] });

    it("Scalar - DeadbandType.None - should detect difference between two Int64 scalar", () => {
        isOutsideDeadbandNone(vInt64_1000, vInt64_1010).should.eql(true);
        isOutsideDeadbandNone(vInt64_1000, vInt64_1000).should.eql(false);

        isOutsideDeadbandNone(vInt64_1000, vInt64_L1000).should.eql(true);
        isOutsideDeadbandNone(vInt64_1000, vInt64_L1010).should.eql(true);
    });

    it("Scalar - DeadbandType.Absolute - should detect difference between two Int64 scalar", () => {
        isOutsideDeadbandAbsolute(vInt64_1000, vInt64_1010, 5).should.eql(true);
        isOutsideDeadbandAbsolute(vInt64_1000, vInt64_1010, 15).should.eql(false);
        isOutsideDeadbandAbsolute(vInt64_1000, vInt64_L1000, 5).should.eql(true);
        isOutsideDeadbandAbsolute(vInt64_1000, vInt64_L1010, 5).should.eql(true);
    });

    it("Scalar - DeadbandType.Percent - should handle edge case - percent 99", () => {
        // 99%*400 = > 396
        isOutsideDeadbandPercent(v(0), v(-200), 99, r(-200, 200)).should.eql(false);
        isOutsideDeadbandPercent(v(0), v(200), 99, r(-200, 200)).should.eql(false);

        isOutsideDeadbandPercent(v(-199), v(-200), 99, r(-200, 200)).should.eql(false);
        isOutsideDeadbandPercent(v(-200), v(200), 99, r(-200, 200)).should.eql(true);

        isOutsideDeadbandPercent(v(199), v(200), 99, r(-200, 200)).should.eql(false);
        isOutsideDeadbandPercent(v(-200), v(-200), 99, r(-200, 200)).should.eql(false);

        isOutsideDeadbandPercent(v(-200), v(200), 99, r(-200, 200)).should.eql(true);
        isOutsideDeadbandPercent(v(-198), v(198), 99, r(-200, 200)).should.eql(false);
    });

    it("Scalar - DeadbandType.Percent - should handle edge case - percent 0", () => {
        isOutsideDeadbandPercent(v(0), v(1), 0, r(-200, 200)).should.eql(true);
        isOutsideDeadbandPercent(v(0), v(2), 0, r(-200, 200)).should.eql(true);
        isOutsideDeadbandPercent(v(1), v(0), 0, r(-200, 200)).should.eql(true);
        isOutsideDeadbandPercent(v(2), v(0), 0, r(-200, 200)).should.eql(true);
        isOutsideDeadbandPercent(v(2), v(2.1), 0, r(-200, 200)).should.eql(true);
    });

    describe("values that have no distance are compared for being different", () => {
        const noValue = () => new Variant({ dataType: DataType.Null });
        const array = (value: number[]) => new Variant({ arrayType: VariantArrayType.Array, dataType: DataType.Double, value });

        it("ND-1 control: two numbers are compared with the deadband", () => {
            isOutsideDeadbandAbsolute(v(10), v(12), 5).should.eql(false);
            isOutsideDeadbandAbsolute(v(10), v(20), 5).should.eql(true);
            isOutsideDeadbandAbsolute(array([1, 2]), array([1, 3]), 5).should.eql(false);
            isOutsideDeadbandAbsolute(array([1, 2]), array([1, 30]), 5).should.eql(true);
        });
        it("ND-2 two samples with no value are the same value", () => {
            isOutsideDeadbandAbsolute(noValue(), noValue(), 5).should.eql(false);
        });
        it("ND-3 a number and no value are two values", () => {
            isOutsideDeadbandAbsolute(v(10), noValue(), 5).should.eql(true);
            isOutsideDeadbandAbsolute(noValue(), v(10), 5).should.eql(true);
        });
        it("ND-4 NaN: a change from or to a number, no change from NaN to NaN", () => {
            isOutsideDeadbandAbsolute(v(10), v(Number.NaN), 5).should.eql(true);
            isOutsideDeadbandAbsolute(v(Number.NaN), v(10), 5).should.eql(true);
            isOutsideDeadbandAbsolute(v(Number.NaN), v(Number.NaN), 5).should.eql(false);
        });
        it("ND-5 Infinity: a change from or to a number, no change from Infinity to Infinity", () => {
            isOutsideDeadbandAbsolute(v(10), v(Number.POSITIVE_INFINITY), 5).should.eql(true);
            isOutsideDeadbandAbsolute(v(Number.POSITIVE_INFINITY), v(Number.POSITIVE_INFINITY), 5).should.eql(false);
            isOutsideDeadbandAbsolute(v(Number.POSITIVE_INFINITY), v(Number.NEGATIVE_INFINITY), 5).should.eql(true);
        });
        it("ND-6 an array with NaN in an element", () => {
            isOutsideDeadbandAbsolute(array([1, Number.NaN]), array([1, Number.NaN]), 5).should.eql(false);
            isOutsideDeadbandAbsolute(array([1, 2]), array([1, Number.NaN]), 5).should.eql(true);
        });
        it("ND-7 a scalar that becomes an array is a change", () => {
            isOutsideDeadbandAbsolute(v(1), array([1]), 5).should.eql(true);
            isOutsideDeadbandAbsolute(array([1]), v(1), 5).should.eql(true);
        });
        it("ND-8 a percent deadband without a finite range counts each change of the value", () => {
            for (const range of [r(Number.NaN, 100), r(0, Number.POSITIVE_INFINITY), null, undefined]) {
                isOutsideDeadbandPercent(v(10), v(11), 50, range).should.eql(true);
                isOutsideDeadbandPercent(v(10), v(10), 50, range).should.eql(false);
            }
        });
        it("ND-9 control: a percent deadband with a finite range", () => {
            isOutsideDeadbandPercent(v(10), v(11), 50, r(0, 100)).should.eql(false);
            isOutsideDeadbandPercent(v(10), v(70), 50, r(0, 100)).should.eql(true);
        });
    });
});

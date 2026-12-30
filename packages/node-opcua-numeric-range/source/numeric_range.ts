/**
 * @module node-opcua-numeric-range
 */
import { assert } from "node-opcua-assert";

import { decodeString, encodeString, type UAString } from "node-opcua-basic-types";
import type { BinaryStream, OutputBinaryStream } from "node-opcua-binary-stream";
import { registerBasicType } from "node-opcua-factory";
import { type StatusCode, StatusCodes } from "node-opcua-status-code";

// OPC.UA Part 4 7.21 Numerical Range
// The syntax for the string contains one of the following two constructs. The first construct is the string
// representation of an individual integer. For example, '6' is   valid, but '6.0' and '3.2' are not. The
// minimum and maximum values that can be expressed are defined by the use of this parameter and
// not by this parameter type definition. The second construct is a range represented by two integers
// separated by the colon   (':') character. The first integer shall always have a lower value than the
// second. For example, '5:7' is valid, while '7:5' and '5:5' are not. The minimum and maximum values
// that can be expressed by these integers are defined by the use of this parameter , and not by this
// parameter type definition. No other characters, including white - space characters, are permitted.
// Multi- dimensional arrays can be indexed by specifying a range for each dimension separated by a ','.
//
// For example, a 2x2 block in a 4x4 matrix   could be selected with the range '1:2,0:1'. A single element
// in a multi - dimensional array can be selected by specifying a single number instead of a range.
// For example, '1,1' specifies selects the [1,1] element in a two dimensional array.
// Dimensions are specified in the order that they appear in the  ArrayDimensions Attribute.
// All dimensions shall be specified for a  NumericRange  to be valid.
//
// All indexes start with 0. The maximum value for any index is one less than the length of the
// dimension.

const NUMERIC_RANGE_EMPTY_STRING = "NumericRange:<Empty>";

// BNF of NumericRange
// The following BNF describes the syntax of the NumericRange parameter type.
// <numeric-range>    ::= <dimension> [',' <dimension>]
//     <dimension>    ::= <index> [':' <index>]
//         <index>    ::= <digit> [<digit>]
//         <digit>    ::= '0' | '1' | '2' | '3' | '4' | '5' | '6' | '7' | '8' |9'
//
export const schemaNumericRange = {
    name: "NumericRange",
    subType: "String",

    defaultValue: (): NumericRange => {
        return new NumericRange();
    },
    encode: encodeNumericRange,

    decode: decodeNumericRange,

    random: (): NumericRange => {
        function r() {
            return Math.ceil(Math.random() * 100);
        }

        const start = r();
        const end = start + r();
        return new NumericRange(start, end);
    },

    coerce: coerceNumericRange
};

registerBasicType(schemaNumericRange);

export enum NumericRangeType {
    Empty = 0,
    SingleValue = 1,
    ArrayRange = 2,
    MatrixRange = 3,
    InvalidRange = 4
}

// new Enum(["Empty", "SingleValue", "ArrayRange", "MatrixRange", "InvalidRange"]);

const regexNumericRange = /^[0-9:,]*$/;
// an index is made of at least one digit (OPC 10000-4, 7.27 NumericRange)
const regexIndex = /^[0-9]+$/;

function _valid_range(low: number, high: number): boolean {
    return !(low >= high || low < 0 || high < 0);
}

type NumericalRangeValueType = null | number | string | number[] | number[][];

export interface NumericalRangeSingleValue {
    type: NumericRangeType.SingleValue;
    value: number;
}

export interface NumericalRangeArrayRange {
    type: NumericRangeType.ArrayRange;
    value: number[];
}

export interface NumericalRangeMatrixRange {
    type: NumericRangeType.MatrixRange;
    value: number[][];
}

export interface NumericalRangeEmpty {
    type: NumericRangeType.Empty;
    value: null;
}

export interface NumericalRangeInvalid {
    type: NumericRangeType.InvalidRange;
    value: string;
}

export type NumericalRange0 =
    NumericalRangeSingleValue | NumericalRangeArrayRange | NumericalRangeMatrixRange | NumericalRangeEmpty | NumericalRangeInvalid;

export interface NumericalRange1 {
    type: NumericRangeType;
    value: NumericalRangeValueType;
}

function construct_numeric_range_bit_from_string(str: string): NumericalRange0 {
    const values = str.split(":");

    // parseInt("") is NaN, and NaN slips through every comparison in _valid_range:
    // ":5", "5:" and "," would otherwise be accepted as valid ranges
    if (!values.every((v) => regexIndex.test(v))) {
        return {
            type: NumericRangeType.InvalidRange,
            value: str
        };
    }

    if (values.length === 1) {
        return {
            type: NumericRangeType.SingleValue,
            value: parseInt(values[0], 10)
        };
    } else if (values.length === 2) {
        const array = values.map((a) => parseInt(a, 10));

        if (!_valid_range(array[0], array[1])) {
            return {
                type: NumericRangeType.InvalidRange,
                value: str
            };
        }
        return {
            type: NumericRangeType.ArrayRange,
            value: array
        };
    } else {
        return {
            type: NumericRangeType.InvalidRange,
            value: str
        };
    }
}

function _normalize(e: NumericalRange1): number[] {
    if (e.type === NumericRangeType.SingleValue) {
        const ee = e as NumericalRangeSingleValue;
        return [ee.value, ee.value];
    }
    return e.value as number[];
}

function construct_numeric_range_from_string(str: string): NumericalRange0 {
    if (str === "") {
        // no range at all, not a range with a missing index
        return { type: NumericRangeType.Empty, value: null };
    }
    if (!regexNumericRange.test(str)) {
        return {
            type: NumericRangeType.InvalidRange,
            value: str
        };
    }
    /* detect multi dim range*/
    const values = str.split(",");

    if (values.length === 1) {
        return construct_numeric_range_bit_from_string(values[0]);
    } else if (values.length === 2) {
        const elements = values.map(construct_numeric_range_bit_from_string);
        const rowElement: NumericalRange0 = elements[0];
        const colElement: NumericalRange0 = elements[1];
        if (rowElement.type === NumericRangeType.InvalidRange || colElement.type === NumericRangeType.InvalidRange) {
            return { type: NumericRangeType.InvalidRange, value: str };
        }
        const rowRange = _normalize(rowElement);
        const colRange = _normalize(colElement);
        return {
            type: NumericRangeType.MatrixRange,
            value: [rowRange, colRange]
        };
    } else {
        // not supported yet
        return { type: NumericRangeType.InvalidRange, value: str };
    }
}

function construct_from_string(value: string): NumericalRange0 {
    return construct_numeric_range_from_string(value);
}

function _set_single_value(value: number | null): NumericalRange0 {
    if (value === null || value < 0 || !Number.isFinite(value)) {
        return {
            type: NumericRangeType.InvalidRange,
            value: `${value?.toString()}`
        };
    } else {
        return {
            type: NumericRangeType.SingleValue,
            value: value
        };
    }
}

function _check_range(numericalRange: NumericalRange0) {
    switch (numericalRange.type) {
        case NumericRangeType.ArrayRange:
            return _valid_range(numericalRange.value[0], numericalRange.value[1]);
    }
    /* c8 ignore next */
    throw new Error("unsupported case");
}

function _set_range_value(low: number, high: number): NumericalRangeSingleValue | NumericalRangeArrayRange | NumericalRangeInvalid {
    if (low === high) {
        return {
            type: NumericRangeType.SingleValue,
            value: low
        };
    }
    const numericalRange: NumericalRangeArrayRange = {
        type: NumericRangeType.ArrayRange,
        value: [low, high]
    };
    if (!_check_range(numericalRange as NumericalRangeArrayRange)) {
        return {
            type: NumericRangeType.InvalidRange,
            value: ""
        };
    }
    return numericalRange;
}

function construct_from_values(value: number, secondValue?: number): NumericalRange0 {
    if (secondValue === undefined) {
        return _set_single_value(value);
    } else {
        if (!Number.isFinite(secondValue)) {
            throw new Error(" invalid second argument, expecting a number");
        }
        return _set_range_value(value, secondValue);
    }
}

function _construct_from_array(value: number[], value2?: number | number[]): NumericalRange0 {
    assert(value.length === 2);

    /* c8 ignore start */
    if (!Number.isFinite(value[0]) || !Number.isFinite(value[1])) {
        return { type: NumericRangeType.InvalidRange, value: `${value}` };
    }
    /* c8 ignore stop */
    let range1 = _set_range_value(value[0], value[1]);
    if (!value2) {
        return range1;
    }
    // we have a matrix
    const nr2 = Array.isArray(value2) ? new NumericRange(value2) : new NumericRange(value2);
    /* c8 ignore start */
    if (
        nr2.type === NumericRangeType.InvalidRange ||
        nr2.type === NumericRangeType.MatrixRange ||
        nr2.type === NumericRangeType.Empty
    ) {
        return { type: NumericRangeType.InvalidRange, value: `${value}` };
    }
    /* c8 ignore stop */
    if (range1.type === NumericRangeType.SingleValue) {
        range1 = {
            type: NumericRangeType.ArrayRange,
            value: [range1.value, range1.value]
        };
    }
    if (nr2.type === NumericRangeType.SingleValue) {
        nr2.type = NumericRangeType.ArrayRange;
        nr2.value = [nr2.value as number, nr2.value as number];
    }

    /* c8 ignore start */
    return {
        type: NumericRangeType.MatrixRange,
        value: [range1.value as number[], nr2.value as number[]]
    };
    /* c8 ignore stop */
}

export class NumericRange implements NumericalRange1 {
    public static coerce = coerceNumericRange;

    public static schema = schemaNumericRange;
    public static NumericRangeType = NumericRangeType;

    public static readonly empty = new NumericRange() as NumericalRange0;

    public static overlap(nr1_?: NumericRange | NumericalRange0, nr2_?: NumericRange | NumericalRange0): boolean {
        const nr1 = (nr1_ || NumericRange.empty) as NumericalRange0;
        const nr2 = (nr2_ || NumericRange.empty) as NumericalRange0;

        if (NumericRangeType.Empty === nr1.type || NumericRangeType.Empty === nr2.type) {
            return true;
        }
        if (NumericRangeType.SingleValue === nr1.type && NumericRangeType.SingleValue === nr2.type) {
            return nr1.value === nr2.value;
        }
        if (NumericRangeType.ArrayRange === nr1.type && NumericRangeType.ArrayRange === nr2.type) {
            // +-----+        +------+     +---+       +------+
            //     +----+       +---+    +--------+  +---+
            const l1 = nr1.value[0];
            const h1 = nr1.value[1];
            const l2 = nr2.value[0];
            const h2 = nr2.value[1];
            return _overlap(l1, h1, l2, h2);
        }
        /* c8 ignore next */
        assert(false, "NumericalRange#overlap : case not implemented yet "); // TODO
        /* c8 ignore next */
        return false;
    }

    public type: NumericRangeType;
    public value: NumericalRangeValueType;

    constructor();
    constructor(value: string | null);
    constructor(value: number, secondValue?: number);
    constructor(value: number[]);
    constructor(value: number[], secondValue: number[]);
    constructor(value?: null | string | number | number[], secondValue?: number | number[]) {
        this.type = NumericRangeType.InvalidRange;
        this.value = null;

        assert(!value || !(value instanceof NumericRange), "use coerce to create a NumericRange");
        assert(!secondValue || typeof secondValue === "number" || Array.isArray(secondValue));
        if (typeof value === "string") {
            const a = construct_from_string(value as string);
            this.type = a.type;
            this.value = a.value;
        } else if (
            typeof value === "number" &&
            Number.isFinite(value) &&
            (secondValue === undefined || (typeof secondValue === "number" && Number.isFinite(secondValue)))
        ) {
            const a = construct_from_values(value, secondValue);
            this.type = a.type;
            this.value = a.value;
        } else if (Array.isArray(value)) {
            const a = _construct_from_array(value, secondValue);
            this.type = a.type;
            this.value = a.value;
        } else {
            this.value = "<invalid>";
            this.type = NumericRangeType.Empty;
        }

        // xx assert((this.type !== NumericRangeType.ArrayRange) || Array.isArray(this.value));
    }

    public isValid(): boolean {
        if (this.type === NumericRangeType.ArrayRange) {
            const value = this.value as number[];
            if (value[0] < 0 || value[1] < 0) {
                return false;
            }
        }
        if (this.type === NumericRangeType.SingleValue) {
            const value = this.value as number;
            /* c8 ignore start */
            if (value < 0) {
                return false;
            }
            /* c8 ignore stop */
        }
        return this.type !== NumericRangeType.InvalidRange;
    }

    public isEmpty(): boolean {
        return this.type === NumericRangeType.Empty;
    }

    public isDefined(): boolean {
        return this.type !== NumericRangeType.Empty && this.type !== NumericRangeType.InvalidRange;
    }

    public toString(): string {
        function array_range_to_string(values: number[]): string {
            assert(Array.isArray(values));
            if (values.length === 2 && values[0] === values[1]) {
                return values[0].toString();
            }
            return values.map((value) => value.toString(10)).join(":");
        }

        function matrix_range_to_string(values: number[][]) {
            return values
                .map((value: number[] | number) => {
                    return Array.isArray(value) ? array_range_to_string(value) : (value as number).toString(10);
                })
                .join(",");
        }

        switch (this.type) {
            case NumericRangeType.SingleValue:
                return (this.value as number).toString(10);

            case NumericRangeType.ArrayRange:
                return array_range_to_string(this.value as number[]);

            case NumericRangeType.Empty:
                return NUMERIC_RANGE_EMPTY_STRING;

            case NumericRangeType.MatrixRange:
                return matrix_range_to_string(this.value as number[][]);

            default:
                assert(this.type === NumericRangeType.InvalidRange);
                return "NumericRange:<Invalid>";
        }
    }

    public toJSON(): string {
        return this.toString();
    }

    public toEncodeableString(): UAString {
        switch (this.type) {
            case NumericRangeType.SingleValue:
            case NumericRangeType.ArrayRange:
            case NumericRangeType.MatrixRange:
                return this.toString();
            case NumericRangeType.InvalidRange:
                /* c8 ignore start */
                if (!(typeof this.value === "string")) {
                    throw new Error("Internal Error");
                }
                /* c8 ignore stop */
                return this.value; // value contains the original strings which was detected invalid
            default:
                return null;
        }
    }

    /**

     * @param array   flat array containing values or string
     * @param dimensions: of the matrix if data is a matrix
     * @return {*}
     */
    public extract_values<U, T extends ArrayLike<U>>(array: T | null | undefined, dimensions?: number[] | null): ExtractResult<T> {
        const self = this as NumericalRange0;

        if (!array) {
            return {
                array,
                statusCode: this.type === NumericRangeType.Empty ? StatusCodes.Good : StatusCodes.BadIndexRangeNoData
            };
        }

        let index: number;
        let low_index: number;
        let high_index: number;
        let rowRange: number[];
        let colRange: number[];
        switch (self.type) {
            case NumericRangeType.Empty:
                return extract_empty(array, dimensions);

            case NumericRangeType.SingleValue:
                index = self.value;
                return extract_single_value(array, index);

            case NumericRangeType.ArrayRange:
                low_index = self.value[0];
                high_index = self.value[1];
                return extract_array_range(array, low_index, high_index);

            case NumericRangeType.MatrixRange:
                rowRange = self.value[0];
                colRange = self.value[1];
                return extract_matrix_range(array, rowRange, colRange, dimensions);

            default:
                return { statusCode: StatusCodes.BadIndexRangeInvalid };
        }
    }

    public set_values_matrix(
        sourceToAlter: { matrix: AlterableArray; dimensions: number[] },
        newMatrix: AlterableArray
    ): { matrix: AlterableArray; statusCode: StatusCode } {
        const { matrix, dimensions } = sourceToAlter;
        const self = this as NumericalRange0;
        assert(dimensions, "expecting valid dimensions here");
        if (self.type !== NumericRangeType.MatrixRange) {
            /* c8 ignore next */
            return { matrix, statusCode: StatusCodes.BadTypeMismatch };
        }

        if (dimensions.length !== 2) {
            // as for a read: a range with two parts has no data in a matrix with another number of dimensions
            return { matrix, statusCode: StatusCodes.BadIndexRangeNoData };
        }
        const nbRows = dimensions[0];
        const nbCols = dimensions[1];
        if (sourceToAlter.matrix.length !== nbRows * nbCols) {
            return { matrix, statusCode: StatusCodes.BadIndexRangeNoData };
        }
        const [rowStart, rowEnd] = self.value[0];
        const [colStart, colEnd] = self.value[1];

        const nbRowInNew = rowEnd - rowStart + 1;
        const nbColInNew = colEnd - colStart + 1;
        if (nbRowInNew * nbColInNew !== newMatrix.length) {
            return { matrix, statusCode: StatusCodes.BadTypeMismatch };
        }
        // check if the sub-matrix is in th range of the initial matrix
        if (rowEnd >= nbRows || colEnd >= nbCols) {
            // debugLog("out of band range => ", { rowEnd, nbRows, colEnd, nbCols });
            return { matrix, statusCode: StatusCodes.BadTypeMismatch };
        }
        for (let row = rowStart; row <= rowEnd; row++) {
            const ri = row - rowStart;
            for (let col = colStart; col <= colEnd; col++) {
                const ci = col - colStart;
                matrix[row * nbCols + col] = newMatrix[ri * nbColInNew + ci];
            }
        }
        return {
            matrix,
            statusCode: StatusCodes.Good
        };
    }
    public set_values(
        arrayToAlter: AlterableArray,
        newValues: AlterableArray
    ): { array: AlterableArray | null; statusCode: StatusCode } {
        assert_array_or_buffer(arrayToAlter);
        assert_array_or_buffer(newValues);

        const self = this as NumericalRange0;

        let low_index: number;
        let high_index: number;
        switch (self.type) {
            case NumericRangeType.Empty:
                low_index = 0;
                high_index = arrayToAlter.length - 1;
                break;
            case NumericRangeType.SingleValue:
                low_index = self.value;
                high_index = self.value;
                break;
            case NumericRangeType.ArrayRange:
                low_index = self.value[0];
                high_index = self.value[1];
                break;
            case NumericRangeType.MatrixRange:
                // for the time being MatrixRange is not supported
                return { array: arrayToAlter, statusCode: StatusCodes.BadIndexRangeNoData };
            default:
                return { array: null, statusCode: StatusCodes.BadIndexRangeInvalid };
        }

        if (high_index >= arrayToAlter.length || low_index >= arrayToAlter.length) {
            return { array: null, statusCode: StatusCodes.BadIndexRangeNoData };
        }
        if (this.type !== NumericRangeType.Empty && newValues.length !== high_index - low_index + 1) {
            return { array: null, statusCode: StatusCodes.BadIndexRangeInvalid };
        }
        const insertInPlace = Array.isArray(arrayToAlter)
            ? insertInPlaceStandardArray
            : arrayToAlter instanceof Buffer
              ? insertInPlaceBuffer
              : insertInPlaceTypedArray;
        return {
            array: insertInPlace(arrayToAlter, low_index, high_index, newValues) as Buffer | [],
            statusCode: StatusCodes.Good
        };
    }
}

function slice<U, T extends ArrayLike<U>>(arr: T, start: number, end: number): T {
    if (start === 0 && end === arr.length) {
        return arr;
    }

    // T is ArrayLike<U>, which only guarantees .length and index access; slicing a
    // TypedArray/Buffer/Array/string each needs a different underlying method, so we
    // duck-type across a wider surface than the ArrayLike<U> constraint describes.
    type SliceableArrayLike = {
        buffer?: unknown;
        subarray?: (start: number, end: number) => unknown;
        slice?: (start: number, end: number) => unknown;
    };
    const arrLike = arr as unknown as SliceableArrayLike;
    let res: unknown;
    if (arrLike.buffer instanceof ArrayBuffer) {
        res = arrLike.subarray?.(start, end);
    } else if (arr instanceof Buffer) {
        res = arr.subarray(start, end);
    } else {
        assert(typeof arrLike.slice === "function");
        assert(arr instanceof Buffer || Array.isArray(arr) || typeof arr === "string");
        res = arrLike.slice?.(start, end);
    }
    if (res instanceof Uint8Array && arr instanceof Buffer) {
        // note in io-js 3.00 onward standard Buffer are implemented differently and
        // provides a buffer member and a subarray method, in fact in io-js 3.0
        // it seems that Buffer acts as a Uint8Array. in this very special case
        // we need to make sure that we end up with a Buffer object and not a Uint8Array.
        res = Buffer.from(res);
    }
    return res as T;
}

/** what set_values operates on: a plain array, a Buffer, or a TypedArray */
export type AlterableArray = Buffer | unknown[] | { [index: number]: unknown; length: number };

export interface ExtractResult<T> {
    array?: T | null;
    statusCode: StatusCode;
    dimensions?: number[];
}

function extract_empty<U, T extends ArrayLike<U>>(array: T, dimensions?: number[] | null): ExtractResult<T> {
    return {
        array: slice(array, 0, array.length),
        dimensions: dimensions ?? undefined,
        statusCode: StatusCodes.Good
    };
}

function extract_single_value<U, T extends ArrayLike<U>>(array: T, index: number): ExtractResult<T> {
    if (index >= array.length) {
        if (typeof array === "string") {
            return { array: "" as unknown as T, statusCode: StatusCodes.BadIndexRangeNoData };
        }
        return { array: null as unknown as T, statusCode: StatusCodes.BadIndexRangeNoData };
    }
    return {
        array: slice(array, index, index + 1),
        statusCode: StatusCodes.Good
    };
}

function extract_array_range<U, T extends ArrayLike<U>>(array: T, low_index: number, high_index: number): ExtractResult<T> {
    assert(Number.isFinite(low_index) && Number.isFinite(high_index));
    assert(low_index >= 0);
    assert(low_index <= high_index);
    if (low_index >= array.length) {
        if (typeof array === "string") {
            return { array: "" as unknown as T, statusCode: StatusCodes.BadIndexRangeNoData };
        }
        return { array: null as unknown as T, statusCode: StatusCodes.BadIndexRangeNoData };
    }
    // clamp high index
    high_index = Math.min(high_index, array.length - 1);

    return {
        array: slice(array, low_index, high_index + 1),
        statusCode: StatusCodes.Good
    };
}

/** a String or a ByteString: a second range can select a part of its characters or bytes */
function isStringOrByteString(value: unknown): value is string | Uint8Array {
    return typeof value === "string" || value instanceof Uint8Array;
}

/** true for a one-dimensional array of Strings or ByteStrings; some elements can be null. A single String is not an array */
function isArrayOfStringsOrByteStrings(array: unknown): boolean {
    return (
        Array.isArray(array) &&
        isStringOrByteString((array as unknown[]).find((element) => element !== null && element !== undefined))
    );
}

function extract_matrix_range<U, T extends ArrayLike<U>>(
    array: T,
    rowRange: number[],
    colRange: number[],
    dimension?: number[] | null
): ExtractResult<T> {
    assert(Array.isArray(rowRange) && Array.isArray(colRange));

    if (array.length === 0) {
        return {
            array: null,
            statusCode: StatusCodes.BadIndexRangeNoData
        };
    }
    if (!dimension && isArrayOfStringsOrByteStrings(array)) {
        // a one-dimensional array of Strings or ByteStrings: the second range selects a part of each element
        const result = extract_array_range(array, rowRange[0], rowRange[1]);
        if (result.array) {
            // the parts go into a new array: extract_array_range gives the source array itself when the range covers all of it
            result.array = Array.from(result.array as ArrayLike<unknown>, (element) =>
                isStringOrByteString(element) ? extract_array_range(element, colRange[0], colRange[1]).array : element
            ) as unknown as T;
        }
        return result;
    }
    if (!dimension) {
        return {
            array: null,
            statusCode: StatusCodes.BadIndexRangeNoData
        };
    }

    assert(dimension, "expecting dimension to know the shape of the matrix represented by the flat array");

    //
    if (dimension.length !== 2) {
        // a range with two parts selects in two dimensions: a matrix with another number of dimensions has no such data
        return {
            array: null,
            statusCode: StatusCodes.BadIndexRangeNoData
        };
    }
    const nbRow = dimension[0];
    const nbCol = dimension[1];

    const rowLow = rowRange[0];
    const colLow = colRange[0];
    if (rowLow >= nbRow || colLow >= nbCol) {
        // no element of the matrix is in the range
        return {
            array: null,
            statusCode: StatusCodes.BadIndexRangeNoData
        };
    }
    // the high indexes stop at the last row and the last column, as for a one-dimensional array
    const rowHigh = Math.min(rowRange[1], nbRow - 1);
    const colHigh = Math.min(colRange[1], nbCol - 1);

    const nbRowDest = rowHigh - rowLow + 1;
    const nbColDest = colHigh - colLow + 1;

    // construct an array of the same type with the appropriate length to
    // store the extracted matrix.
    const arrayConstructor = (array as unknown as { constructor: new (length: number) => Record<number, unknown> }).constructor;
    const tmp = new arrayConstructor(nbColDest * nbRowDest);
    const source = array as unknown as Record<number, unknown>;

    let r = 0;
    for (let row = rowLow; row <= rowHigh; row++) {
        let c = 0;
        for (let col = colLow; col <= colHigh; col++) {
            const srcIndex = row * nbCol + col;
            const destIndex = r * nbColDest + c;
            tmp[destIndex] = source[srcIndex];
            c++;
        }
        r += 1;
    }
    return {
        array: tmp as unknown as T,
        dimensions: [nbRowDest, nbColDest],
        statusCode: StatusCodes.Good
    };
}

function assert_array_or_buffer(array: unknown) {
    assert(Array.isArray(array) || (array as { buffer?: unknown }).buffer instanceof ArrayBuffer || array instanceof Buffer);
}

// The three insertInPlace* helpers below are dispatched dynamically from set_values()
// based on the actual runtime type of arrayToAlter (plain Array vs Buffer vs TypedArray) —
// note set_values' own declared signature (Buffer | []) is already inaccurate about the
// TypedArray case this third branch handles. They share one loose (unknown) signature to
// keep that dynamic dispatch call site simple; each function narrows internally to the
// specific shape it actually operates on.
function insertInPlaceStandardArray(arrayToAlter: unknown, low: number, high: number, newValues: unknown): unknown {
    const arr = arrayToAlter as unknown[];
    const args = ([low, high - low + 1] as unknown[]).concat(newValues as unknown[]);
    arr.splice(...(args as [number, number, ...unknown[]]));
    return arr;
}

function insertInPlaceTypedArray(arrayToAlter: unknown, low: number, high: number, newValues: unknown): unknown {
    const arr = arrayToAlter as {
        length: number;
        constructor: new (values: unknown) => unknown;
        subarray: (start: number, end: number) => { set: (values: unknown) => void };
    };
    if (low === 0 && high === arr.length - 1) {
        return new arr.constructor(newValues);
    }
    assert((newValues as ArrayLike<unknown>).length === high - low + 1);
    arr.subarray(low, high + 1).set(newValues);
    return arr;
}

function insertInPlaceBuffer(bufferToAlter: unknown, low: number, high: number, newValues: unknown): Buffer {
    // insertInPlaceBuffer with buffer is not really possible as existing Buffer cannot be resized
    if (!(bufferToAlter instanceof Buffer)) throw new Error("expecting a buffer");
    const values = newValues as ArrayLike<number>;
    if (low === 0 && high === bufferToAlter.length - 1) {
        return Buffer.from(values as Uint8Array | number[]);
    }
    assert(values.length === high - low + 1);
    for (let i = 0; i < values.length; i++) {
        bufferToAlter[i + low] = values[i];
    }
    return bufferToAlter;
}

function _overlap(l1: number, h1: number, l2: number, h2: number): boolean {
    return Math.max(l1, l2) <= Math.min(h1, h2);
}

export function encodeNumericRange(numericRange: NumericRange, stream: OutputBinaryStream): void {
    assert(numericRange instanceof NumericRange);
    encodeString(numericRange.toEncodeableString(), stream);
}

export function decodeNumericRange(stream: BinaryStream, _value?: NumericRange): NumericRange {
    const str = decodeString(stream);
    // no IndexRange, the case of almost every ReadValueId: what new NumericRange(null) makes, without its checks
    if (str === null) return emptyNumericRange();
    return new NumericRange(str);
}

function emptyNumericRange(): NumericRange {
    const range = Object.create(NumericRange.prototype) as { type: NumericRangeType; value: unknown };
    range.type = NumericRangeType.Empty;
    range.value = "<invalid>";
    return range as unknown as NumericRange;
}

function coerceNumericRange(value: string | NumericRange | null | undefined | number[]): NumericRange {
    if (value instanceof NumericRange) {
        return value;
    }
    if (value === null || value === undefined) {
        return new NumericRange();
    }
    if (value === NUMERIC_RANGE_EMPTY_STRING) {
        return new NumericRange();
    }
    assert(typeof value === "string" || Array.isArray(value));
    return Array.isArray(value) ? new NumericRange(value) : new NumericRange(value);
}

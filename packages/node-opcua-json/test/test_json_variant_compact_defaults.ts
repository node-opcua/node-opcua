/**
 * ==========================================================================
 * Copyright (c) 2021-2026 Sterfive - etienne.rossignon@sterfive.com
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in
 * all copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS
 * OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL
 * THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING
 * FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS
 * IN THE SOFTWARE.
 * ==========================================================================
 */

import { LocalizedText, QualifiedName } from "node-opcua-data-model";
import { DataValue } from "node-opcua-data-value";
import { getMinOPCUADate } from "node-opcua-date-time";
import { ExpandedNodeId, NodeId } from "node-opcua-nodeid";
import { StatusCodes } from "node-opcua-status-code";
import { DataType, Variant, VariantArrayType } from "node-opcua-variant";
import should from "should";

import { opcuaJsonDecodeVariant, opcuaJsonEncodeVariant } from "../source/index.js";
import { JsonEncodingScheme } from "../source/json_encoding_scheme.js";
import { fakeBuilder } from "./helper.js";

// The default (or "empty") value of every scalar built-in type a Variant can hold.
// A Compact encoder may write such a Variant without its Value field ({"UaType":1}):
// the decoder must give the same Variant back.
const defaults: { dataType: DataType; value: unknown }[] = [
    { dataType: DataType.Boolean, value: false },
    { dataType: DataType.SByte, value: 0 },
    { dataType: DataType.Byte, value: 0 },
    { dataType: DataType.Int16, value: 0 },
    { dataType: DataType.UInt16, value: 0 },
    { dataType: DataType.Int32, value: 0 },
    { dataType: DataType.UInt32, value: 0 },
    { dataType: DataType.Int64, value: [0, 0] },
    { dataType: DataType.UInt64, value: [0, 0] },
    { dataType: DataType.Float, value: 0 },
    { dataType: DataType.Double, value: 0 },
    { dataType: DataType.String, value: "" },
    { dataType: DataType.DateTime, value: getMinOPCUADate() },
    { dataType: DataType.Guid, value: "00000000-0000-0000-0000-000000000000" },
    { dataType: DataType.ByteString, value: null },
    { dataType: DataType.XmlElement, value: "" },
    { dataType: DataType.NodeId, value: new NodeId() },
    { dataType: DataType.ExpandedNodeId, value: ExpandedNodeId.fromNodeId(new NodeId()) },
    { dataType: DataType.StatusCode, value: StatusCodes.Good },
    { dataType: DataType.QualifiedName, value: new QualifiedName({}) },
    { dataType: DataType.LocalizedText, value: new LocalizedText({}) },
    { dataType: DataType.DataValue, value: new DataValue({}) },
    { dataType: DataType.Variant, value: new Variant({}) }
];

const scalar = (dataType: DataType, value: unknown) => new Variant({ dataType, arrayType: VariantArrayType.Scalar, value });

describe("JSON Compact Variant: round trip of default scalar values", () => {
    // DateTime is left out: the minimum date is written as 0001-01-01 and read back as such,
    // which is a matter of the DateTime codec, not of the Variant one.
    for (const { dataType, value } of defaults.filter((d) => d.dataType !== DataType.DateTime)) {
        it(`${DataType[dataType]} ${JSON.stringify(value)}`, () => {
            const variant = scalar(dataType, value);
            const json = opcuaJsonEncodeVariant(variant, JsonEncodingScheme.Compact, []);
            // through JSON text, as a peer would receive it
            const pojo = JSON.parse(JSON.stringify(json));
            const decoded = opcuaJsonDecodeVariant(pojo, fakeBuilder, []);
            should(decoded.dataType).eql(dataType);
            should(decoded.value).eql(variant.value);
        });
    }

    // a Variant cannot hold a Variant scalar directly: no default to give
    for (const { dataType, value } of defaults.filter((d) => d.dataType !== DataType.Variant)) {
        it(`${DataType[dataType]}: a Compact Variant without Value decodes to the default`, () => {
            const decoded = opcuaJsonDecodeVariant({ UaType: dataType }, fakeBuilder, []);
            should(decoded.dataType).eql(dataType);
            should(decoded.value).eql(scalar(dataType, value).value);
        });
    }
});

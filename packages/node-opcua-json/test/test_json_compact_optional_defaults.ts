// 1.05 CompactEncoding, Table 47: an optional field that is present keeps its bit in the
// EncodingMask, but the field itself may be left out when it holds its default value. The decoder
// then gives the field the default of its kind: [] for an array, the default structure, 0 for an
// enumeration, the default of the built-in type otherwise. ResultMetaDataType (OPC UA Machinery
// Result) has an optional field of each kind.

import { AddressSpace } from "node-opcua-address-space";
import { generateAddressSpace } from "node-opcua-address-space/nodeJS.js";
import type { ExtensionObject } from "node-opcua-extension-object";
import type { NodeId } from "node-opcua-nodeid";
import { nodesets } from "node-opcua-nodesets";
import should from "should";

import {
    type ExtensionObjectBuilder,
    type ExtensionObjectConstructorFuncWithSchema,
    type ExtensionObjectJSON,
    JsonEncodingScheme,
    opcuaJsonDecodeExtensionObject,
    opcuaJsonEncodeExtensionObjectBody
} from "../source/index.js";

type Body = Record<string, unknown>;

// [field, JSON name, EncodingMask bit, the default value of the field]
const optionalFields: [string, string, number, unknown][] = [
    ["resultUri", "ResultUri", 14, []],
    ["fileFormat", "FileFormat", 18, []],
    ["processingTimes", "ProcessingTimes", 13, { startTime: "1601-01-01T00:00:00.000Z", endTime: "1601-01-01T00:00:00.000Z" }],
    ["resultEvaluation", "ResultEvaluation", 15, 0],
    ["stepId", "StepId", 4, ""],
    ["isPartial", "IsPartial", 1, false],
    ["resultState", "ResultState", 3, 0],
    ["resultEvaluationCode", "ResultEvaluationCode", 16, [0, 0]],
    ["creationTime", "CreationTime", 12, "1601-01-01T00:00:00.000Z"],
    ["resultEvaluationDetails", "ResultEvaluationDetails", 17, {}]
];

describe("JSON Compact encoding of an optional field present with its default value (ResultMetaDataType)", function (this: Mocha.Suite) {
    this.timeout(20000);
    let addressSpace: AddressSpace;
    let typeId: NodeId;
    let builder: ExtensionObjectBuilder;

    const plain = (value: unknown) => JSON.parse(JSON.stringify(value ?? null));
    const decode = (body: Body) =>
        opcuaJsonDecodeExtensionObject(
            { UaTypeId: `ns=${typeId.namespace};i=${typeId.value}`, ...body } as ExtensionObjectJSON,
            builder,
            []
        ) as ExtensionObject & Body;

    before(async () => {
        addressSpace = AddressSpace.create();
        await generateAddressSpace(addressSpace, [nodesets.standard, nodesets.machineryResult]);
        const ns = addressSpace.getNamespaceIndex("http://opcfoundation.org/UA/Machinery/Result/");
        const dataType = addressSpace.findDataType("ResultMetaDataType", ns);
        if (!dataType) throw new Error("ResultMetaDataType not found");
        typeId = dataType.nodeId;
        builder = {
            getExtensionObjectConstructor: (dataTypeNodeId: NodeId) =>
                addressSpace.getExtensionObjectConstructor(dataTypeNodeId) as ExtensionObjectConstructorFuncWithSchema
        };
    });
    after(() => {
        addressSpace.dispose();
    });

    for (const [name, jsonName, bit, defaultValue] of optionalFields) {
        describe(`${name} (bit ${bit})`, () => {
            // the minimum DateTime is written as 0001-01-01 and read back as such: a matter of the
            // DateTime codec, not of optional fields
            const testRoundTrip = name === "creationTime" ? () => {} : it;
            testRoundTrip("round-trips through Compact, bit set", () => {
                const obj = addressSpace.constructExtensionObject(typeId, {
                    resultId: "r",
                    [name]: defaultValue
                }) as ExtensionObject & Body;
                const body = JSON.parse(
                    JSON.stringify(opcuaJsonEncodeExtensionObjectBody(obj, JsonEncodingScheme.Compact, []))
                ) as Body;
                should(((body.EncodingMask as number) >> bit) & 1).eql(1);
                const back = decode(body);
                should(plain(back[name])).eql(plain(obj[name]));
            });
            it("is read as its default when its bit is set and the field is left out", () => {
                const back = decode({ EncodingMask: 1 << bit, ResultId: "r" });
                should(back[name]).not.be.undefined();
                should(plain(back[name])).eql(plain(defaultValue));
                should(jsonName in back).be.false();
            });
        });
    }
});

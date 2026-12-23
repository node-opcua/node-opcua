/**
 * ExpandedNodeId and DataValue values: the NodeSet2 writer used to write empty elements for them.
 */
import { DataValue } from "node-opcua-data-value";
import { ExpandedNodeId, NodeIdType } from "node-opcua-nodeid";
import { StatusCodes } from "node-opcua-status-code";
import { DataType, Variant, VariantArrayType } from "node-opcua-variant";
import should from "should";
import { type AddressSpace, type NodesetRecord, nodesetToImage, recordsToNodeset2XML } from "../dist/api/index.js";
import { makeXmlNodesetRecordReader } from "../dist/api/loader/nodeset_xml_producer.js";
import { type Built, build, exportOf, load, OTHER, plain, readValueOf } from "./nodeset_xml_values_helpers.js";

const expandedOf = (value: ExpandedNodeId) => [value.namespace, value.value, value.namespaceUri || null, value.serverIndex || 0];

const sampleOf = (dataValue: DataValue) => ({
    dataType: DataType[dataValue.value.dataType],
    arrayType: VariantArrayType[dataValue.value.arrayType],
    value: plain(dataValue.value.value),
    statusCode: dataValue.statusCode.name,
    sourceTimestamp: dataValue.sourceTimestamp?.toISOString() ?? null,
    serverTimestamp: dataValue.serverTimestamp?.toISOString() ?? null,
    sourcePicoseconds: dataValue.sourcePicoseconds,
    serverPicoseconds: dataValue.serverPicoseconds
});

const sample = () =>
    new DataValue({
        value: new Variant({ dataType: DataType.Double, value: 2.5 }),
        statusCode: StatusCodes.UncertainInitialValue,
        sourceTimestamp: new Date("2021-02-03T04:05:06.007Z"),
        sourcePicoseconds: 10,
        serverTimestamp: new Date("2022-02-03T04:05:06.008Z"),
        serverPicoseconds: 20
    });
const arraySample = () =>
    new DataValue({
        value: new Variant({ dataType: DataType.String, arrayType: VariantArrayType.Array, value: ["a", "b"] })
    });

describe("NodeSet2 export: ExpandedNodeId and DataValue", function (this: Mocha.Suite) {
    this.timeout(5 * 60 * 1000);

    describe("round trip", () => {
        let built: Built;
        let xml: string;
        let reloaded: AddressSpace;
        let other: number;
        const ids = (ns: number) => [
            new ExpandedNodeId(NodeIdType.NUMERIC, 12, ns, null, 0),
            new ExpandedNodeId(NodeIdType.STRING, "x;y", 0, "urn:remote;a%20b", 0),
            new ExpandedNodeId(NodeIdType.NUMERIC, 13, 0, "urn:remote", 3),
            new ExpandedNodeId(NodeIdType.NUMERIC, 14, 0, null, 2)
        ];
        before(async () => {
            built = await build();
            other = built.addressSpace.getNamespaceIndex(OTHER);
            const expanded = (value: unknown, arrayType = VariantArrayType.Scalar) =>
                new Variant({ dataType: DataType.ExpandedNodeId, arrayType, value });
            const data = (value: unknown, arrayType = VariantArrayType.Scalar) =>
                new Variant({ dataType: DataType.DataValue, arrayType, value });
            // the only reference to the other namespace is this ExpandedNodeId
            built.add("Id", "ExpandedNodeId", expanded(ids(other)[0]));
            built.add("Ids", "ExpandedNodeId", expanded(ids(other), VariantArrayType.Array), 1);
            built.add(
                "Matrix",
                "ExpandedNodeId",
                new Variant({
                    dataType: DataType.ExpandedNodeId,
                    arrayType: VariantArrayType.Matrix,
                    dimensions: [2, 2],
                    value: ids(other)
                }),
                2
            );
            built.add("Sample", "DataValue", data(sample()));
            built.add("Samples", "DataValue", data([sample(), arraySample()], VariantArrayType.Array), 1);
            const references = built.make("References", {
                id: ids(other)[0],
                ids: ids(other),
                sample: sample(),
                samples: [sample(), arraySample()],
                anys: [
                    new Variant({ dataType: DataType.String, value: "s" }),
                    new Variant({ dataType: DataType.ExpandedNodeId, value: ids(other)[0] })
                ],
                after: 42
            });
            built.add(
                "InAStructure",
                built.typeId("References"),
                new Variant({ dataType: DataType.ExtensionObject, value: references })
            );
            built.add("Later", "Int32", new Variant({ dataType: DataType.Int32, value: 5 }));
            xml = exportOf(built);
            reloaded = await load(xml);
        });
        after(() => {
            built.addressSpace.dispose();
            reloaded?.dispose();
        });

        const expectedIds = () => ids(reloaded.getNamespaceIndex(OTHER)).map(expandedOf);

        it("declares the namespace only an ExpandedNodeId refers to, and translates its index", () => {
            should(other).eql(2);
            should(xml).containEql(`<Uri>${OTHER}</Uri>`);
            should(xml).containEql("ns=2;i=12<");
        });

        it("reloads a scalar ExpandedNodeId", () => {
            should(expandedOf(readValueOf(reloaded, "Id").value as ExpandedNodeId)).eql(expectedIds()[0]);
        });

        it("reloads an array and a matrix of ExpandedNodeId", () => {
            should((readValueOf(reloaded, "Ids").value as ExpandedNodeId[]).map(expandedOf)).eql(expectedIds());
            should((readValueOf(reloaded, "Matrix").value as ExpandedNodeId[]).map(expandedOf)).eql(expectedIds());
        });

        it("reloads a scalar DataValue", () => {
            should(sampleOf(readValueOf(reloaded, "Sample").value as DataValue)).eql(sampleOf(sample()));
        });

        it("reloads an array of DataValue", () => {
            should((readValueOf(reloaded, "Samples").value as DataValue[]).map(sampleOf)).eql(
                [sample(), arraySample()].map(sampleOf)
            );
        });

        it("reloads them as fields of a structure", () => {
            const value = readValueOf(reloaded, "InAStructure").value as {
                id: ExpandedNodeId;
                ids: ExpandedNodeId[];
                sample: DataValue;
                samples: DataValue[];
                anys: Variant[];
                after: number;
            };
            should(expandedOf(value.id)).eql(expectedIds()[0]);
            should(value.ids.map(expandedOf)).eql(expectedIds());
            should(sampleOf(value.sample)).eql(sampleOf(sample()));
            should(value.samples.map(sampleOf)).eql([sample(), arraySample()].map(sampleOf));
            should(value.anys.map((a) => DataType[a.dataType])).eql(["String", "ExpandedNodeId"]);
            should(value.after).eql(42);
            should(readValueOf(reloaded, "Later").value).eql(5);
        });

        it("goes through an image and through the record writer unchanged", async () => {
            const bytes = new TextEncoder().encode(xml);
            const image = await load(await nodesetToImage({ name: "values", source: () => [bytes] }));
            try {
                should((readValueOf(image, "Ids").value as ExpandedNodeId[]).map(expandedOf)).eql(expectedIds());
                should((readValueOf(image, "Samples").value as DataValue[]).map(sampleOf)).eql(
                    [sample(), arraySample()].map(sampleOf)
                );
            } finally {
                image.dispose();
            }
            const reader = makeXmlNodesetRecordReader();
            const records: NodesetRecord[] = [...reader.write(xml), ...reader.end()];
            const again = await load(recordsToNodeset2XML(records));
            try {
                should((readValueOf(again, "Ids").value as ExpandedNodeId[]).map(expandedOf)).eql(expectedIds());
                should((readValueOf(again, "Samples").value as DataValue[]).map(sampleOf)).eql(
                    [sample(), arraySample()].map(sampleOf)
                );
            } finally {
                again.dispose();
            }
        });
    });
});

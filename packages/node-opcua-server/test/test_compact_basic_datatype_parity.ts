import type { AddressSpace, CompactAddressSpace } from "node-opcua-address-space";
import { NO_NODE, type StoreVariableView } from "node-opcua-address-space-store";
import { NodeClass } from "node-opcua-data-model";
import { NodeId, NodeIdType, resolveNodeId } from "node-opcua-nodeid";
import { nodesets } from "node-opcua-nodesets";
import { DataType } from "node-opcua-variant";
import should from "should";
import { ServerEngine } from "../dist/server_engine.js";

// [DataType NodeId, name, basic type the projection must give]
const rows: [string, string, DataType][] = [
    ["ns=0;i=1", "Boolean", DataType.Boolean],
    ["ns=0;i=2", "SByte", DataType.SByte],
    ["ns=0;i=3", "Byte", DataType.Byte],
    ["ns=0;i=4", "Int16", DataType.Int16],
    ["ns=0;i=5", "UInt16", DataType.UInt16],
    ["ns=0;i=6", "Int32", DataType.Int32],
    ["ns=0;i=7", "UInt32", DataType.UInt32],
    ["ns=0;i=8", "Int64", DataType.Int64],
    ["ns=0;i=9", "UInt64", DataType.UInt64],
    ["ns=0;i=10", "Float", DataType.Float],
    ["ns=0;i=11", "Double", DataType.Double],
    ["ns=0;i=12", "String", DataType.String],
    ["ns=0;i=13", "DateTime", DataType.DateTime],
    ["ns=0;i=14", "Guid", DataType.Guid],
    ["ns=0;i=15", "ByteString", DataType.ByteString],
    ["ns=0;i=16", "XmlElement", DataType.XmlElement],
    ["ns=0;i=17", "NodeId", DataType.NodeId],
    ["ns=0;i=18", "ExpandedNodeId", DataType.ExpandedNodeId],
    ["ns=0;i=19", "StatusCode", DataType.StatusCode],
    ["ns=0;i=20", "QualifiedName", DataType.QualifiedName],
    ["ns=0;i=21", "LocalizedText", DataType.LocalizedText],
    ["ns=0;i=23", "DataValue", DataType.DataValue],
    ["ns=0;i=25", "DiagnosticInfo", DataType.DiagnosticInfo],
    ["ns=0;i=29", "Enumeration", DataType.Int32],
    ["ns=0;i=852", "ServerState", DataType.Int32],
    ["ns=0;i=290", "Duration", DataType.Double],
    ["ns=0;i=294", "UtcTime", DataType.DateTime],
    ["ns=0;i=22", "Structure", DataType.ExtensionObject],
    ["ns=0;i=338", "BuildInfo", DataType.ExtensionObject],
    ["ns=0;i=24", "BaseDataType", DataType.Variant],
    ["ns=0;i=26", "Number", DataType.Variant],
    ["ns=0;i=27", "Integer", DataType.Variant],
    ["ns=0;i=28", "UInteger", DataType.Variant]
];

describe("getBasicDataType: the compact Variable answers as the node objects do", function () {
    this.timeout(60000);
    let engine: ServerEngine;
    let compact: CompactAddressSpace;
    let ns: number;

    before((done) => {
        engine = new ServerEngine({ applicationUri: "urn:test:compact:basic-datatype" });
        engine.initialize({ nodeset_filename: nodesets.standard, compactAddressSpace: true }, () => {
            compact = engine.compactAddressSpace as CompactAddressSpace;
            ns = engine.registerCompactNamespace("urn:test:compact:basic-datatype");
            done();
        });
    });
    after(async () => {
        await engine.shutdown();
    });

    for (const [dataTypeId, name, expected] of rows) {
        it(`${name} (${dataTypeId}): the node objects and the compact space give ${DataType[expected]}`, () => {
            const addressSpace = engine.addressSpace as AddressSpace;
            // where the node objects resolve a DataType to a concrete built-in type, so does the compact resolver
            const corresponding = addressSpace.findCorrespondingBasicDataType(dataTypeId);
            const index = compact.store.find(resolveNodeId(dataTypeId));
            // a DataType the compact store does not hold would resolve to Any and skip the comparison below
            // in silence, so the row would pass while measuring nothing
            should(index).not.eql(NO_NODE);
            const resolved = compact.dataTypes.resolve(index);
            if (resolved >= 0) should(resolved).eql(corresponding);

            // a Variable of the node objects
            const variable = addressSpace.getOwnNamespace().addVariable({ browseName: `Node_${name}`, dataType: dataTypeId });
            should(variable.getBasicDataType()).eql(expected);

            // a Variable of the compact space
            should(compactAnswer(`Compact_${name}`, dataTypeId)).eql(expected);
        });
    }

    it("a Variable whose DataType is absent answers Null, on both sides", () => {
        const variable = (engine.addressSpace as AddressSpace).getOwnNamespace().addVariable({
            browseName: "Node_NoDataType",
            dataType: NodeId.nullNodeId
        });
        should(variable.getBasicDataType()).eql(DataType.Null);

        // addVariable always names a DataType: a node without one goes straight into the store
        const index = compact.store.addNode({
            nodeId: new NodeId(NodeIdType.STRING, "Compact_NoDataType", ns),
            nodeClass: NodeClass.Variable,
            browseName: "Compact_NoDataType",
            browseNameNamespace: ns
        });
        const view = compact.viewOf(index) as StoreVariableView;
        should(view.getBasicDataType()).eql(DataType.Null);
    });

    function compactAnswer(browseName: string, dataType: string | NodeId): DataType {
        const variable = compact.addVariable({
            nodeId: `ns=${ns};s=${browseName}`,
            browseName,
            organizedBy: compact.findNode("ns=0;i=85") as never,
            dataType: dataType as never
        });
        return variable.getBasicDataType();
    }
});

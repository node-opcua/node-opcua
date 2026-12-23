import { BinaryStream } from "node-opcua-binary-stream";
import {
    DataTypeExtractStrategy,
    type ExtraDataTypeManager,
    getExtraDataTypeManager,
    resolveDynamicExtensionObject
} from "node-opcua-client-dynamic-extension-object";
import { DataTypeIds, VariableIds } from "node-opcua-constants";
import { AttributeIds } from "node-opcua-data-model";
import type { ExtensionObject } from "node-opcua-extension-object";
import { extractAllPossibleFields } from "node-opcua-factory";
import { describeWithLeakDetector as describe } from "node-opcua-leak-detector";
import { type NodeId, resolveNodeId } from "node-opcua-nodeid";
import { nodesets } from "node-opcua-nodesets";
import { StructureDefinition, StructureField } from "node-opcua-types";
import { DataType, Variant, VariantArrayType } from "node-opcua-variant";
import should from "should";
import { AddressSpace, PseudoSession, type UADataType, type UAVariable } from "../dist/api/index.js";
import { generateAddressSpace } from "../distNodeJS/index.js";

/**
 * With DataTypeExtractStrategy.Lazy a structure is extracted when it is first needed. The structure it derives
 * from, and the abstract structures its fields refer to, have to be extracted with it: without its base,
 * RfidScanResult (which derives from the abstract ScanResult) had the field `sighting` and nothing else, and
 * its encoded form was truncated.
 */
describe("DataTypeExtractStrategy.Lazy on structures that derive from another one", function (this: Mocha.Suite) {
    this.timeout(60000);

    let addressSpace: AddressSpace;
    let rfidScanResult: UADataType;
    // derives from RfidScanResult, which is in another namespace
    let stampedScanResult: UADataType;
    // has a field of the abstract type ScanResult, of another namespace
    let scanReport: UADataType;
    // TreeNode has a field of type TreeBranch, and TreeBranch derives from TreeNode
    let treeNode: UADataType;
    let treeBranch: UADataType;

    before(async () => {
        addressSpace = AddressSpace.create();
        await generateAddressSpace(addressSpace, [nodesets.standard, nodesets.di, nodesets.autoId]);
        const nsAutoId = addressSpace.getNamespaceIndex("http://opcfoundation.org/UA/AutoID/");
        rfidScanResult = addressSpace.findDataType("RfidScanResult", nsAutoId)!;
        const scanResult = addressSpace.findDataType("ScanResult", nsAutoId)!;

        const ns = addressSpace.registerNamespace("urn:test:derived-structures");
        stampedScanResult = ns.createDataType({
            browseName: "StampedScanResult",
            isAbstract: false,
            subtypeOf: rfidScanResult,
            partialDefinition: [
                { name: "Operator", dataType: resolveNodeId(DataTypeIds.String), valueRank: -1, description: "" },
                { name: "Shift", dataType: resolveNodeId(DataTypeIds.UInt16), valueRank: -1, isOptional: true, description: "" }
            ]
        } as Parameters<typeof ns.createDataType>[0]);
        scanReport = ns.createDataType({
            browseName: "ScanReport",
            isAbstract: false,
            subtypeOf: "Structure",
            partialDefinition: [
                { name: "Title", dataType: resolveNodeId(DataTypeIds.String), valueRank: -1, description: "" },
                { name: "Best", dataType: scanResult.nodeId, valueRank: -1, allowSubTypes: true, description: "" }
            ]
        } as Parameters<typeof ns.createDataType>[0]);
        treeNode = ns.createDataType({
            browseName: "TreeNode",
            isAbstract: false,
            subtypeOf: "Structure",
            partialDefinition: [{ name: "Label", dataType: resolveNodeId(DataTypeIds.String), valueRank: -1, description: "" }]
        });
        treeBranch = ns.createDataType({
            browseName: "TreeBranch",
            isAbstract: false,
            subtypeOf: treeNode,
            partialDefinition: [{ name: "Color", dataType: resolveNodeId(DataTypeIds.String), valueRank: -1, description: "" }]
        });
        for (const dataType of [stampedScanResult, scanReport, treeNode, treeBranch]) {
            ns.addObject({
                browseName: { name: "Default Binary", namespaceIndex: 0 },
                encodingOf: dataType,
                typeDefinition: "DataTypeEncodingType"
            } as Parameters<typeof ns.addObject>[0]);
        }
    });
    before(() => {
        // what the server does when it starts
        const namespaceArray = addressSpace.findNode(resolveNodeId(VariableIds.Server_NamespaceArray)) as UAVariable;
        namespaceArray.setValueFromSource({
            dataType: DataType.String,
            arrayType: VariantArrayType.Array,
            value: addressSpace.getNamespaceArray().map((n) => n.namespaceUri)
        });
    });
    after(() => {
        addressSpace.dispose();
    });

    const managerOf = async (strategy: DataTypeExtractStrategy): Promise<ExtraDataTypeManager> =>
        await getExtraDataTypeManager(new PseudoSession(addressSpace), strategy);

    async function fieldsOf(strategy: DataTypeExtractStrategy, dataType: NodeId): Promise<string[]> {
        const manager = await managerOf(strategy);
        const info = await manager.getStructureInfoForDataTypeAsync(dataType);
        return extractAllPossibleFields(info.schema);
    }

    function encode(object: ExtensionObject): Buffer {
        const stream = new BinaryStream(Buffer.alloc(object.binaryStoreSize()));
        object.encode(stream);
        return stream.buffer;
    }

    async function encodeWith(
        strategy: DataTypeExtractStrategy,
        dataType: NodeId,
        options: (manager: ExtraDataTypeManager) => Promise<Record<string, unknown>>
    ): Promise<{ buffer: Buffer; reloaded: Record<string, unknown> }> {
        const session = new PseudoSession(addressSpace);
        const manager = await getExtraDataTypeManager(session, strategy);
        const Constructor = await manager.getExtensionObjectConstructorFromDataTypeAsync(dataType);
        const object = new Constructor(await options(manager)) as ExtensionObject;
        const buffer = encode(object);
        const reloaded = new Constructor() as ExtensionObject;
        reloaded.decode(new BinaryStream(buffer));
        encode(reloaded).toString("hex").should.eql(buffer.toString("hex"));
        // as a client does with the values that it reads
        await resolveDynamicExtensionObject(session, new Variant({ dataType: DataType.ExtensionObject, value: reloaded }), manager);
        return { buffer, reloaded: reloaded as unknown as Record<string, unknown> };
    }

    const scan = {
        codeType: "RAW:STRING",
        scanData: { string: "Hello" },
        timestamp: new Date(Date.UTC(2024, 0, 1)),
        sighting: [{ antenna: 1, strength: -50, timestamp: new Date(Date.UTC(2024, 0, 2)), currentPowerLevel: 10 }]
    };

    it("LZD-1 a structure has the fields of its abstract base", async () => {
        const fields = await fieldsOf(DataTypeExtractStrategy.Lazy, rfidScanResult.nodeId);
        fields.should.eql(["codeType", "scanData", "timestamp", "location", "sighting"]);
        fields.should.eql(await fieldsOf(DataTypeExtractStrategy.Auto, rfidScanResult.nodeId));
    });

    it("LZD-2 a structure is encoded as it is after a full extraction", async () => {
        const lazy = await encodeWith(DataTypeExtractStrategy.Lazy, rfidScanResult.nodeId, async () => scan);
        const full = await encodeWith(DataTypeExtractStrategy.Auto, rfidScanResult.nodeId, async () => scan);
        lazy.buffer.toString("hex").should.eql(full.buffer.toString("hex"));
        should(lazy.reloaded.codeType).eql("RAW:STRING");
    });

    it("LZD-3 a structure has the fields of a base of another namespace", async () => {
        const fields = await fieldsOf(DataTypeExtractStrategy.Lazy, stampedScanResult.nodeId);
        fields.should.eql(["codeType", "scanData", "timestamp", "location", "sighting", "operator", "shift"]);

        const { reloaded } = await encodeWith(DataTypeExtractStrategy.Lazy, stampedScanResult.nodeId, async () => ({
            ...scan,
            operator: "Joe",
            shift: 3
        }));
        should(reloaded.codeType).eql("RAW:STRING");
        should((reloaded.sighting as unknown[]).length).eql(1);
        should(reloaded.operator).eql("Joe");
        should(reloaded.shift).eql(3);
        should(reloaded.location).eql(undefined);
    });

    it("LZD-4 a field of an abstract type accepts a structure that derives from it", async () => {
        const { reloaded } = await encodeWith(DataTypeExtractStrategy.Lazy, scanReport.nodeId, async (manager) => {
            const RfidScanResult = await manager.getExtensionObjectConstructorFromDataTypeAsync(rfidScanResult.nodeId);
            return { title: "best of the day", best: new RfidScanResult(scan) };
        });
        should(reloaded.title).eql("best of the day");
        should((reloaded.best as Record<string, unknown>).codeType).eql("RAW:STRING");
    });

    it("LZD-5 a base that refers to a structure derived from it does not block the extraction", async () => {
        // createDataType needs the DataType of a field to exist: the cycle is closed on the definition itself
        const definition = treeNode.getStructureDefinition();
        const branchDefinition = treeBranch.getStructureDefinition();
        const branches = new StructureField({ name: "Branches", dataType: treeBranch.nodeId, valueRank: 1 });
        const [label, color] = branchDefinition.fields as StructureField[];
        const cyclic = new Map([
            [treeNode.nodeId.toString(), new StructureDefinition({ ...definition, fields: [...definition.fields!, branches] })],
            [treeBranch.nodeId.toString(), new StructureDefinition({ ...branchDefinition, fields: [label, branches, color] })]
        ]);

        for (const first of [treeNode, treeBranch]) {
            const session = new PseudoSession(addressSpace);
            const read = session.read.bind(session) as (nodes: unknown) => Promise<unknown>;
            type Result = { value: { value: unknown } };
            type Node = { nodeId: NodeId; attributeId: AttributeIds };
            const patch = (node: Node, result: Result) => {
                const replacement = node.attributeId === AttributeIds.DataTypeDefinition && cyclic.get(node.nodeId.toString());
                if (replacement) {
                    result.value.value = replacement;
                }
            };
            (session as unknown as { read: unknown }).read = async (nodes: Node | Node[]) => {
                const results = await read(nodes);
                if (Array.isArray(nodes)) {
                    nodes.forEach((node, i) => {
                        patch(node, (results as Result[])[i]);
                    });
                } else {
                    patch(nodes, results as Result);
                }
                return results;
            };

            const manager = await getExtraDataTypeManager(session, DataTypeExtractStrategy.Lazy);
            await manager.getStructureInfoForDataTypeAsync(first.nodeId);
            const branch = await manager.getStructureInfoForDataTypeAsync(treeBranch.nodeId);
            extractAllPossibleFields(branch.schema).should.eql(["label", "branches", "color"]);
            const node = await manager.getStructureInfoForDataTypeAsync(treeNode.nodeId);
            extractAllPossibleFields(node.schema).should.eql(["label", "branches"]);
        }
    });

    it("LZD-6 structures of one family can be extracted at the same time", async () => {
        const manager = await managerOf(DataTypeExtractStrategy.Lazy);
        const infos = await Promise.all(
            [stampedScanResult, rfidScanResult, scanReport].map((d) => manager.getStructureInfoForDataTypeAsync(d.nodeId))
        );
        infos.map((info) => extractAllPossibleFields(info.schema).length).should.eql([7, 5, 2]);
    });
});

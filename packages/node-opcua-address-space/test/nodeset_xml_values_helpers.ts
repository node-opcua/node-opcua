/** what the tests of the values of a NodeSet2 export share: types, loading and reading back */
import type { DataValue } from "node-opcua-data-value";
import { NodeId, NodeIdType } from "node-opcua-nodeid";
import { nodesets } from "node-opcua-nodesets";
import type { Variant } from "node-opcua-variant";
import should from "should";
import { AddressSpace, type Namespace } from "../dist/api/index.js";
import { generateAddressSpace } from "../distNodeJS/index.js";

export const URI = "urn:test:xml:values";
export const OTHER = "urn:test:xml:other";
const FIRST = "urn:test:xml:first";
export const EXTRA = "urn:test:xml:extra";

// name, data type id, encoding id, fields
export const structures: [string, number, number, string][] = [
    ["Inner", 1000, 1100, `<Field Name="Name" DataType="i=12"/><Field Name="Amount" DataType="i=6"/>`],
    ["Holder", 1001, 1101, `<Field Name="Any" DataType="i=24"/><Field Name="After" DataType="i=6"/>`],
    [
        "References",
        1002,
        1102,
        `<Field Name="Id" DataType="i=18"/><Field Name="Ids" DataType="i=18" ValueRank="1"/><Field Name="Sample" DataType="i=23"/><Field Name="Samples" DataType="i=23" ValueRank="1"/><Field Name="Anys" DataType="i=24" ValueRank="1"/><Field Name="After" DataType="i=6"/>`
    ],
    [
        "BuiltIns",
        1003,
        1103,
        `<Field Name="Xml" DataType="i=16"/><Field Name="Xmls" DataType="i=16" ValueRank="1"/><Field Name="Node" DataType="i=17"/><Field Name="Nodes" DataType="i=17" ValueRank="1"/><Field Name="Qualified" DataType="i=20"/><Field Name="Signed" DataType="i=8"/><Field Name="Unsigned" DataType="i=9"/><Field Name="Status" DataType="i=19"/><Field Name="Diagnostic" DataType="i=25"/><Field Name="After" DataType="i=6"/>`
    ],
    [
        "Grids",
        1004,
        1104,
        `<Field Name="Fixed" DataType="i=6" ValueRank="2" ArrayDimensions="2,3"/><Field Name="Open" DataType="i=11" ValueRank="2" ArrayDimensions="0,2"/><Field Name="Unknown" DataType="i=6" ValueRank="2"/><Field Name="Inners" DataType="ns=1;i=1000" ValueRank="2" ArrayDimensions="1,2"/><Field Name="After" DataType="i=6"/>`
    ],
    [
        "Ranks",
        1005,
        1105,
        `<Field Name="OneOrMore" DataType="i=6" ValueRank="0"/><Field Name="Any" DataType="i=6" ValueRank="-2"/><Field Name="ScalarOrOne" DataType="i=6" ValueRank="-3"/><Field Name="After" DataType="i=6"/>`
    ]
];

type Structures = [string, number, number, string][];
const documentOf = (uri: string, types: Structures) => `<?xml version="1.0" encoding="utf-8"?>
<UANodeSet xmlns="http://opcfoundation.org/UA/2011/03/UANodeSet.xsd">
<NamespaceUris><Uri>${uri}</Uri></NamespaceUris>
<Models><Model ModelUri="${uri}" Version="1.0.0" PublicationDate="2020-01-01T00:00:00Z"><RequiredModel ModelUri="http://opcfoundation.org/UA/"/></Model></Models>
${types
    .map(
        ([name, dataType, encoding, fields]) =>
            `<UADataType NodeId="ns=1;i=${dataType}" BrowseName="1:${name}"><DisplayName>${name}</DisplayName><References><Reference ReferenceType="i=45" IsForward="false">i=22</Reference><Reference ReferenceType="i=38">ns=1;i=${encoding}</Reference></References><Definition Name="1:${name}">${fields}</Definition></UADataType>
<UAObject NodeId="ns=1;i=${encoding}" BrowseName="Default XML" SymbolicName="DefaultXml"><DisplayName>Default XML</DisplayName><References><Reference ReferenceType="i=38" IsForward="false">ns=1;i=${dataType}</Reference><Reference ReferenceType="i=40">i=76</Reference></References></UAObject>`
    )
    .join("\n")}
</UANodeSet>`;
export const typesDocument = documentOf(URI, structures);
/** a structure of a namespace that nothing but a held value refers to */
export const extraDocument = documentOf(EXTRA, [["Extra", 2000, 2100, `<Field Name="Name" DataType="i=12"/>`]]);

const inline = (name: string, document: string | Uint8Array) => ({
    name,
    source: () => [typeof document === "string" ? new TextEncoder().encode(document) : document]
});

/** an address space with the standard model, two namespaces ahead of the one under test, then `documents` */
export async function load(...documents: (string | Uint8Array)[]): Promise<AddressSpace> {
    const addressSpace = AddressSpace.create();
    await generateAddressSpace(addressSpace, [nodesets.standard], { imageStore: false });
    addressSpace.registerNamespace(FIRST);
    addressSpace.registerNamespace(OTHER);
    for (const [index, document] of documents.entries()) {
        await generateAddressSpace(addressSpace, [inline(`values${index}.xml`, document)], { imageStore: false });
    }
    return addressSpace;
}

export interface Built {
    addressSpace: AddressSpace;
    namespace: Namespace;
    typeId(name: string): NodeId;
    make(name: string, options: Record<string, unknown>): object;
    add(browseName: string, dataType: NodeId | string, value: Variant, valueRank?: number): void;
}

export async function build(...extra: string[]): Promise<Built> {
    const addressSpace = await load(...extra, typesDocument);
    const namespace = addressSpace.getNamespace(URI) as Namespace;
    const typeId = (name: string) => {
        const structure = structures.find((s) => s[0] === name);
        return new NodeId(NodeIdType.NUMERIC, structure![1], namespace.index);
    };
    return {
        addressSpace,
        namespace,
        typeId,
        make: (name, options) => addressSpace.constructExtensionObject(addressSpace.findDataType(typeId(name))!, options),
        add(browseName, dataType, value, valueRank = -1) {
            const variable = namespace.addVariable({
                browseName,
                nodeId: `s=${browseName}`,
                organizedBy: addressSpace.rootFolder.objects,
                dataType,
                valueRank
            });
            variable.setValueFromSource(value);
        }
    };
}

export const exportOf = (built: Built): string => built.namespace.toNodeset2XML();

/** every element of the document whose name starts with UA, with its depth: the root is depth 1 */
export function nodeDepths(xml: string): number[] {
    const depths: number[] = [];
    let depth = 0;
    for (const match of xml.replace(/<!--[\s\S]*?-->/g, "").matchAll(/<(\/?)([A-Za-z_][\w:.-]*)(?:"[^"]*"|[^">])*?(\/?)>/g)) {
        const [, closing, name, selfClosing] = match;
        if (closing) {
            depth--;
            continue;
        }
        if (name.startsWith("UA") && name !== "UANodeSet") depths.push(depth + 1);
        if (!selfClosing) depth++;
    }
    should(depth).eql(0);
    return depths;
}

export const readValueOf = (addressSpace: AddressSpace, browseName: string): Variant => {
    const node = addressSpace.getNamespace(URI).findNode(`ns=${addressSpace.getNamespaceIndex(URI)};s=${browseName}`);
    should.exist(node, `node ${browseName}`);
    return (node as unknown as { readValue(): DataValue }).readValue().value;
};

/** what a test compares: class instances reduced to their data */
export const plain = (value: unknown): unknown => JSON.parse(JSON.stringify(value));

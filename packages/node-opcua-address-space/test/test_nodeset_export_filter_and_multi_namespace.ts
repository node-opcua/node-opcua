/**
 * Exporting a subset of a namespace (an export filter) and exporting several namespaces into one
 * NodeSet2 document.
 */
import type { NodesetExportFilter } from "node-opcua-address-space-base";
import { NodeClass, QualifiedName } from "node-opcua-data-model";
import type { NodeId } from "node-opcua-nodeid";
import { nodesets } from "node-opcua-nodesets";
import should from "should";
import {
    AddressSpace,
    type BaseNode,
    type NamespaceImpl,
    NodesetExportError,
    type NodesetHeaderRecord,
    type NodesetNodeRecord,
    namespacesToNodeset2XML,
    namespacesToRecords,
    recordsToNodeset2XML,
    type UAObject,
    type UAReference,
    xmlNodesetRecords
} from "../dist/api/index.js";
import { generateAddressSpace } from "../distNodeJS/index.js";

const URI_A = "urn:test:export:a";
const URI_B = "urn:test:export:b";
const DI = "http://opcfoundation.org/UA/DI/";

const aliases = `<Aliases>
    <Alias Alias="Int32">i=6</Alias>
    <Alias Alias="Double">i=11</Alias>
    <Alias Alias="Organizes">i=35</Alias>
    <Alias Alias="HasProperty">i=46</Alias>
    <Alias Alias="HasComponent">i=47</Alias>
    <Alias Alias="HasTypeDefinition">i=40</Alias>
    <Alias Alias="HasSubtype">i=45</Alias>
  </Aliases>`;

const required = `<RequiredModel ModelUri="http://opcfoundation.org/UA/" Version="1.05.03" PublicationDate="2023-12-15T00:00:00Z"/>`;

/** an own namespace: a type, instances, a custom non hierarchical reference type and a subtree called Skip */
const nodesetA = `<?xml version="1.0" encoding="utf-8"?>
<UANodeSet xmlns="http://opcfoundation.org/UA/2011/03/UANodeSet.xsd">
  <NamespaceUris><Uri>${URI_A}</Uri></NamespaceUris>
  <Models><Model ModelUri="${URI_A}" Version="1.0.0" PublicationDate="2026-01-01T00:00:00Z">${required}</Model></Models>
  ${aliases}
  <UAReferenceType NodeId="ns=1;i=1200" BrowseName="1:RefersTo">
    <DisplayName>RefersTo</DisplayName>
    <References><Reference ReferenceType="HasSubtype" IsForward="false">i=32</Reference></References>
    <InverseName>ReferredBy</InverseName>
  </UAReferenceType>
  <UAObjectType NodeId="ns=1;i=1000" BrowseName="1:FooType">
    <DisplayName>FooType</DisplayName>
    <References><Reference ReferenceType="HasSubtype" IsForward="false">i=58</Reference></References>
  </UAObjectType>
  <UAVariable NodeId="ns=1;i=1001" BrowseName="1:Bar" ParentNodeId="ns=1;i=1000" DataType="Int32">
    <DisplayName>Bar</DisplayName>
    <References>
      <Reference ReferenceType="HasComponent" IsForward="false">ns=1;i=1000</Reference>
      <Reference ReferenceType="HasTypeDefinition">i=63</Reference>
    </References>
  </UAVariable>
  <UAVariable NodeId="ns=1;i=1002" BrowseName="1:Baz" ParentNodeId="ns=1;i=1000" DataType="Int32">
    <DisplayName>Baz</DisplayName>
    <References>
      <Reference ReferenceType="HasProperty" IsForward="false">ns=1;i=1000</Reference>
      <Reference ReferenceType="HasTypeDefinition">i=68</Reference>
    </References>
  </UAVariable>
  <UAObject NodeId="ns=1;i=2000" BrowseName="1:Things">
    <DisplayName>Things</DisplayName>
    <References>
      <Reference ReferenceType="Organizes" IsForward="false">i=85</Reference>
      <Reference ReferenceType="HasTypeDefinition">i=61</Reference>
    </References>
  </UAObject>
  <UAObject NodeId="ns=1;i=2001" BrowseName="1:Foo1">
    <DisplayName>Foo1</DisplayName>
    <References>
      <Reference ReferenceType="Organizes" IsForward="false">ns=1;i=2000</Reference>
      <Reference ReferenceType="HasTypeDefinition">ns=1;i=1000</Reference>
      <Reference ReferenceType="ns=1;i=1200">ns=1;i=2100</Reference>
      <Reference ReferenceType="ns=1;i=1200">ns=1;i=2000</Reference>
    </References>
  </UAObject>
  <UAVariable NodeId="ns=1;i=2002" BrowseName="1:Counter" ParentNodeId="ns=1;i=2001" DataType="Int32">
    <DisplayName>Counter</DisplayName>
    <References>
      <Reference ReferenceType="HasComponent" IsForward="false">ns=1;i=2001</Reference>
      <Reference ReferenceType="HasTypeDefinition">i=63</Reference>
    </References>
  </UAVariable>
  <UAObject NodeId="ns=1;i=2100" BrowseName="1:Skip">
    <DisplayName>Skip</DisplayName>
    <References>
      <Reference ReferenceType="Organizes" IsForward="false">ns=1;i=2000</Reference>
      <Reference ReferenceType="HasTypeDefinition">i=61</Reference>
    </References>
  </UAObject>
  <UAVariable NodeId="ns=1;i=2101" BrowseName="1:SkipChild" ParentNodeId="ns=1;i=2100" DataType="Double">
    <DisplayName>SkipChild</DisplayName>
    <References>
      <Reference ReferenceType="HasComponent" IsForward="false">ns=1;i=2100</Reference>
      <Reference ReferenceType="HasTypeDefinition">i=63</Reference>
    </References>
  </UAVariable>
</UANodeSet>`;

/**
 * two small namespaces, the second one built on the first, where a node of the second has a
 * component of the first: the reference is declared by both ends when each is exported alone
 */
const URI_P = "urn:test:export:p";
const URI_Q = "urn:test:export:q";
const nodesetP = `<?xml version="1.0" encoding="utf-8"?>
<UANodeSet xmlns="http://opcfoundation.org/UA/2011/03/UANodeSet.xsd">
  <NamespaceUris><Uri>${URI_P}</Uri></NamespaceUris>
  <Models><Model ModelUri="${URI_P}" Version="1.0.0" PublicationDate="2026-01-01T00:00:00Z">${required}</Model></Models>
  ${aliases}
  <UAObject NodeId="ns=1;i=10" BrowseName="1:PChild">
    <DisplayName>PChild</DisplayName>
    <References><Reference ReferenceType="HasTypeDefinition">i=61</Reference></References>
  </UAObject>
</UANodeSet>`;
const nodesetQ = `<?xml version="1.0" encoding="utf-8"?>
<UANodeSet xmlns="http://opcfoundation.org/UA/2011/03/UANodeSet.xsd">
  <NamespaceUris><Uri>${URI_Q}</Uri><Uri>${URI_P}</Uri></NamespaceUris>
  <Models><Model ModelUri="${URI_Q}" Version="1.0.0" PublicationDate="2026-02-01T00:00:00Z">${required}
    <RequiredModel ModelUri="${URI_P}" Version="1.0.0" PublicationDate="2026-01-01T00:00:00Z"/></Model></Models>
  ${aliases}
  <UAObject NodeId="ns=1;i=20" BrowseName="1:QParent">
    <DisplayName>QParent</DisplayName>
    <References>
      <Reference ReferenceType="Organizes" IsForward="false">i=85</Reference>
      <Reference ReferenceType="HasComponent">ns=2;i=10</Reference>
      <Reference ReferenceType="HasTypeDefinition">i=61</Reference>
    </References>
  </UAObject>
</UANodeSet>`;

/** a second namespace, built on the first: an instance of its type, and parents in both directions */
const nodesetB = `<?xml version="1.0" encoding="utf-8"?>
<UANodeSet xmlns="http://opcfoundation.org/UA/2011/03/UANodeSet.xsd">
  <NamespaceUris><Uri>${URI_B}</Uri><Uri>${URI_A}</Uri></NamespaceUris>
  <Models><Model ModelUri="${URI_B}" Version="1.0.0" PublicationDate="2026-02-01T00:00:00Z">${required}
    <RequiredModel ModelUri="${URI_A}" Version="1.0.0" PublicationDate="2026-01-01T00:00:00Z"/></Model></Models>
  ${aliases}
  <UAObject NodeId="ns=1;i=3000" BrowseName="1:BObj">
    <DisplayName>BObj</DisplayName>
    <References>
      <Reference ReferenceType="Organizes" IsForward="false">i=85</Reference>
      <Reference ReferenceType="HasComponent" IsForward="false">ns=2;i=2001</Reference>
      <Reference ReferenceType="HasTypeDefinition">ns=2;i=1000</Reference>
    </References>
  </UAObject>
  <UAVariable NodeId="ns=1;i=3001" BrowseName="1:BVar" ParentNodeId="ns=1;i=3000" DataType="Int32">
    <DisplayName>BVar</DisplayName>
    <References>
      <Reference ReferenceType="HasComponent" IsForward="false">ns=1;i=3000</Reference>
      <Reference ReferenceType="HasTypeDefinition">i=63</Reference>
    </References>
  </UAVariable>
</UANodeSet>`;

/** a NodeSet2 document held in memory, as a source the loader reads */
const inline = (name: string, xml: string) => ({ name, source: () => [new TextEncoder().encode(xml)] });

async function loadAll(): Promise<AddressSpace> {
    const addressSpace = AddressSpace.create();
    await generateAddressSpace(
        addressSpace,
        [nodesets.standard, nodesets.di, inline("a.xml", nodesetA), inline("b.xml", nodesetB)],
        { imageStore: false }
    );
    return addressSpace;
}

const namespaceOf = (addressSpace: AddressSpace, uri: string): NamespaceImpl => {
    const namespace = addressSpace.getNamespace(uri);
    if (!namespace) throw new Error(`no namespace ${uri}`);
    return namespace as unknown as NamespaceImpl;
};

/** the identifiers of the nodes a namespace holds */
const idsOf = (addressSpace: AddressSpace, uri: string): string[] =>
    [...namespaceOf(addressSpace, uri).nodeIterator()].map((n) => n.nodeId.value.toString()).sort();

const find = (addressSpace: AddressSpace, uri: string, identifier: number): BaseNode => {
    const node = addressSpace.findNode(`ns=${namespaceOf(addressSpace, uri).index};i=${identifier}`);
    if (!node) throw new Error(`no node ${uri} ${identifier}`);
    return node;
};

const isStandardReference = (r: { referenceType: { namespace: number; value: unknown } }, identifier: number): boolean =>
    r.referenceType.namespace === 0 && r.referenceType.value === identifier;

const nodeKey = (node: BaseNode) => node.nodeId.toString();

/** the number of references of `from` of the given direction that reach `to` */
const countReferences = (from: BaseNode, to: BaseNode, isForward: boolean, referenceType: string): number =>
    from
        .allReferences()
        .filter(
            (r) =>
                r.isForward === isForward &&
                r.nodeId.toString() === nodeKey(to) &&
                (from.addressSpace.findNode(r.referenceType) as BaseNode | null)?.browseName.name === referenceType
        ).length;

async function reload(xml: string, withStandard = true): Promise<AddressSpace> {
    const addressSpace = AddressSpace.create();
    await generateAddressSpace(
        addressSpace,
        withStandard ? [nodesets.standard, inline("export.xml", xml)] : [inline("export.xml", xml)],
        { imageStore: false }
    );
    return addressSpace;
}

/** the nodes of the document, as the loader reads them; ids are the document's */
async function recordsOf(xml: string): Promise<{ header: NodesetHeaderRecord; nodes: NodesetNodeRecord[] }> {
    let header: NodesetHeaderRecord | undefined;
    const nodes: NodesetNodeRecord[] = [];
    for await (const record of xmlNodesetRecords([xml])) {
        if (record.kind === "header") header = record;
        else if (record.kind === "node") nodes.push(record as NodesetNodeRecord);
    }
    if (!header) throw new Error("no header");
    return { header, nodes };
}

describe("exporting a subset of a namespace, and several namespaces in one document", function (this: Mocha.Suite) {
    this.timeout(5 * 60 * 1000);

    let addressSpace: AddressSpace;
    before(async () => {
        addressSpace = await loadAll();
    });
    after(() => addressSpace.dispose());

    describe("without a filter", () => {
        for (const uri of [DI, URI_A, URI_B]) {
            it(`1. no options and {} give the same document for ${uri}`, () => {
                const namespace = namespaceOf(addressSpace, uri);
                const plain = namespace.toNodeset2XML();
                should(namespace.toNodeset2XML({})).eql(plain);
                should(namespace.toNodeset2XML({ filter: {} })).eql(plain);
                const records = [...namespace.toNodesetRecords()];
                should(recordsToNodeset2XML([...namespace.toNodesetRecords({})])).eql(recordsToNodeset2XML(records));
            });

            it(`6. namespacesToNodeset2XML([ns]) equals ns.toNodeset2XML() for ${uri}`, () => {
                const namespace = namespaceOf(addressSpace, uri);
                should(namespacesToNodeset2XML([namespace])).eql(namespace.toNodeset2XML());
            });
        }
    });

    describe("2. a filter on one namespace", () => {
        // the subtree is left out by rejecting each of its nodes: a verdict concerns one node only
        const rejectSkip: NodesetExportFilter = { node: (node) => !["Skip", "SkipChild"].includes(node.browseName.name as string) };
        let xml: string;
        let reloaded: AddressSpace;
        before(async () => {
            xml = namespaceOf(addressSpace, URI_A).toNodeset2XML({ filter: rejectSkip });
            reloaded = await reload(xml);
        });
        after(() => reloaded.dispose());

        it("does not write the rejected node, nor its aggregates", () => {
            should(idsOf(reloaded, URI_A)).eql(["1000", "1001", "1002", "1200", "2000", "2001", "2002"]);
        });

        it("does not write the references to the rejected node, keeps the others", () => {
            const foo1 = find(reloaded, URI_A, 2001);
            const things = find(reloaded, URI_A, 2000);
            const refersTo = (to: BaseNode) => countReferences(foo1, to, true, "RefersTo");
            should(refersTo(things)).eql(1);
            should(foo1.allReferences().filter((r) => r.nodeId.value === 2100).length).eql(0);
            should(things.allReferences().filter((r) => r.nodeId.value === 2100).length).eql(0);
        });

        it("keeps the references to a namespace this export does not write", () => {
            const things = find(reloaded, URI_A, 2000);
            should(countReferences(things, reloaded.rootFolder.objects, false, "Organizes")).eql(1);
            const foo1 = find(reloaded, URI_A, 2001);
            should((foo1 as UAObject).typeDefinitionObj.nodeId.toString()).eql(find(reloaded, URI_A, 1000).nodeId.toString());
        });

        it("writes no alias only because of a rejected node", () => {
            should(namespaceOf(addressSpace, URI_A).toNodeset2XML()).containEql('<Alias Alias="Double">');
            should(xml).not.containEql('<Alias Alias="Double">');
            should(xml).containEql('<Alias Alias="Int32">');
        });

        it("rejects a node that the walk reaches through its type", () => {
            // FooType is the type definition of Foo1: rejecting it leaves Foo1 without the reference
            const xmlNoType = namespaceOf(addressSpace, URI_A).toNodeset2XML({
                filter: { node: (node) => !["FooType", "Bar", "Baz"].includes(node.browseName.name as string) }
            });
            should(xmlNoType).not.containEql("FooType");
            should(xmlNoType).not.containEql('BrowseName="1:Bar"');
            should(xmlNoType).containEql('BrowseName="1:Foo1"');
        });
    });

    describe("2b. the verdict concerns one node", () => {
        it("keeps a child that another parent still aggregates, with the reference to that parent only", async () => {
            const space = AddressSpace.create();
            let reloaded: AddressSpace | undefined;
            try {
                await generateAddressSpace(space, [nodesets.standard], { imageStore: false });
                const ns = space.registerNamespace("urn:test:export:shared");
                const parentX = ns.addObject({ browseName: "ParentX", organizedBy: space.rootFolder.objects });
                const parentY = ns.addObject({ browseName: "ParentY", organizedBy: space.rootFolder.objects });
                const child = ns.addObject({ browseName: "Child", componentOf: parentX });
                parentY.addReference({ referenceType: "HasComponent", nodeId: child.nodeId });
                const xml = ns.toNodeset2XML({ filter: { node: (node) => node.browseName.name !== "ParentX" } });
                reloaded = await reload(xml);
                const names = [...namespaceOf(reloaded, "urn:test:export:shared").nodeIterator()]
                    .map((n) => n.browseName.name)
                    .sort();
                should(names).eql(["Child", "ParentY"]);
                const y = [...namespaceOf(reloaded, "urn:test:export:shared").nodeIterator()].find(
                    (n) => n.browseName.name === "ParentY"
                );
                const c = [...namespaceOf(reloaded, "urn:test:export:shared").nodeIterator()].find(
                    (n) => n.browseName.name === "Child"
                );
                should(countReferences(y as BaseNode, c as BaseNode, true, "HasComponent")).eql(1);
                const parents = (c as BaseNode)
                    .allReferences()
                    .filter((r) => !r.isForward && r.referenceType.namespace === 0 && r.referenceType.value === 47);
                should(parents.map((r) => r.nodeId.toString())).eql([(y as BaseNode).nodeId.toString()]);
            } finally {
                reloaded?.dispose();
                space.dispose();
            }
        });
    });

    describe("2c. the header describes what is written", () => {
        const URI_C = "urn:test:export:c";
        const nodesetC = `<?xml version="1.0" encoding="utf-8"?>
<UANodeSet xmlns="http://opcfoundation.org/UA/2011/03/UANodeSet.xsd">
  <NamespaceUris><Uri>${URI_C}</Uri><Uri>${DI}</Uri></NamespaceUris>
  <Models><Model ModelUri="${URI_C}" Version="1.0.0" PublicationDate="2026-01-01T00:00:00Z">${required}
    <RequiredModel ModelUri="${DI}" Version="1.0.0" PublicationDate="2020-01-01T00:00:00Z"/></Model></Models>
  ${aliases}
  <UAObject NodeId="ns=1;i=1" BrowseName="1:Plain">
    <DisplayName>Plain</DisplayName>
    <References>
      <Reference ReferenceType="Organizes" IsForward="false">i=85</Reference>
      <Reference ReferenceType="HasTypeDefinition">i=61</Reference>
    </References>
  </UAObject>
  <UAObject NodeId="ns=1;i=2" BrowseName="1:Device1">
    <DisplayName>Device1</DisplayName>
    <References>
      <Reference ReferenceType="Organizes" IsForward="false">i=85</Reference>
      <Reference ReferenceType="HasTypeDefinition">ns=2;i=1002</Reference>
    </References>
  </UAObject>
</UANodeSet>`;

        it("declares no model that nothing written uses, and loads with the UA namespace only", async () => {
            const space = AddressSpace.create();
            let reloaded: AddressSpace | undefined;
            try {
                await generateAddressSpace(space, [nodesets.standard, nodesets.di, inline("c.xml", nodesetC)], {
                    imageStore: false
                });
                const c = namespaceOf(space, URI_C);
                should(c.toNodeset2XML()).containEql(DI);
                const xml = c.toNodeset2XML({ filter: { node: (node) => node.browseName.name !== "Device1" } });
                should(xml).not.containEql(DI);
                const { header } = await recordsOf(xml);
                should(header.namespaceUris).eql([URI_C]);
                should(header.models.map((m) => m.modelUri)).eql([URI_C]);
                should(header.models[0].requiredModels.map((m) => m.modelUri)).eql(["http://opcfoundation.org/UA/"]);
                reloaded = await reload(xml);
                should(idsOf(reloaded, URI_C)).eql(["1"]);
                // the same holds for the records
                const records = namespacesToRecords([c], { filter: { node: (node) => node.browseName.name !== "Device1" } });
                const head = records[0] as NodesetHeaderRecord;
                should(head.namespaceUris).eql([URI_C]);
            } finally {
                reloaded?.dispose();
                space.dispose();
            }
        });

        it("gives no model and no table entry to a namespace that is entirely rejected", async () => {
            const a = namespaceOf(addressSpace, URI_A);
            const b = namespaceOf(addressSpace, URI_B);
            const filter: NodesetExportFilter = { node: (node) => node.nodeId.namespace !== b.index };
            const xml = namespacesToNodeset2XML([a, b], { filter });
            const { header } = await recordsOf(xml);
            should(header.namespaceUris).eql([URI_A]);
            should(header.models.map((m) => m.modelUri)).eql([URI_A]);
            should(xml).not.containEql(URI_B);
            const reloaded = await reload(xml);
            try {
                should(idsOf(reloaded, URI_A)).eql(idsOf(addressSpace, URI_A));
            } finally {
                reloaded.dispose();
            }
            const records = namespacesToRecords([a, b], { filter });
            should((records[0] as NodesetHeaderRecord).models.length).eql(1);
        });
    });

    describe("3. filter.reference", () => {
        it("drops the reference it names and no other", async () => {
            const filter: NodesetExportFilter = {
                reference: (node: BaseNode, reference: UAReference) =>
                    !(node.browseName.name === "Foo1" && reference.isForward && reference.nodeId.value === 2000)
            };
            const xml = namespaceOf(addressSpace, URI_A).toNodeset2XML({ filter });
            const reloaded = await reload(xml);
            try {
                const foo1 = find(reloaded, URI_A, 2001);
                should(countReferences(foo1, find(reloaded, URI_A, 2000), true, "RefersTo")).eql(0);
                should(countReferences(foo1, find(reloaded, URI_A, 2100), true, "RefersTo")).eql(1);
                should(idsOf(reloaded, URI_A)).eql(idsOf(addressSpace, URI_A));
            } finally {
                reloaded.dispose();
            }
        });

        it("applies to the records too", () => {
            const records = namespacesToRecords([namespaceOf(addressSpace, URI_A)], {
                filter: { reference: (_node, reference) => reference.nodeId.value !== 2000 }
            });
            const foo1 = records.find((r) => r.kind === "node" && r.nodeId.value === 2001) as NodesetNodeRecord;
            should(foo1.references.some((r) => r.nodeId.value === 2000)).eql(false);
            should(foo1.references.some((r) => r.nodeId.value === 2100)).eql(true);
        });
    });

    describe("4. several namespaces in one document", () => {
        let xml: string;
        let reloaded: AddressSpace;
        before(async () => {
            xml = namespacesToNodeset2XML([namespaceOf(addressSpace, URI_A), namespaceOf(addressSpace, URI_B)]);
            reloaded = await reload(xml);
        });
        after(() => reloaded.dispose());

        it("has one header: one table, one model per namespace", async () => {
            const { header } = await recordsOf(xml);
            should(header.namespaceUris).eql([URI_A, URI_B]);
            should(header.models.map((m) => m.modelUri)).eql([URI_A, URI_B]);
            should(header.models[1].requiredModels.map((m) => m.modelUri)).eql(["http://opcfoundation.org/UA/", URI_A]);
            should(header.models[0].requiredModels.map((m) => m.modelUri)).eql(["http://opcfoundation.org/UA/"]);
            should(header.models[0].version).eql("1.0.0");
        });

        it("loads alone, with the standard nodeset, and holds every node of both namespaces", () => {
            should(idsOf(reloaded, URI_A)).eql(idsOf(addressSpace, URI_A));
            should(idsOf(reloaded, URI_B)).eql(idsOf(addressSpace, URI_B));
        });

        it("writes a reference between the two namespaces once, in each direction after a reload", async () => {
            const foo1 = find(reloaded, URI_A, 2001);
            const bObj = find(reloaded, URI_B, 3000);
            // A (ns1) HasComponent B (ns2), and B (ns2) HasComponent A (ns1)
            should(countReferences(foo1, bObj, true, "HasComponent")).eql(1);
            should(countReferences(bObj, foo1, false, "HasComponent")).eql(1);

            // in the document itself: one declaration for each pair, on one side or the other
            const { nodes } = await recordsOf(xml);
            const declared = (from: number, to: number) => {
                let n = 0;
                for (const node of nodes) {
                    for (const r of node.references) {
                        if (!isStandardReference(r, 47)) continue;
                        const a = r.isForward ? node.nodeId : r.nodeId;
                        const b = r.isForward ? r.nodeId : node.nodeId;
                        if (a.value === from && b.value === to) n++;
                    }
                }
                return n;
            };
            should(declared(2001, 3000)).eql(1);
            should(declared(2002, 3001)).eql(0);
        });

        it("matches two exports of one namespace each, loaded together", async () => {
            const both = AddressSpace.create();
            try {
                await generateAddressSpace(
                    both,
                    [
                        nodesets.standard,
                        inline("a.xml", namespaceOf(addressSpace, URI_A).toNodeset2XML()),
                        inline("b.xml", namespaceOf(addressSpace, URI_B).toNodeset2XML())
                    ],
                    { imageStore: false }
                );
                should(idsOf(reloaded, URI_A)).eql(idsOf(both, URI_A));
                should(idsOf(reloaded, URI_B)).eql(idsOf(both, URI_B));
                const count = (space: AddressSpace) => [
                    countReferences(find(space, URI_A, 2001), find(space, URI_B, 3000), true, "HasComponent"),
                    countReferences(find(space, URI_B, 3000), find(space, URI_B, 3001), true, "HasComponent")
                ];
                should(count(reloaded)).eql(count(both));
            } finally {
                both.dispose();
            }
        });

        it("writes a reference that both ends would write once", async () => {
            const space = AddressSpace.create();
            const exported = AddressSpace.create();
            try {
                await generateAddressSpace(space, [nodesets.standard, inline("p.xml", nodesetP), inline("q.xml", nodesetQ)], {
                    imageStore: false
                });
                const p = namespaceOf(space, URI_P);
                const q = namespaceOf(space, URI_Q);
                // each namespace alone declares it: Q forward, P backward
                const alone = async (n: NamespaceImpl) => {
                    const { nodes } = await recordsOf(n.toNodeset2XML());
                    return nodes.flatMap((node) => node.references.filter((r) => isStandardReference(r, 47)));
                };
                should((await alone(q)).length).eql(1);
                should((await alone(p)).length).eql(1);

                const doc = namespacesToNodeset2XML([q, p]);
                const { nodes } = await recordsOf(doc);
                should(nodes.flatMap((node) => node.references.filter((r) => isStandardReference(r, 47))).length).eql(1);
                await generateAddressSpace(exported, [nodesets.standard, inline("pq.xml", doc)], { imageStore: false });
                should(countReferences(find(exported, URI_Q, 20), find(exported, URI_P, 10), true, "HasComponent")).eql(1);
                should(countReferences(find(exported, URI_P, 10), find(exported, URI_Q, 20), false, "HasComponent")).eql(1);
            } finally {
                space.dispose();
                exported.dispose();
            }
        });

        it("is deterministic", () => {
            const again = namespacesToNodeset2XML([namespaceOf(addressSpace, URI_A), namespaceOf(addressSpace, URI_B)]);
            should(again).eql(xml);
            // the order of the arguments does not change the document
            should(namespacesToNodeset2XML([namespaceOf(addressSpace, URI_B), namespaceOf(addressSpace, URI_A)])).eql(xml);
        });

        it("gives the records of the same walk", () => {
            const records = namespacesToRecords([namespaceOf(addressSpace, URI_A), namespaceOf(addressSpace, URI_B)]);
            should(records.filter((r) => r.kind === "header").length).eql(1);
            should(records[0].kind).eql("header");
        });
    });

    describe("5. several namespaces, the UA namespace among them, with a filter", () => {
        // a few type subtrees that nothing of the other namespaces uses
        const unrelated = [
            "ConditionType",
            "StateMachineType",
            "AuditEventType",
            "ServerCapabilitiesType",
            "SessionDiagnosticsObjectType"
        ];
        let xml: string;
        let reloaded: AddressSpace;
        let rejected: Set<string>;

        before(async () => {
            const ua = namespaceOf(addressSpace, "http://opcfoundation.org/UA/");
            rejected = new Set<string>();
            const roots = unrelated.map((name) => {
                const type = addressSpace.findObjectType(name);
                if (!type) throw new Error(`no ${name}`);
                return type;
            });
            const filter: NodesetExportFilter = {
                node: (node) => {
                    if (node.nodeClass !== NodeClass.ObjectType) return true;
                    const reject = roots.some((root) =>
                        (node as unknown as { isSubtypeOf(t: unknown): boolean }).isSubtypeOf(root)
                    );
                    if (reject) rejected.add(nodeKey(node));
                    return !reject;
                }
            };
            xml = namespacesToNodeset2XML([ua, namespaceOf(addressSpace, URI_A), namespaceOf(addressSpace, URI_B)], { filter });
            reloaded = await reload(xml, false);
        });
        after(() => reloaded.dispose());

        it("loads alone into a fresh address space", () => {
            should(idsOf(reloaded, URI_A)).eql(idsOf(addressSpace, URI_A));
            should(idsOf(reloaded, URI_B)).eql(idsOf(addressSpace, URI_B));
            should(reloaded.findObjectType("BaseObjectType")).not.eql(null);
            should(reloaded.findObjectType("ConditionType")).eql(null);
            should(rejected.size > 0).eql(true);
        });

        it("has the UA model in its header and no entry for it in the namespace table", async () => {
            const { header } = await recordsOf(xml);
            should(header.namespaceUris).not.containEql("http://opcfoundation.org/UA/");
            should(header.models[0].modelUri).eql("http://opcfoundation.org/UA/");
            should(header.models.map((m) => m.modelUri)).eql(["http://opcfoundation.org/UA/", URI_A, URI_B]);
        });

        it("writes a reference between two namespaces once", async () => {
            const { nodes } = await recordsOf(xml);
            // Objects (ns0) organizes Things (A) and BObj (B): one declaration each
            const declared = (to: number) => {
                let n = 0;
                for (const node of nodes) {
                    for (const r of node.references) {
                        if (!isStandardReference(r, 35)) continue;
                        const from = r.isForward ? node.nodeId : r.nodeId;
                        const target = r.isForward ? r.nodeId : node.nodeId;
                        if (from.namespace === 0 && from.value === 85 && target.value === to) n++;
                    }
                }
                return n;
            };
            should(declared(2000)).eql(1);
            should(declared(3000)).eql(1);
        });
    });

    describe("5b. the UA namespace reduced to what the other namespaces use", () => {
        /** the nodes of the UA namespace the given namespaces refer to, with their supertypes, type definitions and reference types */
        function usedFromUa(space: AddressSpace, uris: string[]): Set<string> {
            const needed = new Set<string>();
            const queue: BaseNode[] = [];
            const add = (node: BaseNode | null) => {
                if (node && node.nodeId.namespace === 0 && !needed.has(nodeKey(node))) {
                    needed.add(nodeKey(node));
                    queue.push(node);
                }
            };
            add(space.rootFolder);
            add(space.rootFolder.objects);
            const dataTypeOf = (node: BaseNode) => (node as unknown as { dataType?: NodeId }).dataType;
            for (const uri of uris) {
                for (const node of namespaceOf(space, uri).nodeIterator()) {
                    for (const reference of node.allReferences()) {
                        add(space.findNode(reference.nodeId));
                        add(space.findNode(reference.referenceType));
                    }
                    const dataType = dataTypeOf(node);
                    if (dataType) add(space.findNode(dataType));
                }
            }
            while (queue.length > 0) {
                const node = queue.pop() as BaseNode;
                for (const reference of node.allReferences()) {
                    const type = space.findNode(reference.referenceType);
                    add(type);
                    const name = type?.browseName.name;
                    if ((!reference.isForward && name === "HasSubtype") || (reference.isForward && name === "HasTypeDefinition")) {
                        add(space.findNode(reference.nodeId));
                    }
                }
                const dataType = dataTypeOf(node);
                if (dataType) add(space.findNode(dataType));
            }
            return needed;
        }

        it("loads alone, with a handful of UA nodes", async () => {
            const needed = usedFromUa(addressSpace, [URI_A, URI_B]);
            const filter: NodesetExportFilter = { node: (node) => node.nodeId.namespace !== 0 || needed.has(nodeKey(node)) };
            const xml = namespacesToNodeset2XML(
                [
                    namespaceOf(addressSpace, "http://opcfoundation.org/UA/"),
                    namespaceOf(addressSpace, URI_A),
                    namespaceOf(addressSpace, URI_B)
                ],
                { filter }
            );
            const reloaded = await reload(xml, false);
            try {
                const names = [...needed].map((id) => (addressSpace.findNode(id) as BaseNode).browseName.name).sort();
                should(names.length < 40).eql(true);
                should([...reloaded.getNamespaceArray()[0].nodeIterator()].length).eql(needed.size);
                should(idsOf(reloaded, URI_A)).eql(idsOf(addressSpace, URI_A));
                should(idsOf(reloaded, URI_B)).eql(idsOf(addressSpace, URI_B));
            } finally {
                reloaded.dispose();
            }
        });
    });

    describe("7. aliases", () => {
        it("refuses a name that stands for two NodeIds in the namespaces it exports", async () => {
            const space = AddressSpace.create();
            try {
                await generateAddressSpace(space, [nodesets.standard], { imageStore: false });
                const one = space.registerNamespace("urn:test:export:one");
                const two = space.registerNamespace("urn:test:export:two");
                const linkOne = one.addReferenceType({ browseName: "Link", inverseName: "LinkedBy" });
                // the same browse name, in the first namespace, for a type that lives in the second
                const linkTwo = two.addReferenceType({
                    browseName: new QualifiedName({ namespaceIndex: one.index, name: "Link" }),
                    inverseName: "LinkedBy"
                });
                const a = one.addObject({ browseName: "A", organizedBy: space.rootFolder.objects });
                const b = two.addObject({ browseName: "B", organizedBy: space.rootFolder.objects });
                a.addReference({ referenceType: linkOne, nodeId: b.nodeId });
                b.addReference({ referenceType: linkTwo, nodeId: a.nodeId });
                should(() => namespacesToNodeset2XML([one, two])).throw(NodesetExportError, { message: /Link/ });
                should(() => namespacesToRecords([one, two])).throw(NodesetExportError);
            } finally {
                space.dispose();
            }
        });
    });
});

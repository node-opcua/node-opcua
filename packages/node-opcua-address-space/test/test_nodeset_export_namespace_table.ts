/**
 * The namespace table of an exported NodeSet2 document: its order (`namespaceOrder`) and whether a
 * namespace the filter emptied stays in it (`keepEmptyNamespaces`).
 */
import type { NodesetExportFilter, UAObject } from "node-opcua-address-space-base";
import { nodesets } from "node-opcua-nodesets";
import should from "should";
import {
    AddressSpace,
    type BaseNode,
    type NamespaceImpl,
    type NodesetHeaderRecord,
    namespacesToNodeset2XML,
    namespacesToRecords
} from "../dist/api/index.js";
import { generateAddressSpace } from "../distNodeJS/index.js";

const URI_C = "urn:test:table:c";
const URI_A = "urn:test:table:a";
const URI_B = "urn:test:table:b";

const aliases = `<Aliases>
    <Alias Alias="Int32">i=6</Alias>
    <Alias Alias="Organizes">i=35</Alias>
    <Alias Alias="HasComponent">i=47</Alias>
    <Alias Alias="HasTypeDefinition">i=40</Alias>
    <Alias Alias="HasSubtype">i=45</Alias>
  </Aliases>`;
const required = `<RequiredModel ModelUri="http://opcfoundation.org/UA/" Version="1.05.03" PublicationDate="2023-12-15T00:00:00Z"/>`;

/** independent: instances only, so that the loading priority puts it after the namespaces that hold types */
const nodesetC = `<?xml version="1.0" encoding="utf-8"?>
<UANodeSet xmlns="http://opcfoundation.org/UA/2011/03/UANodeSet.xsd">
  <NamespaceUris><Uri>${URI_C}</Uri></NamespaceUris>
  <Models><Model ModelUri="${URI_C}" Version="1.0.0" PublicationDate="2026-01-01T00:00:00Z">${required}</Model></Models>
  ${aliases}
  <UAObject NodeId="ns=1;i=5000" BrowseName="1:CObj">
    <DisplayName>CObj</DisplayName>
    <References>
      <Reference ReferenceType="Organizes" IsForward="false">i=85</Reference>
      <Reference ReferenceType="HasTypeDefinition">i=61</Reference>
    </References>
  </UAObject>
</UANodeSet>`;

/** holds a type */
const nodesetA = `<?xml version="1.0" encoding="utf-8"?>
<UANodeSet xmlns="http://opcfoundation.org/UA/2011/03/UANodeSet.xsd">
  <NamespaceUris><Uri>${URI_A}</Uri></NamespaceUris>
  <Models><Model ModelUri="${URI_A}" Version="1.0.0" PublicationDate="2026-01-01T00:00:00Z">${required}</Model></Models>
  ${aliases}
  <UAObjectType NodeId="ns=1;i=1000" BrowseName="1:FooType">
    <DisplayName>FooType</DisplayName>
    <References><Reference ReferenceType="HasSubtype" IsForward="false">i=58</Reference></References>
  </UAObjectType>
  <UAObject NodeId="ns=1;i=2001" BrowseName="1:AObj">
    <DisplayName>AObj</DisplayName>
    <References>
      <Reference ReferenceType="Organizes" IsForward="false">i=85</Reference>
      <Reference ReferenceType="HasTypeDefinition">ns=1;i=1000</Reference>
    </References>
  </UAObject>
</UANodeSet>`;

/** an instance of the type of A */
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
      <Reference ReferenceType="HasTypeDefinition">ns=2;i=1000</Reference>
    </References>
  </UAObject>
</UANodeSet>`;

const inline = (name: string, xml: string) => ({ name, source: () => [new TextEncoder().encode(xml)] });

/** loaded in the order C, A, B: the indexes are 1, 2, 3 and the loading priority is A, C, B */
async function loadAll(): Promise<AddressSpace> {
    const addressSpace = AddressSpace.create();
    await generateAddressSpace(
        addressSpace,
        [nodesets.standard, inline("c.xml", nodesetC), inline("a.xml", nodesetA), inline("b.xml", nodesetB)],
        { imageStore: false }
    );
    return addressSpace;
}

async function reload(...xmls: string[]): Promise<AddressSpace> {
    const addressSpace = AddressSpace.create();
    await generateAddressSpace(addressSpace, [nodesets.standard, ...xmls.map((xml, i) => inline(`export${i}.xml`, xml))], {
        imageStore: false
    });
    return addressSpace;
}

const namespaceOf = (addressSpace: AddressSpace, uri: string): NamespaceImpl => {
    const namespace = addressSpace.getNamespace(uri);
    if (!namespace) throw new Error(`no namespace ${uri}`);
    return namespace as unknown as NamespaceImpl;
};

const uriTable = (addressSpace: AddressSpace): string[] => addressSpace.getNamespaceArray().map((n) => n.namespaceUri);

const headerOf = (namespaces: NamespaceImpl[], options: Parameters<typeof namespacesToRecords>[1]): NodesetHeaderRecord => {
    const header = namespacesToRecords(namespaces, options)[0];
    if (header.kind !== "header") throw new Error("no header");
    return header;
};

const urisOfXml = (xml: string): string[] => [...xml.matchAll(/<Uri>([^<]*)<\/Uri>/g)].map((m) => m[1]);
const modelsOfXml = (xml: string): string[] => [...xml.matchAll(/<Model ModelUri="([^"]*)"/g)].map((m) => m[1]);

describe("the namespace table of an exported document", function (this: Mocha.Suite) {
    this.timeout(5 * 60 * 1000);

    let addressSpace: AddressSpace;
    let all: NamespaceImpl[];
    let nsC: NamespaceImpl;
    let nsA: NamespaceImpl;
    let nsB: NamespaceImpl;
    before(async () => {
        addressSpace = await loadAll();
        nsC = namespaceOf(addressSpace, URI_C);
        nsA = namespaceOf(addressSpace, URI_A);
        nsB = namespaceOf(addressSpace, URI_B);
        all = [nsC, nsA, nsB];
    });
    after(() => addressSpace.dispose());

    /** a filter that rejects every node of the namespace */
    const emptying = (namespace: NamespaceImpl): NodesetExportFilter => ({
        node: (node: BaseNode) => node.nodeId.namespace !== namespace.index
    });

    it("0. the address space has the indexes the other tests rely on", () => {
        should(uriTable(addressSpace).slice(1)).eql([URI_C, URI_A, URI_B]);
        should([nsC.index, nsA.index, nsB.index]).eql([1, 2, 3]);
    });

    describe("default options", () => {
        it("1. the default order and an explicit dependency order give the same document", () => {
            should(namespacesToNodeset2XML(all, { namespaceOrder: "dependency", keepEmptyNamespaces: false })).eql(
                namespacesToNodeset2XML(all)
            );
            should(nsB.toNodeset2XML({ namespaceOrder: "dependency" })).eql(nsB.toNodeset2XML());
            const filter = emptying(nsC);
            should(namespacesToNodeset2XML(all, { filter, namespaceOrder: "dependency" })).eql(
                namespacesToNodeset2XML(all, { filter })
            );
        });

        it("2. by default the table follows the loading priority: A, C, B", () => {
            should(urisOfXml(namespacesToNodeset2XML(all))).eql([URI_A, URI_C, URI_B]);
        });

        it("3. by default a namespace the filter emptied leaves the table and the models", () => {
            const xml = namespacesToNodeset2XML(all, { filter: emptying(nsC) });
            should(urisOfXml(xml)).eql([URI_A, URI_B]);
            should(modelsOfXml(xml)).eql([URI_A, URI_B]);
        });
    });

    describe("namespaceOrder: index", () => {
        it("4. several namespaces: the table is in address-space order", () => {
            const xml = namespacesToNodeset2XML(all, { namespaceOrder: "index" });
            should(urisOfXml(xml)).eql([URI_C, URI_A, URI_B]);
            should(modelsOfXml(xml)).eql([URI_C, URI_A, URI_B]);
            // C=1, A=2, B=3 as in the address space
            should(xml).match(/NodeId="ns=1;i=5000"/);
            should(xml).match(/NodeId="ns=2;i=1000"/);
            should(xml).match(/NodeId="ns=2;i=2001"/);
            should(xml).match(/NodeId="ns=3;i=3000"/);
        });

        it("5. one namespace: it does not move to the first place, the table is in address-space order", () => {
            const byDefault = nsB.toNodeset2XML();
            should(urisOfXml(byDefault)).eql([URI_B, URI_A]);
            const xml = nsB.toNodeset2XML({ namespaceOrder: "index" });
            should(urisOfXml(xml)).eql([URI_A, URI_B]);
            should(xml).match(/NodeId="ns=2;i=3000"/);
            should(xml).match(/TypeDefinition">ns=1;i=1000</);
        });

        it("6. the document loads, and the nodes are found by namespace uri", async () => {
            for (const exported of [all, [nsB]]) {
                const xml = namespacesToNodeset2XML(exported, { namespaceOrder: "index" });
                // B alone needs the namespace it is built on
                const reloaded = exported.length > 1 ? await reload(xml) : await reload(nsA.toNodeset2XML(), xml);
                try {
                    const nodeOf = (uri: string, identifier: number) =>
                        reloaded.findNode(`ns=${reloaded.getNamespaceIndex(uri)};i=${identifier}`);
                    should(nodeOf(URI_B, 3000)?.browseName.name).eql("BObj");
                    should((nodeOf(URI_B, 3000) as UAObject | null)?.typeDefinitionObj?.browseName.name).eql("FooType");
                    should(nodeOf(URI_A, 1000)?.browseName.name).eql("FooType");
                    if (exported.length > 1) {
                        should(nodeOf(URI_C, 5000)?.browseName.name).eql("CObj");
                        should(nodeOf(URI_A, 2001)?.browseName.name).eql("AObj");
                    }
                } finally {
                    reloaded.dispose();
                }
            }
        });

        it("7. the records carry the same table as the XML", () => {
            const header = headerOf(all, { namespaceOrder: "index" });
            should(header.namespaceUris).eql([URI_C, URI_A, URI_B]);
        });
    });

    describe("keepEmptyNamespaces", () => {
        it("8. a namespace the filter emptied keeps its uri and its model", () => {
            const filter = emptying(nsC);
            const without = namespacesToNodeset2XML(all, { filter });
            should(urisOfXml(without)).not.containEql(URI_C);
            should(modelsOfXml(without)).not.containEql(URI_C);

            const xml = namespacesToNodeset2XML(all, { filter, keepEmptyNamespaces: true });
            should(urisOfXml(xml)).containEql(URI_C);
            should(modelsOfXml(xml)).containEql(URI_C);
            should(xml).not.match(/ns=\d;i=5000/);
            // the model of C is complete: uri, version, publication date and the UA model it requires
            should(xml).match(/<Model ModelUri="urn:test:table:c" Version="1.0.0" PublicationDate="2026-01-01T00:00:00[.0-9]*Z">/);
        });

        it("9. the document loads and the emptied namespace is registered", async () => {
            const xml = namespacesToNodeset2XML(all, { filter: emptying(nsC), keepEmptyNamespaces: true });
            const reloaded = await reload(xml);
            try {
                should(uriTable(reloaded)).containEql(URI_C);
                should(reloaded.getNamespaceIndex(URI_C)).be.greaterThan(0);
            } finally {
                reloaded.dispose();
            }
        });

        it("10. a namespace that nothing was dropped from is not affected", () => {
            should(namespacesToNodeset2XML(all, { keepEmptyNamespaces: true })).eql(namespacesToNodeset2XML(all));
        });

        it("11. one namespace emptied by the filter: its model stays", () => {
            const filter = emptying(nsA);
            const without = nsA.toNodeset2XML({ filter });
            should(modelsOfXml(without)).not.containEql(URI_A);
            const xml = nsA.toNodeset2XML({ filter, keepEmptyNamespaces: true });
            should(modelsOfXml(xml)).eql([URI_A]);
            should(urisOfXml(xml)).eql([URI_A]);
        });
    });

    describe("both options: every NodeId keeps its namespace index", () => {
        it("12. the table, with the UA namespace first, is the namespace array of the address space", async () => {
            const filter = emptying(nsC);
            const xml = namespacesToNodeset2XML(all, { filter, namespaceOrder: "index", keepEmptyNamespaces: true });
            should(["http://opcfoundation.org/UA/", ...urisOfXml(xml)]).eql(uriTable(addressSpace));
            should(modelsOfXml(xml)).eql([URI_C, URI_A, URI_B]);

            // C has no node left, A and B are written with the index they have in the address space
            should(xml).not.match(/ns=1;i=/);
            should(xml).match(/NodeId="ns=2;i=1000"/);
            should(xml).match(/NodeId="ns=2;i=2001"/);
            should(xml).match(/NodeId="ns=3;i=3000"/);
            should(xml).match(/TypeDefinition">ns=2;i=1000</);

            const reloaded = await reload(xml);
            try {
                should(uriTable(reloaded)).eql(uriTable(addressSpace));
                should(reloaded.findNode("ns=3;i=3000")?.browseName.name).eql("BObj");
                should(reloaded.findNode("ns=2;i=2001")?.browseName.name).eql("AObj");
                should(reloaded.findNode("ns=1;i=5000")).eql(null);
            } finally {
                reloaded.dispose();
            }
        });

        it("13. the filter callbacks are asked about every node of the exported namespaces, the same way as without the options", () => {
            const callsOf = (extra: { namespaceOrder?: "index"; keepEmptyNamespaces?: boolean }) => {
                const seen = new Map<string, number>();
                const filter: NodesetExportFilter = {
                    node: (node) => {
                        seen.set(node.nodeId.toString(), (seen.get(node.nodeId.toString()) ?? 0) + 1);
                        return node.nodeId.namespace !== nsC.index;
                    }
                };
                namespacesToNodeset2XML(all, { filter, ...extra });
                return seen;
            };
            const plain = callsOf({});
            const withOptions = callsOf({ namespaceOrder: "index", keepEmptyNamespaces: true });
            for (const id of ["ns=1;i=5000", "ns=2;i=1000", "ns=2;i=2001", "ns=3;i=3000"]) {
                should(plain.has(id)).eql(true);
            }
            // a namespace that stays in the document is walked once more: its nodes are asked about again
            should([...withOptions.keys()].sort()).eql([...plain.keys()].sort());
        });
    });
});

/**
 * A structure a nodeset describes only in its binary dictionary (a 1.03 document) gets its
 * definition from that dictionary on load; dumpToBSD can leave data types out; an export can write a
 * value other than the stored one.
 */
import type { UADataType } from "node-opcua-address-space-base";
import { AttributeIds } from "node-opcua-basic-types";
import { BinaryStream } from "node-opcua-binary-stream";
import { nodesets } from "node-opcua-nodesets";
import { EnumDefinition, StructureDefinition } from "node-opcua-types";
import { DataType, Variant } from "node-opcua-variant";
import should from "should";
import {
    AddressSpace,
    type BaseNode,
    dumpToBSD,
    type Namespace,
    type NamespaceImpl,
    type NodesetNodeRecord,
    namespacesToNodeset2XML,
    namespacesToRecords
} from "../dist/api/index.js";
import { generateAddressSpace } from "../distNodeJS/index.js";
import { chainOf } from "./nodeset_chain.js";

const URI = "urn:test:export:old";

const bsd = `<opc:TypeDictionary xmlns:opc="http://opcfoundation.org/BinarySchema/" xmlns:ua="http://opcfoundation.org/UA/" xmlns:tns="${URI}" DefaultByteOrder="LittleEndian" TargetNamespace="${URI}"><opc:Import Namespace="http://opcfoundation.org/UA/"/><opc:EnumeratedType Name="Color" LengthInBits="32"><opc:EnumeratedValue Name="Red" Value="0"/><opc:EnumeratedValue Name="Green" Value="1"/></opc:EnumeratedType><opc:StructuredType Name="Point" BaseType="ua:ExtensionObject"><opc:Field Name="X" TypeName="opc:Double"/><opc:Field Name="Y" TypeName="opc:Double"/></opc:StructuredType><opc:StructuredType Name="Segment" BaseType="ua:ExtensionObject"><opc:Field Name="Start" TypeName="tns:Point"/><opc:Field Name="Length" TypeName="opc:Double"/></opc:StructuredType><opc:StructuredType Name="Point3D" BaseType="tns:Point"><opc:Field Name="X" TypeName="opc:Double"/><opc:Field Name="Y" TypeName="opc:Double"/><opc:Field Name="Z" TypeName="opc:Double"/></opc:StructuredType><opc:StructuredType Name="Tagged" BaseType="tns:Point"><opc:Field Name="X" TypeName="opc:Double"/><opc:Field Name="Y" TypeName="opc:Double"/></opc:StructuredType><opc:StructuredType Name="Other" BaseType="ua:ExtensionObject"><opc:Field Name="Z" TypeName="opc:Int32"/></opc:StructuredType></opc:TypeDictionary>`;

// name, data type, encoding, description, supertype, whether the document declares an (empty) <Definition>
const types = [
    ["Point", 1000, 1100, 1200, "i=22", false],
    ["Segment", 1001, 1101, 1201, "i=22", false],
    ["Other", 1002, 1102, 1202, "i=22", false],
    ["Point3D", 1004, 1104, 1204, "ns=1;i=1000", false],
    ["Tagged", 1005, 1105, 1205, "ns=1;i=1000", true]
] as const;

/** a document of the 1.03 era: no <Definition> anywhere, the structures are described by the dictionary only */
const nodeset103 = `<?xml version="1.0" encoding="utf-8"?>
<UANodeSet xmlns="http://opcfoundation.org/UA/2011/03/UANodeSet.xsd">
<NamespaceUris><Uri>${URI}</Uri></NamespaceUris>
<Aliases><Alias Alias="Organizes">i=35</Alias><Alias Alias="HasSubtype">i=45</Alias><Alias Alias="HasComponent">i=47</Alias><Alias Alias="HasProperty">i=46</Alias><Alias Alias="HasEncoding">i=38</Alias><Alias Alias="HasDescription">i=39</Alias><Alias Alias="HasTypeDefinition">i=40</Alias></Aliases>
<UADataType NodeId="ns=1;i=1003" BrowseName="1:Color"><DisplayName>Color</DisplayName><References><Reference ReferenceType="HasSubtype" IsForward="false">i=29</Reference></References></UADataType>
${types
    .map(
        ([
            n,
            dt,
            enc,
            desc,
            base,
            declared
        ]) => `<UADataType NodeId="ns=1;i=${dt}" BrowseName="1:${n}"><DisplayName>${n}</DisplayName><References><Reference ReferenceType="HasSubtype" IsForward="false">${base}</Reference><Reference ReferenceType="HasEncoding">ns=1;i=${enc}</Reference></References>${declared ? `<Definition Name="${n}"/>` : ""}</UADataType>
<UAObject NodeId="ns=1;i=${enc}" BrowseName="Default Binary"><DisplayName>Default Binary</DisplayName><References><Reference ReferenceType="HasEncoding" IsForward="false">ns=1;i=${dt}</Reference><Reference ReferenceType="HasDescription">ns=1;i=${desc}</Reference><Reference ReferenceType="HasTypeDefinition">i=76</Reference></References></UAObject>
<UAVariable NodeId="ns=1;i=${desc}" BrowseName="${n}" ParentNodeId="ns=1;i=1500" DataType="String"><DisplayName>${n}</DisplayName><References><Reference ReferenceType="HasComponent" IsForward="false">ns=1;i=1500</Reference><Reference ReferenceType="HasTypeDefinition">i=69</Reference></References><Value><String xmlns="http://opcfoundation.org/UA/2008/02/Types.xsd">${n}</String></Value></UAVariable>`
    )
    .join("\n")}
<UAVariable NodeId="ns=1;i=1500" BrowseName="1:Old" ParentNodeId="i=93" DataType="ByteString"><DisplayName>Old</DisplayName><References><Reference ReferenceType="HasComponent" IsForward="false">i=93</Reference><Reference ReferenceType="HasTypeDefinition">i=72</Reference></References><Value><ByteString xmlns="http://opcfoundation.org/UA/2008/02/Types.xsd">${Buffer.from(bsd).toString("base64")}</ByteString></Value></UAVariable>
<UAVariable NodeId="ns=1;i=1600" BrowseName="1:Level" DataType="Double"><DisplayName>Level</DisplayName><References><Reference ReferenceType="Organizes" IsForward="false">i=85</Reference><Reference ReferenceType="HasTypeDefinition">i=63</Reference></References><Value><Double xmlns="http://opcfoundation.org/UA/2008/02/Types.xsd">1.5</Double></Value></UAVariable>
</UANodeSet>`;

const inline = (name: string, xml: string) => ({ name, source: () => [new TextEncoder().encode(xml)] });

async function load(withDocument: string, withStandard = true): Promise<AddressSpace> {
    const addressSpace = AddressSpace.create();
    await generateAddressSpace(
        addressSpace,
        withStandard ? [nodesets.standard, inline("doc.xml", withDocument)] : [inline("doc.xml", withDocument)],
        {
            imageStore: false
        }
    );
    return addressSpace;
}

const namespaceOf = (addressSpace: AddressSpace, uri = URI): NamespaceImpl =>
    addressSpace.getNamespace(uri) as unknown as NamespaceImpl;
const dataTypeOf = (addressSpace: AddressSpace, name: string): UADataType => {
    const found = [...namespaceOf(addressSpace).dataTypeIterator()].find((d) => d.browseName.name === name);
    if (!found) throw new Error(`no data type ${name}`);
    return found;
};
const fieldsOf = (dataType: UADataType): string[] => {
    const definition = dataType.getDefinition();
    if (definition instanceof StructureDefinition) {
        return (definition.fields || []).map((f) => `${f.name}:${f.dataType.toString()}:${f.valueRank}`);
    }
    if (definition instanceof EnumDefinition) {
        return (definition.fields || []).map((f) => `${f.name}=${f.value[1]}`);
    }
    return [];
};

describe("dictionaries and values of an export", function (this: Mocha.Suite) {
    this.timeout(5 * 60 * 1000);

    describe("1. a structure described only by the binary dictionary", () => {
        let space: AddressSpace;
        before(async () => {
            space = await load(nodeset103);
        });
        after(() => space.dispose());

        it("has the fields of the dictionary as its definition", () => {
            should(fieldsOf(dataTypeOf(space, "Point"))).eql(["X:ns=0;i=11:-1", "Y:ns=0;i=11:-1"]);
            should(fieldsOf(dataTypeOf(space, "Segment"))).eql([`Start:ns=1;i=1000:-1`, "Length:ns=0;i=11:-1"]);
            should(fieldsOf(dataTypeOf(space, "Other"))).eql(["Z:ns=0;i=6:-1"]);
            const definition = dataTypeOf(space, "Segment").getDefinition() as StructureDefinition;
            should(definition.baseDataType.toString()).eql("ns=0;i=22");
            should([definition.defaultEncodingId.namespace, definition.defaultEncodingId.value]).eql([1, 1101]);
        });

        it("has the values of the enumerated type as its definition", () => {
            should(fieldsOf(dataTypeOf(space, "Color"))).eql(["Red=0", "Green=1"]);
        });

        it("answers a read of the DataTypeDefinition attribute", () => {
            const node = dataTypeOf(space, "Segment");
            const dataValue = node.readAttribute(null, AttributeIds.DataTypeDefinition);
            const definition = dataValue.value.value as StructureDefinition;
            should(definition.fields?.map((f) => f.name)).eql(["Start", "Length"]);
        });

        it("is exported with a <Definition>, and the export reloads with the same fields", async () => {
            const xml = namespaceOf(space).toNodeset2XML();
            should(xml).containEql("<Definition");
            const reloaded = await load(xml);
            try {
                for (const name of ["Point", "Segment", "Other", "Color"]) {
                    should(fieldsOf(dataTypeOf(reloaded, name))).eql(fieldsOf(dataTypeOf(space, name)));
                }
            } finally {
                reloaded.dispose();
            }
        });

        it("gives a subtype its own fields only, each field once", async () => {
            should(fieldsOf(dataTypeOf(space, "Point3D"))).eql(["X:ns=0;i=11:-1", "Y:ns=0;i=11:-1", "Z:ns=0;i=11:-1"]);
            const Point3D = (
                space as unknown as {
                    getExtensionObjectConstructor(nodeId: unknown): new (
                        options?: unknown
                    ) => {
                        binaryStoreSize(): number;
                        encode(stream: BinaryStream): void;
                        decode(stream: BinaryStream): void;
                    };
                }
            ).getExtensionObjectConstructor(dataTypeOf(space, "Point3D").nodeId);
            const value = new Point3D({ x: 1, y: 2, z: 3 });
            const stream = new BinaryStream(value.binaryStoreSize());
            value.encode(stream);
            stream.rewind();
            const decoded = new Point3D();
            decoded.decode(stream);
            should(JSON.parse(JSON.stringify(decoded))).eql({ x: 1, y: 2, z: 3 });
        });

        it("does not complete an empty <Definition>: the subtype keeps its inherited fields", () => {
            should(fieldsOf(dataTypeOf(space, "Tagged"))).eql(["X:ns=0;i=11:-1", "Y:ns=0;i=11:-1"]);
            should(
                (dataTypeOf(space, "Tagged") as unknown as { declaredDefinitionFields?: unknown[] }).declaredDefinitionFields
            ).eql([]);
        });

        it("leaves a definition that was declared alone", async () => {
            const di = AddressSpace.create();
            try {
                await generateAddressSpace(di, [nodesets.standard, nodesets.di], { imageStore: false });
                const structures = [...namespaceOf(di, "http://opcfoundation.org/UA/DI/").dataTypeIterator()].filter(
                    (d) => d.isStructure() && !d.isAbstract
                );
                should(structures.length > 0).eql(true);
                for (const structure of structures) {
                    const declared = (structure as unknown as { declaredDefinitionFields?: { name: string }[] })
                        .declaredDefinitionFields;
                    should((structure.getDefinition() as StructureDefinition).fields?.map((f) => f.name)).eql(
                        declared?.map((f) => f.name)
                    );
                }
            } finally {
                di.dispose();
            }
        });
    });

    describe("1b. a companion specification whose subtype adds no field", () => {
        it("lists the inherited field once", async () => {
            const addressSpace = AddressSpace.create();
            try {
                const files = chainOf("machineryResult").map((n) => nodesets[n as keyof typeof nodesets]);
                await generateAddressSpace(addressSpace, files, { imageStore: false });
                const uri = "http://opcfoundation.org/UA/Machinery/Result/";
                const type = [...namespaceOf(addressSpace, uri).dataTypeIterator()].find(
                    (d) => d.browseName.name === "ResultTransferOptionsDataType"
                );
                if (!type) throw new Error("no ResultTransferOptionsDataType");
                should(fieldsOf(type).filter((f) => f.startsWith("ResultId:") || f.startsWith("resultId:")).length).eql(1);
            } finally {
                addressSpace.dispose();
            }
        });
    });

    describe("2. dumpToBSD with a data type predicate", () => {
        let space: AddressSpace;
        before(async () => {
            space = await load(nodeset103);
        });
        after(() => space.dispose());

        it("describes every data type without options", () => {
            const text = dumpToBSD(namespaceOf(space) as unknown as Namespace);
            should(dumpToBSD(namespaceOf(space) as unknown as Namespace, {})).eql(text);
            for (const name of ["Point", "Segment", "Other", "Color"]) should(text).containEql(`Name="${name}"`);
            should(text).containEql('<opc:Field Name="Start" TypeName="tns:Point"/>');
            should(text).containEql('<opc:Field Name="X" TypeName="opc:Double"/>');
        });

        it("leaves out the types the predicate rejects", () => {
            const text = dumpToBSD(namespaceOf(space) as unknown as Namespace, { dataType: (d) => d.browseName.name !== "Other" });
            should(text).not.containEql('Name="Other"');
            for (const name of ["Point", "Segment", "Color"]) should(text).containEql(`Name="${name}"`);
            should(text).containEql('<opc:Field Name="Length" TypeName="opc:Double"/>');
        });

        it("declares only the namespaces the written types refer to", () => {
            const text = dumpToBSD(namespaceOf(space) as unknown as Namespace, { dataType: (d) => d.browseName.name === "Color" });
            should(text).not.containEql("<opc:Import");
            should(text).containEql('Name="Red"');
        });
    });

    describe("3. a value written instead of the stored one", () => {
        let space: AddressSpace;
        before(async () => {
            space = await load(nodeset103);
        });
        after(() => space.dispose());

        const level = (addressSpace: AddressSpace): BaseNode => {
            const found = [...namespaceOf(addressSpace).nodeIterator()].find((n) => n.browseName.name === "Level");
            if (!found) throw new Error("no Level");
            return found;
        };
        const storedValueOf = (node: BaseNode) =>
            (node as unknown as { readValue(): { value: { value: unknown } } }).readValue().value.value;
        const hook = (node: BaseNode) =>
            node.browseName.name === "Level" ? new Variant({ dataType: DataType.Double, value: 42.5 }) : undefined;

        it("writes the value the hook returns, and the document reloads with it", async () => {
            const xml = namespaceOf(space).toNodeset2XML({ value: hook });
            const reloaded = await load(xml);
            try {
                should(storedValueOf(level(reloaded))).eql(42.5);
                should(storedValueOf(level(space))).eql(1.5);
            } finally {
                reloaded.dispose();
            }
        });

        it("writes the stored value where the hook returns undefined", async () => {
            const xml = namespaceOf(space).toNodeset2XML({ value: () => undefined });
            should(xml).eql(namespaceOf(space).toNodeset2XML());
            const reloaded = await load(xml);
            try {
                should(storedValueOf(level(reloaded))).eql(1.5);
            } finally {
                reloaded.dispose();
            }
        });

        it("gives the same value in the records and in the XML", async () => {
            const records = namespacesToRecords([namespaceOf(space)], { value: hook });
            const record = records.find((r) => r.kind === "node" && r.nodeId.value === 1600) as NodesetNodeRecord;
            should(record.value?.value).eql(42.5);
            const xml = namespacesToNodeset2XML([namespaceOf(space)], { value: hook });
            const reloaded = await load(xml);
            try {
                should(storedValueOf(level(reloaded))).eql(42.5);
            } finally {
                reloaded.dispose();
            }
        });

        it("replaces the dictionary of a filtered export: the data types left out are not described", async () => {
            const ns = namespaceOf(space);
            const rejected = new Set(["Other"]);
            const accepted = (d: UADataType) => !rejected.has(d.browseName.name as string);
            const filter = {
                node: (node: BaseNode) =>
                    !rejected.has(node.browseName.name as string) && ![1102, 1202].includes(node.nodeId.value as number)
            };
            const value = (node: BaseNode) =>
                node.nodeId.value === 1500
                    ? new Variant({
                          dataType: DataType.ByteString,
                          value: Buffer.from(dumpToBSD(ns as unknown as Namespace, { dataType: accepted }))
                      })
                    : undefined;
            const xml = ns.toNodeset2XML({ filter, value });

            const reloaded = await load(xml);
            try {
                const names = [...namespaceOf(reloaded).dataTypeIterator()].map((d) => d.browseName.name).sort();
                should(names).eql(["Color", "Point", "Point3D", "Segment", "Tagged"]);
                const dictionary = reloaded.findNode(`ns=${namespaceOf(reloaded).index};i=1500`) as unknown as {
                    readValue(): { value: { value: Buffer } };
                };
                const text = dictionary.readValue().value.value.toString();
                should(text).not.containEql("Other");
                should(text).containEql('Name="Segment"');
                should(reloaded.findNode(`ns=${namespaceOf(reloaded).index};i=1202`)).eql(null);

                should(fieldsOf(dataTypeOf(reloaded, "Segment"))).eql(["Start:ns=1;i=1000:-1", "Length:ns=0;i=11:-1"]);

                const constructorOf = (name: string) =>
                    (
                        reloaded as unknown as {
                            getExtensionObjectConstructor(nodeId: unknown): new (
                                options?: unknown
                            ) => {
                                binaryStoreSize(): number;
                                encode(stream: BinaryStream): void;
                                decode(stream: BinaryStream): void;
                            };
                        }
                    ).getExtensionObjectConstructor(dataTypeOf(reloaded, name).nodeId);
                const Segment = constructorOf("Segment");
                const segment = new Segment({ start: { x: 1, y: 2 }, length: 3 });
                const stream = new BinaryStream(segment.binaryStoreSize());
                segment.encode(stream);
                stream.rewind();
                const decoded = new Segment();
                decoded.decode(stream);
                should(JSON.parse(JSON.stringify(decoded))).eql({ start: { x: 1, y: 2 }, length: 3 });
                should(constructorOf("Point")).not.eql(undefined);
            } finally {
                reloaded.dispose();
            }
        });
    });
});

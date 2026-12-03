/**
 * The parsing paths the round-trip tests do not reach: the JSONL reader's refusals, the NodeId and
 * QualifiedName codec against a namespace table, and the Annex I node fields that only some
 * nodesets carry (RolePermissions, AccessRestrictions, a DataType Definition).
 *
 * The round trips elsewhere prove that a well-formed document reads back as the address space it
 * came from. These prove what a malformed one is told, and that the rarer fields land where the
 * loader expects them.
 */
import "node-opcua-address-space/nodeJS.js";
import type { NodesetNodeRecord, NodesetRecord } from "node-opcua-address-space";
import { nodesetFormatByName } from "node-opcua-address-space";
import { QualifiedName } from "node-opcua-data-model";
import { NodeId, NodeIdType } from "node-opcua-nodeid";
import should from "should";
import {
    ANNEX_I_JSONL_FORMAT,
    type AnnexINode,
    annexIHeaderRecord,
    annexINamespaceTable,
    annexINodeRecord,
    formatAnnexINodeId,
    formatAnnexIQualifiedName,
    isAnnexIHeaderLine,
    OPCUA_CORE_NAMESPACE,
    parseAnnexINodeId,
    parseAnnexIQualifiedName
} from "../source/index.js";

const DEMO_URI = "urn:example:annex-i-parsing";
const OTHER_URI = "urn:example:annex-i-other";

const header = JSON.stringify({
    Models: [{ ModelUri: DEMO_URI, Version: "1.0.0", RequiredModels: [{ ModelUri: OPCUA_CORE_NAMESPACE }] }]
});

const goodNode = JSON.stringify({
    NodeId: `nsu=${DEMO_URI};i=1000`,
    NodeClass: 1,
    BrowseName: `nsu=${DEMO_URI};Widget`,
    References: [{ ReferenceTypeId: "i=35", IsForward: false, TargetId: "i=85" }]
});

function docOf(name: string, body: string) {
    return {
        name,
        text: async () => body,
        lines: async () => body.split("\n"),
        bytes: async () => new TextEncoder().encode(body),
        rawBytes: async () => new TextEncoder().encode(body),
        chunks: async function* () {
            yield body;
        },
        readHead: async () => body,
        digest: () => undefined
    };
}

function jsonlFormat() {
    const format = nodesetFormatByName(ANNEX_I_JSONL_FORMAT);
    if (!format) {
        throw new Error(`${ANNEX_I_JSONL_FORMAT} is not registered`);
    }
    return format;
}

/** every record the reader yields, and the error that stopped it, if one did */
async function readAll(body: string): Promise<{ records: NodesetRecord[]; error?: Error }> {
    const records: NodesetRecord[] = [];
    try {
        for await (const record of jsonlFormat().records(docOf("demo.jsonl", body))) {
            records.push(record);
        }
    } catch (err) {
        return { records, error: err as Error };
    }
    return { records };
}

function demoTable(): string[] {
    return annexINamespaceTable([{ ModelUri: DEMO_URI, RequiredModels: [{ ModelUri: OPCUA_CORE_NAMESPACE }] }]);
}

function nodeRecordOf(node: AnnexINode): NodesetNodeRecord {
    return annexINodeRecord(node, demoTable());
}

describe("Annex I JSONL: recognising the header line", () => {
    it("AIP-1 refuses a line that is not a JSON object, or names none of the header fields", () => {
        should(isAnnexIHeaderLine('["Models"]')).eql(false, "not an object");
        should(isAnnexIHeaderLine(' {"Models":[]}')).eql(false, "the brace must open the line");
        should(isAnnexIHeaderLine('{"NodeId":"i=85","NodeClass":1}')).eql(false, "a node line, not a header");
        should(isAnnexIHeaderLine('{"Models":[')).eql(false, "a header field, but not JSON");
    });

    it("AIP-2 refuses one of the loader's own images even when it names a header field", () => {
        should(isAnnexIHeaderLine('{"kind":"header","schema":3,"Models":[]}')).eql(false);
        // the image test needs both fields: a document that only has "kind" is still ours
        should(isAnnexIHeaderLine('{"kind":"header","schema":"3","Models":[]}')).eql(true);
    });

    it("AIP-3 refuses header fields of the wrong type", () => {
        should(isAnnexIHeaderLine('{"Models":{}}')).eql(false);
        should(isAnnexIHeaderLine('{"SPDX":"MIT"}')).eql(false);
        should(isAnnexIHeaderLine('{"Ordered":"yes"}')).eql(false);
        should(isAnnexIHeaderLine('{"Declarations":{}}')).eql(false);
        should(isAnnexIHeaderLine('{"HasManifest":"true"}')).eql(false);
        should(isAnnexIHeaderLine('{"Models":{},"SPDX":1,"Ordered":0,"Declarations":"","HasManifest":null}')).eql(false);
    });

    it("AIP-4 accepts a line carrying any one of the header fields, well typed", () => {
        should(isAnnexIHeaderLine('{"Models":[]}')).eql(true);
        should(isAnnexIHeaderLine('{"SPDX":{"LicenceId":"MIT"}}')).eql(true);
        should(isAnnexIHeaderLine('{"Ordered":false}')).eql(true);
        should(isAnnexIHeaderLine('{"Declarations":[]}')).eql(true);
        should(isAnnexIHeaderLine('{"HasManifest":true}')).eql(true);
        should(isAnnexIHeaderLine('{"HasManifest":false}')).eql(true);
    });
});

describe("Annex I JSONL: what a malformed document is told", () => {
    it("AIP-5 an empty document is refused by both the model pre-pass and the reader", async () => {
        for (const body of ["", "\n", "  \n\r\n\t\n"]) {
            await should(jsonlFormat().readModels(docOf("empty.jsonl", body))).be.rejectedWith(
                "empty.jsonl: the document is empty"
            );
            const { records, error } = await readAll(body);
            should(records.length).eql(0);
            should(error?.message).eql("demo.jsonl: the document is empty");
        }
    });

    it("AIP-6 a first line that is not JSON is refused by both the model pre-pass and the reader", async () => {
        const body = `{"Models":[\n${goodNode}\n`;
        await should(jsonlFormat().readModels(docOf("demo.jsonl", body))).be.rejectedWith(
            /^demo\.jsonl: the first line is not a JSON object: /
        );
        const { records, error } = await readAll(body);
        should(records.length).eql(0);
        should(error?.message).match(/^demo\.jsonl: the first line is not a JSON object: /);
    });

    it("AIP-7 a later line that is not JSON is named by its 1-based line number", async () => {
        const { records, error } = await readAll([header, goodNode, "{not json"].join("\n"));
        // what came before the bad line has already been yielded
        should(records.map((record) => record.kind)).eql(["header", "node"]);
        should(error?.message).match(/^demo\.jsonl: line 3 is not a JSON object: /);

        // the same with CRLF terminators, which leave a CR behind once the reader splits on LF
        const crlf = await readAll(`${[header, "{not json", goodNode].join("\r\n")}\r\n`);
        should(crlf.records.map((record) => record.kind)).eql(["header"]);
        should(crlf.error?.message).match(/^demo\.jsonl: line 2 is not a JSON object: /);
    });

    it("AIP-8 a later line that is JSON but not a node is named by its line and its NodeId", async () => {
        const badTypeId = JSON.stringify({ NodeId: `nsu=${DEMO_URI};i=2000`, NodeClass: 1, BrowseName: "Bad", TypeId: "x=1" });
        const withId = await readAll([header, goodNode, badTypeId].join("\n"));
        should(withId.records.length).eql(2);
        should(withId.error?.message).eql(
            `demo.jsonl: line 3 (nsu=${DEMO_URI};i=2000): a NodeId identifier must start with i=, s=, g= or b=: x=1`
        );

        const noNodeId = JSON.stringify({ NodeClass: 1, BrowseName: "Bad", TypeId: "i=oops" });
        const withoutId = await readAll([header, noNodeId].join("\n"));
        should(withoutId.records.length).eql(1);
        should(withoutId.error?.message).eql("demo.jsonl: line 2 (no NodeId): not a numeric NodeId identifier: i=oops");
    });

    it("AIP-24 the line number counts blank lines, so it is the line an editor shows", async () => {
        const notJson = await readAll('{"Models":[]}\n\n\n{not json');
        should(notJson.error?.message).match(/^demo\.jsonl: line 4 is not a JSON object: /);

        const crlf = await readAll(`${header}\r\n\r\n${goodNode}\r\n\r\n\r\n{not json\r\n`);
        should(crlf.records.length).eql(2);
        should(crlf.error?.message).match(/^demo\.jsonl: line 6 is not a JSON object: /);

        // a CR alone is a line break too
        const cr = await readAll(`${header}\r\r${goodNode}\r{not json`);
        should(cr.error?.message).match(/^demo\.jsonl: line 4 is not a JSON object: /);

        const badTypeId = JSON.stringify({ NodeId: "i=2000", NodeClass: 1, BrowseName: "Bad", TypeId: "x=1" });
        const notANode = await readAll(`${header}\n\n${goodNode}\n\n${badTypeId}\n`);
        should(notANode.records.length).eql(2);
        should(notANode.error?.message).eql(
            "demo.jsonl: line 5 (i=2000): a NodeId identifier must start with i=, s=, g= or b=: x=1"
        );
    });
});

describe("Annex I NodeIds and QualifiedNames against a namespace table", () => {
    it("AIP-9 a namespace uri the models did not declare is appended to the table", () => {
        const table = demoTable();
        should(table).eql([OPCUA_CORE_NAMESPACE, DEMO_URI]);

        const nodeId = parseAnnexINodeId(`nsu=${OTHER_URI};i=7`, table);
        should(nodeId.namespace).eql(2);
        should(table).eql([OPCUA_CORE_NAMESPACE, DEMO_URI, OTHER_URI]);
        // a second reference to it finds it rather than appending it again
        should(parseAnnexINodeId(`nsu=${OTHER_URI};s=x`, table).namespace).eql(2);
        should(table.length).eql(3);

        const name = parseAnnexIQualifiedName("nsu=urn:example:third;Name", table);
        should(name.namespaceIndex).eql(3);
        should(name.name).eql("Name");
        should(table.length).eql(4);
    });

    it("AIP-10 an empty NodeId is the null NodeId", () => {
        should(parseAnnexINodeId("", demoTable())).equal(NodeId.nullNodeId);
    });

    it("AIP-11 a server prefix is consumed and its index dropped", () => {
        const table = demoTable();
        should(parseAnnexINodeId("svr=0;i=85", table).toString()).eql("ns=0;i=85");
        // a non-zero server index leaves no trace on the NodeId
        should(parseAnnexINodeId(`svr=3;nsu=${DEMO_URI};i=1000`, table).toString()).eql("ns=1;i=1000");
        should(parseAnnexINodeId("svu=urn:some:server;s=Tag", table).toString()).eql("ns=0;s=Tag");
    });

    it("AIP-12 the ns= form is read as an index into the table", () => {
        const table = demoTable();
        const nodeId = parseAnnexINodeId("ns=1;s=Widget", table);
        should(nodeId.namespace).eql(1);
        should(nodeId.identifierType).eql(NodeIdType.STRING);
        should(nodeId.value).eql("Widget");
        should(table.length).eql(2, "the ns= form never grows the table");
    });

    it("AIP-13 refuses a numeric identifier that is not a number, and an unknown identifier kind", () => {
        const table = demoTable();
        should(() => parseAnnexINodeId("i=abc", table)).throw("not a numeric NodeId identifier: i=abc");
        should(() => parseAnnexINodeId(`nsu=${DEMO_URI};i=`, table)).throw(`not a numeric NodeId identifier: nsu=${DEMO_URI};i=`);
        should(() => parseAnnexINodeId("x=1", table)).throw("a NodeId identifier must start with i=, s=, g= or b=: x=1");
        should(() => parseAnnexINodeId("85", table)).throw("a NodeId identifier must start with i=, s=, g= or b=: 85");
    });

    it("AIP-25 a numeric identifier is a UInt32 written in decimal digits only", () => {
        const table = demoTable();
        for (const text of ["i=12abc", "i=1.5", "i=-1", "i=+1", "i= 1", "i=1e3", "i=4294967296", "i=99999999999999999999", "i="]) {
            should(() => parseAnnexINodeId(text, table)).throw(`not a numeric NodeId identifier: ${text}`);
        }
        should(parseAnnexINodeId("i=0", table).value).eql(0);
        should(parseAnnexINodeId("i=4294967295", table).value).eql(4294967295);
        should(parseAnnexINodeId("i=007", table).value).eql(7);
    });

    it("AIP-27 a ByteString identifier is padded base64, and the empty one reads back", () => {
        const table = demoTable();
        for (const text of [
            "b=***",
            "b=AQIDBA",
            "b=AQIDBA=",
            "b=AQ=DBA==",
            "b=AQID BA==",
            "b=AQIDBA===",
            "b=-_8=",
            `nsu=${DEMO_URI};b=@@`
        ]) {
            should(() => parseAnnexINodeId(text, table)).throw(`not a base64 ByteString NodeId identifier: ${text}`);
        }
        should(Buffer.from(parseAnnexINodeId("b=+/8=", table).value as Buffer)).eql(Buffer.from([0xfb, 0xff]));
        should(Buffer.from(parseAnnexINodeId("b=AQI=", table).value as Buffer)).eql(Buffer.from([1, 2]));

        // the writer emits "b=" for an empty ByteString, so the reader takes it back
        const empty = new NodeId(NodeIdType.BYTESTRING, Buffer.alloc(0), 1);
        const text = formatAnnexINodeId(empty, table);
        should(text).eql(`nsu=${DEMO_URI};b=`);
        should(parseAnnexINodeId(text, table)).eql(empty);
    });

    it("AIP-28 a GUID identifier is a whole GUID, and the error names the input", () => {
        const table = demoTable();
        for (const text of [
            "g=not-a-guid",
            "g=72962B91-FA75-4AE6-8D28-B404DC7DAF63junk",
            "g={72962B91-FA75-4AE6-8D28-B404DC7DAF63}",
            `nsu=${DEMO_URI};g=`
        ]) {
            should(() => parseAnnexINodeId(text, table)).throw(`not a GUID NodeId identifier: ${text}`);
        }
        should(parseAnnexINodeId("g=72962b91-fa75-4ae6-8d28-b404dc7daf63", table).value).eql(
            "72962B91-FA75-4AE6-8D28-B404DC7DAF63"
        );
    });

    it("AIP-26 an ns= index is a UInt16", () => {
        const table = demoTable();
        should(parseAnnexINodeId("ns=65535;i=1", table).namespace).eql(65535);
        should(parseAnnexINodeId("ns=0;i=1", table).namespace).eql(0);
        should(() => parseAnnexINodeId("ns=65536;i=1", table)).throw("not a namespace index: ns=65536;i=1");
        should(() => parseAnnexINodeId("ns=70000;s=x", table)).throw("not a namespace index: ns=70000;s=x");

        should(parseAnnexIQualifiedName("ns=65535;Name", table).namespaceIndex).eql(65535);
        should(() => parseAnnexIQualifiedName("ns=70000;Name", table)).throw("not a namespace index: ns=70000;Name");
    });

    it("AIP-14 reads GUID and ByteString identifiers", () => {
        const table = demoTable();
        const guid = parseAnnexINodeId(`nsu=${DEMO_URI};g=72962b91-fa75-4ae6-8d28-b404dc7daf63`, table);
        should(guid.identifierType).eql(NodeIdType.GUID);
        should(guid.namespace).eql(1);
        // the NodeId normalises a GUID to upper case
        should(guid.value).eql("72962B91-FA75-4AE6-8D28-B404DC7DAF63");

        const bytes = parseAnnexINodeId("b=AQIDBA==", table);
        should(bytes.identifierType).eql(NodeIdType.BYTESTRING);
        should(bytes.namespace).eql(0);
        should(Buffer.from(bytes.value as Buffer)).eql(Buffer.from([1, 2, 3, 4]));
    });

    it("AIP-15 writes every identifier kind so that it reads back the same, in ns 0 and in another namespace", () => {
        const table = demoTable();
        for (const namespace of [0, 1]) {
            const cases: Array<[NodeId, string]> = [
                [new NodeId(NodeIdType.NUMERIC, 42, namespace), "i=42"],
                [new NodeId(NodeIdType.STRING, "a;b=c", namespace), "s=a;b=c"],
                [
                    new NodeId(NodeIdType.GUID, "72962B91-FA75-4AE6-8D28-B404DC7DAF63", namespace),
                    "g=72962B91-FA75-4AE6-8D28-B404DC7DAF63"
                ],
                [new NodeId(NodeIdType.BYTESTRING, Buffer.from([0xde, 0xad, 0xbe, 0xef]), namespace), "b=3q2+7w=="]
            ];
            for (const [nodeId, identifier] of cases) {
                const text = formatAnnexINodeId(nodeId, table);
                should(text).eql(namespace === 0 ? identifier : `nsu=${DEMO_URI};${identifier}`);
                should(parseAnnexINodeId(text, table)).eql(nodeId);
            }
        }
        should(table.length).eql(2);
    });

    it("AIP-16 refuses to write a NodeId whose identifier kind or namespace it cannot express", () => {
        const table = demoTable();
        const unknownKind = new NodeId(99 as NodeIdType, "x", 0);
        // the message is built with nodeId.toString(), which itself refuses the unknown kind first
        should(() => formatAnnexINodeId(unknownKind, table)).throw(/invalid identifierType in NodeId : 99/);

        const outside = new NodeId(NodeIdType.NUMERIC, 1, 5);
        should(() => formatAnnexINodeId(outside, table)).throw("no namespace uri for index 5 in a document that declares 2");
    });

    it("AIP-17 reads a QualifiedName: empty, bare, nsu= and ns= prefixed", () => {
        const table = demoTable();
        const empty = parseAnnexIQualifiedName("", table);
        should(empty.namespaceIndex).eql(0);
        should(empty.name).eql(null);

        const bare = parseAnnexIQualifiedName("Server", table);
        should(bare.namespaceIndex).eql(0);
        should(bare.name).eql("Server");

        const nsu = parseAnnexIQualifiedName(`nsu=${DEMO_URI};Widget`, table);
        should(nsu.namespaceIndex).eql(1);
        should(nsu.name).eql("Widget");

        const ns = parseAnnexIQualifiedName("ns=1;Widget", table);
        should(ns.namespaceIndex).eql(1);
        should(ns.name).eql("Widget");

        // the XML "1:Widget" form is not a prefix in Annex I: it is a name in the base namespace
        const xmlForm = parseAnnexIQualifiedName("1:Widget", table);
        should(xmlForm.namespaceIndex).eql(0);
        should(xmlForm.name).eql("1:Widget");
    });

    it("AIP-18 writes a QualifiedName bare in ns 0, nsu= prefixed otherwise, and refuses an index outside the table", () => {
        const table = demoTable();
        should(formatAnnexIQualifiedName(new QualifiedName({ namespaceIndex: 0, name: "Server" }), table)).eql("Server");
        should(formatAnnexIQualifiedName(new QualifiedName({ namespaceIndex: 0, name: null }), table)).eql("");
        should(formatAnnexIQualifiedName(new QualifiedName({ namespaceIndex: 1, name: "Widget" }), table)).eql(
            `nsu=${DEMO_URI};Widget`
        );
        should(() => formatAnnexIQualifiedName(new QualifiedName({ namespaceIndex: 4, name: "Widget" }), table)).throw(
            "no namespace uri for index 4 in a document that declares 2"
        );
    });
});

describe("Annex I node fields to records", () => {
    it("AIP-19 maps RolePermissions, with a namespaced RoleId and a missing Permissions as 0", () => {
        const record = nodeRecordOf({
            NodeId: `nsu=${DEMO_URI};i=1000`,
            NodeClass: 1,
            BrowseName: `nsu=${DEMO_URI};Widget`,
            RolePermissions: [{ RoleId: "i=15656", Permissions: 7 }, { RoleId: `nsu=${DEMO_URI};i=5000` }, { Permissions: 1 }]
        });
        should(record.rolePermissions).eql([
            { roleId: new NodeId(NodeIdType.NUMERIC, 15656, 0), permissions: 7 },
            { roleId: new NodeId(NodeIdType.NUMERIC, 5000, 1), permissions: 0 },
            { roleId: NodeId.nullNodeId, permissions: 1 }
        ]);

        const none = nodeRecordOf({ NodeId: `nsu=${DEMO_URI};i=1001`, NodeClass: 1, BrowseName: "X", RolePermissions: [] });
        should(none.rolePermissions).eql(undefined);
    });

    it("AIP-20 copies AccessRestrictions as text, and ValueRank as written or defaulted", () => {
        const restricted = nodeRecordOf({ NodeId: "i=1", NodeClass: 1, BrowseName: "A", AccessRestrictions: 3 });
        should(restricted.accessRestrictions).eql("3");
        const zero = nodeRecordOf({ NodeId: "i=1", NodeClass: 1, BrowseName: "A", AccessRestrictions: 0 });
        should(zero.accessRestrictions).eql("0");
        const unrestricted = nodeRecordOf({ NodeId: "i=1", NodeClass: 1, BrowseName: "A" });
        should(unrestricted.accessRestrictions).eql(undefined);

        const array = nodeRecordOf({ NodeId: "i=2", NodeClass: 2, BrowseName: "V", DataType: "i=12", ValueRank: 1 });
        should(array.valueRank).eql(1);
        const scalarVariable = nodeRecordOf({ NodeId: "i=2", NodeClass: 2, BrowseName: "V", DataType: "i=12" });
        should(scalarVariable.valueRank).eql(-1);
        const scalarVariableType = nodeRecordOf({ NodeId: "i=3", NodeClass: 16, BrowseName: "VT", DataType: "i=12" });
        should(scalarVariableType.valueRank).eql(-1);
        const object = nodeRecordOf({ NodeId: "i=4", NodeClass: 1, BrowseName: "O" });
        should(object.valueRank).eql(undefined);
    });

    it("AIP-21 maps a structure Definition, its name taken from the BrowseName", () => {
        const record = nodeRecordOf({
            NodeId: `nsu=${DEMO_URI};i=3001`,
            NodeClass: 64,
            BrowseName: `nsu=${DEMO_URI};WidgetData`,
            Definition: {
                Fields: [
                    {
                        Name: "Serial",
                        Description: { t: [["en", "the serial number"]] },
                        DataType: `nsu=${DEMO_URI};i=3000`,
                        ValueRank: 1,
                        ArrayDimensions: "3",
                        MaxStringLength: 32,
                        IsOptional: true
                    },
                    { DataType: "i=12", AllowSubTypes: true },
                    { Name: "Both", DataType: "i=12", IsOptional: false, AllowSubTypes: true },
                    { Name: "Plain" }
                ]
            }
        });
        const definition = record.definition;
        if (!definition) {
            throw new Error("no definition");
        }
        should(definition.name).eql("WidgetData");
        should(definition.isUnion).eql(undefined);
        should(definition.isOptionSet).eql(undefined);
        should(definition.fields.length).eql(4);

        const [serial, unnamed, both, plain] = definition.fields;
        should(serial.name).eql("Serial");
        should(serial.description).eql("the serial number");
        should(serial.dataType).eql(new NodeId(NodeIdType.NUMERIC, 3000, 1));
        should(serial.valueRank).eql(1);
        should(serial.arrayDimensions).eql([3]);
        should(serial.maxStringLength).eql(32);
        should(serial.isOptional).eql(true);
        should(serial.value).eql(undefined);

        should(unnamed.name).eql("", "a field without a Name gets an empty one");
        should(unnamed.isOptional).eql(true, "AllowSubTypes rides isOptional when IsOptional is absent");
        should(Object.hasOwn(unnamed, "description")).eql(false);

        should(both.isOptional).eql(false, "IsOptional wins over AllowSubTypes when both are written");

        should(plain.dataType).eql(undefined);
        should(plain.isOptional).eql(undefined);
        should(plain.arrayDimensions).eql(undefined);
    });

    it("AIP-22 maps a union, an option set and an enumeration Definition", () => {
        const union = nodeRecordOf({
            NodeId: `nsu=${DEMO_URI};i=3002`,
            NodeClass: 64,
            BrowseName: `nsu=${DEMO_URI};Choice`,
            Definition: {
                IsUnion: true,
                Fields: [
                    { Name: "A", DataType: "i=6" },
                    { Name: "B", DataType: "i=12" }
                ]
            }
        });
        should(union.definition?.name).eql("Choice");
        should(union.definition?.isUnion).eql(true);
        should(union.definition?.fields.map((field) => field.name)).eql(["A", "B"]);

        const optionSet = nodeRecordOf({
            NodeId: `nsu=${DEMO_URI};i=3003`,
            NodeClass: 64,
            BrowseName: `nsu=${DEMO_URI};Flags`,
            Definition: {
                IsOptionSet: true,
                Fields: [
                    { Name: "Read", Value: 0 },
                    { Name: "Write", Value: 1 }
                ]
            }
        });
        should(optionSet.definition?.isOptionSet).eql(true);
        should(optionSet.definition?.fields.map((field) => [field.name, field.value])).eql([
            ["Read", 0],
            ["Write", 1]
        ]);

        const enumeration = nodeRecordOf({
            NodeId: `nsu=${DEMO_URI};i=3004`,
            NodeClass: 64,
            BrowseName: `nsu=${DEMO_URI};Colour`,
            Definition: {
                Fields: [
                    { Name: "Red", Value: 1, Description: { t: [["en", "red"]] } },
                    { Name: "Green", Value: 2 }
                ]
            }
        });
        should(enumeration.definition?.name).eql("Colour");
        should(enumeration.definition?.isUnion).eql(undefined);
        should(enumeration.definition?.isOptionSet).eql(undefined);
        should(enumeration.definition?.fields.map((field) => [field.name, field.value, field.description])).eql([
            ["Red", 1, "red"],
            ["Green", 2, undefined]
        ]);
    });

    it("AIP-23 the header record carries the namespace table every node is read against", () => {
        const { record, namespaces } = annexIHeaderRecord({
            Models: [{ ModelUri: DEMO_URI, RequiredModels: [{ ModelUri: OTHER_URI }, { ModelUri: OPCUA_CORE_NAMESPACE }] }]
        });
        should(namespaces).eql([OPCUA_CORE_NAMESPACE, DEMO_URI, OTHER_URI]);
        should(record.namespaceUris).eql(namespaces);
        const node = annexINodeRecord({ NodeId: `nsu=${OTHER_URI};i=1`, NodeClass: 1, BrowseName: "X" }, namespaces);
        should(node.nodeId.namespace).eql(2);
    });
});

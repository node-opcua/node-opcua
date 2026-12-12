// Structure DataTypes defined by <Definition> may depend on each other in a cycle
// (a field whose type is a subtype of the owner, or two structures that refer to each other).
// Loading such a model must complete, and the fields must end up with their schema.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { BinaryStream } from "node-opcua-binary-stream";
import type { ExtensionObject } from "node-opcua-extension-object";
import type { IStructuredTypeSchema } from "node-opcua-factory";
import { describeWithLeakDetector as describe } from "node-opcua-leak-detector";
import { nodesets } from "node-opcua-nodesets";
import should from "should";
import { AddressSpace } from "../dist/api/index.js";
import { generateAddressSpace } from "../nodeJS.js";

const URI = "urn:test:datatype-cycle";
const typeId = (k: number) => 1000 + 4 * k;

interface TypeSpec {
    base?: number;
    // own fields only, as in a real NodeSet (the leading Int32 "a" is added to a type without base)
    fields: [name: string, type: number | "Int32"][];
}

function dataTypeXml(k: number, spec: TypeSpec): string {
    const parent = spec.base === undefined ? "i=22" : `ns=1;i=${typeId(spec.base)}`;
    const baseAttr = spec.base === undefined ? "" : ` BaseDataType="ns=1;i=${typeId(spec.base)}"`;
    const fields = [
        ...(spec.base === undefined ? [`<Field Name="a" DataType="i=6"/>`] : []),
        ...spec.fields.map(([name, type]) =>
            type === "Int32"
                ? `<Field Name="${name}" DataType="i=6"/>`
                : `<Field Name="${name}" DataType="ns=1;i=${typeId(type)}" IsOptional="true"/>`
        )
    ].join("");
    return `<UADataType NodeId="ns=1;i=${typeId(k)}" BrowseName="1:T${k}"><DisplayName>T${k}</DisplayName><References><Reference ReferenceType="HasSubtype" IsForward="false">${parent}</Reference><Reference ReferenceType="HasEncoding">ns=1;i=${typeId(k) + 1}</Reference></References><Definition Name="1:T${k}"${baseAttr}>${fields}</Definition></UADataType>
<UAObject NodeId="ns=1;i=${typeId(k) + 1}" BrowseName="Default Binary"><DisplayName>Default Binary</DisplayName><References><Reference ReferenceType="HasTypeDefinition">i=76</Reference></References></UAObject>
`;
}

function nodeSetXml(types: TypeSpec[]): string {
    return `<?xml version="1.0" encoding="utf-8"?>
<UANodeSet xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xmlns:uax="http://opcfoundation.org/UA/2008/02/Types.xsd" xmlns="http://opcfoundation.org/UA/2011/03/UANodeSet.xsd">
<NamespaceUris><Uri>${URI}</Uri></NamespaceUris>
<Models><Model ModelUri="${URI}" Version="1.0.0" PublicationDate="2020-01-01T00:00:00Z"><RequiredModel ModelUri="http://opcfoundation.org/UA/" Version="1.05.02" PublicationDate="2022-11-01T00:00:00Z"/></Model></Models>
${types.map((spec, k) => dataTypeXml(k, spec)).join("")}</UANodeSet>
`;
}

const models: Record<string, TypeSpec[]> = {
    // T0.next: T1 and T1 is a subtype of T0
    fieldToSub: [{ fields: [["next", 1]] }, { base: 0, fields: [["b", "Int32"]] }],
    // T0.next: T1 and T1.back: T0
    mutual: [{ fields: [["next", 1]] }, { fields: [["back", 0]] }],
    // T0 -> T1 -> T2 -> T0
    threeTypes: [{ fields: [["next", 1]] }, { fields: [["next", 2]] }, { fields: [["next", 0]] }]
};

describe("DataTypes defined by a Definition that depend on each other in a cycle", function (this: Mocha.Suite) {
    this.timeout(20000);

    let tmpFolder: string;
    before(() => {
        tmpFolder = fs.mkdtempSync(path.join(os.tmpdir(), "datatype-cycle-"));
    });
    after(() => {
        fs.rmSync(tmpFolder, { recursive: true, force: true });
    });

    async function load(name: string): Promise<AddressSpace> {
        const file = path.join(tmpFolder, `${name}.xml`);
        fs.writeFileSync(file, nodeSetXml(models[name]), "utf-8");
        const addressSpace = AddressSpace.create();
        await generateAddressSpace(addressSpace, [nodesets.standard, file]);
        return addressSpace;
    }

    function schemaOf(addressSpace: AddressSpace, name: string): IStructuredTypeSchema {
        const dataType = addressSpace.findDataType(name, 1);
        if (!dataType) {
            throw new Error(`cannot find ${name}`);
        }
        const obj = addressSpace.constructExtensionObject(dataType, {});
        return (obj.constructor as unknown as { schema: IStructuredTypeSchema }).schema;
    }

    // name of the schema of a field, or "<none>" if the field has no schema yet
    function fieldSchemaName(schema: IStructuredTypeSchema, fieldName: string): string {
        const field = schema.fields.find((f) => f.name === fieldName);
        if (!field) {
            throw new Error(`cannot find field ${fieldName}`);
        }
        return field.schema ? (field.schema as { name: string }).name : "<none>";
    }

    function roundTrip<T extends ExtensionObject>(obj: T): T {
        const stream = new BinaryStream(obj.binaryStoreSize());
        obj.encode(stream);
        stream.rewind();
        const copy = new (obj.constructor as new (options: object) => T)({});
        copy.decode(stream);
        return copy;
    }

    interface Node0 extends ExtensionObject {
        a: number;
        next: Node1 | null;
    }
    interface Node1 extends ExtensionObject {
        a: number;
        b?: number;
        next?: Node1 | null;
        back?: Node0 | null;
    }

    it("loads a field whose type is a subtype of the owner", async () => {
        const addressSpace = await load("fieldToSub");
        try {
            const t0 = schemaOf(addressSpace, "T0");
            should(fieldSchemaName(t0, "next")).eql("T1");

            const dt1 = addressSpace.findDataType("T1", 1);
            if (!dt1) throw new Error("no T1");
            const dt0 = addressSpace.findDataType("T0", 1);
            if (!dt0) throw new Error("no T0");
            const inner = addressSpace.constructExtensionObject(dt1, { a: 2, b: 3 }) as Node1;
            const outer = addressSpace.constructExtensionObject(dt0, { a: 1, next: inner }) as Node0;
            const copy = roundTrip(outer);
            should(copy.a).eql(1);
            should(copy.next?.a).eql(2);
            should((copy.next as Node1).b).eql(3);
        } finally {
            addressSpace.dispose();
        }
    });

    it("loads two structures that refer to each other", async () => {
        const addressSpace = await load("mutual");
        try {
            const t0 = schemaOf(addressSpace, "T0");
            const t1 = schemaOf(addressSpace, "T1");
            should(fieldSchemaName(t0, "next")).eql("T1");
            should(fieldSchemaName(t1, "back")).eql("T0");

            const dt0 = addressSpace.findDataType("T0", 1);
            const dt1 = addressSpace.findDataType("T1", 1);
            if (!dt0 || !dt1) throw new Error("missing type");
            const leaf = addressSpace.constructExtensionObject(dt0, { a: 3 }) as Node0;
            const inner = addressSpace.constructExtensionObject(dt1, { a: 2, back: leaf }) as Node1;
            const outer = addressSpace.constructExtensionObject(dt0, { a: 1, next: inner }) as Node0;
            const copy = roundTrip(outer);
            should(copy.a).eql(1);
            should(copy.next?.a).eql(2);
            should(copy.next?.back?.a).eql(3);
        } finally {
            addressSpace.dispose();
        }
    });

    it("loads a cycle of three structures", async () => {
        const addressSpace = await load("threeTypes");
        try {
            for (const name of ["T0", "T1", "T2"]) {
                const schema = schemaOf(addressSpace, name);
                should(fieldSchemaName(schema, "next")).not.eql("<none>");
            }
        } finally {
            addressSpace.dispose();
        }
    });
});

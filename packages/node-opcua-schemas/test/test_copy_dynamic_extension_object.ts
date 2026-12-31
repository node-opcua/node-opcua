import { BinaryStream } from "node-opcua-binary-stream";
import { DataTypeFactory } from "node-opcua-factory";
import should from "should";
import {
    type AnyConstructorFunc,
    createDynamicObjectConstructor,
    getOrCreateStructuredTypeSchema,
    InternalTypeDictionary,
    type StructureTypeRaw
} from "../source/index.js";
import { MockProvider } from "./mock_id_provider.js";

type Instance = InstanceType<AnyConstructorFunc>;

/** copies the prototype and the own properties, and does not call the constructor, as lodash.clonedeep does */
function copyDeep<T>(value: T): T {
    if (Array.isArray(value)) {
        return value.map(copyDeep) as T;
    }
    if (value === null || typeof value !== "object") {
        return value;
    }
    const copy = Object.create(Object.getPrototypeOf(value));
    for (const [key, member] of Object.entries(value)) {
        copy[key] = copyDeep(member);
    }
    return copy;
}

function toWire(obj: Instance): Buffer {
    const stream = new BinaryStream(obj.binaryStoreSize());
    obj.encode(stream);
    return stream.buffer;
}

// issue #2077
describe("copy of a dynamic extension object made without its constructor", () => {
    const dataTypeFactory = new DataTypeFactory([]);
    const idProvider = new MockProvider();
    const dict = new InternalTypeDictionary();

    function build(raw: StructureTypeRaw): AnyConstructorFunc {
        dict.addStructureRaw(raw);
        const schema = getOrCreateStructuredTypeSchema(raw.name, dict, dataTypeFactory, idProvider);
        return createDynamicObjectConstructor(schema, dataTypeFactory);
    }

    function checkCopy(original: Instance, empty: Instance) {
        const copy = copyDeep(original);
        should(copy).not.equal(original);
        should(copy.schema).equal(original.schema);
        should(JSON.stringify(copy)).eql(JSON.stringify(original));
        should(copy.toString()).eql(original.toString());
        should(toWire(copy)).eql(toWire(original));
        should(toWire(copy.clone() as Instance)).eql(toWire(original));

        const target = copyDeep(empty);
        target.decode(new BinaryStream(toWire(original)));
        should(JSON.stringify(target)).eql(JSON.stringify(original));
    }

    const Inner = build({
        name: "CopyInner",
        baseType: "ExtensionObject",
        fields: [
            { name: "IVal", fieldType: "opc:Int32" },
            { name: "SName", fieldType: "opc:String" }
        ]
    });

    it("supports a structure", () => {
        checkCopy(new Inner({ iVal: 5, sName: "start" }), new Inner());
    });

    it("supports a structure with an array of structures", () => {
        const Outer = build({
            name: "CopyOuter",
            baseType: "ExtensionObject",
            fields: [
                { name: "One", fieldType: "tns:CopyInner" },
                { name: "Many", fieldType: "tns:CopyInner", isArray: true }
            ]
        });
        checkCopy(new Outer({ one: { iVal: 1, sName: "a" }, many: [{ iVal: 2, sName: "b" }] }), new Outer());
    });

    it("uses the schema of the derived structure, not the one of its base", () => {
        const Derived = build({
            name: "CopyDerived",
            baseType: "tns:CopyInner",
            fields: [{ name: "Extra", fieldType: "opc:Int32" }]
        });
        const derived = new Derived({ iVal: 5, sName: "start", extra: 9 });
        should(derived.toJSON()).eql({ iVal: 5, sName: "start", extra: 9 });
        checkCopy(derived, new Derived());
    });

    it("supports a union", () => {
        const Union = build({
            name: "CopyUnion",
            baseType: "Union",
            fields: [
                { name: "SwitchField", fieldType: "opc:UInt32" },
                { name: "Number", fieldType: "opc:Int32", switchValue: 1 },
                { name: "Inner", fieldType: "tns:CopyInner", switchValue: 2 }
            ]
        });
        checkCopy(new Union({ number: 42 }), new Union());
        checkCopy(new Union({ inner: { iVal: 5, sName: "start" } }), new Union());
    });
});

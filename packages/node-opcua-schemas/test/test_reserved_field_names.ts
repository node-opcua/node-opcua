import { BinaryStream } from "node-opcua-binary-stream";
import { BaseUAObject, DataTypeFactory } from "node-opcua-factory";
import should from "should";
import {
    type AnyConstructorFunc,
    createDynamicObjectConstructor,
    getOrCreateStructuredTypeSchema,
    InternalTypeDictionary,
    type MapDataTypeAndEncodingIdProvider,
    type StructureTypeRaw
} from "../source/index.js";
import { MockProvider } from "./mock_id_provider.js";

// A StructureDefinition may originate from a remote peer. A field whose name is a
// reserved JavaScript property ("__proto__", "constructor", "prototype") must be
// stored as an ordinary own data property on the decoded instance and must never
// alter the instance's prototype chain.
describe("dynamic extension object - reserved structure field names", () => {
    const dataTypeFactory = new DataTypeFactory([]);
    const idProvider: MapDataTypeAndEncodingIdProvider = new MockProvider();
    const dict = new InternalTypeDictionary();

    function build(raw: StructureTypeRaw): AnyConstructorFunc {
        dict.addStructureRaw(raw);
        const schema = getOrCreateStructuredTypeSchema(raw.name, dict, dataTypeFactory, idProvider);
        return createDynamicObjectConstructor(schema, dataTypeFactory);
    }

    it("keeps the prototype chain when a scalar field is named __proto__", () => {
        const Evil = build({
            name: "EvilScalar",
            baseType: "ExtensionObject",
            fields: [{ name: "__proto__", fieldType: "opc:Int32" }]
        });
        const evil = new Evil();
        should(evil instanceof BaseUAObject).eql(true);
        should(typeof (evil as unknown as { encode: unknown }).encode).eql("function");
    });

    it("keeps the prototype chain at construction when an array field is named __proto__", () => {
        const Evil = build({
            name: "EvilArray",
            baseType: "ExtensionObject",
            fields: [{ name: "__proto__", isArray: true, fieldType: "opc:Int32" }]
        });
        const evil = new Evil();
        should(evil instanceof BaseUAObject).eql(true);
        should(typeof (evil as unknown as { encode: unknown }).encode).eql("function");
        should(Object.hasOwn(evil, "__proto__")).eql(true);
    });

    it("keeps the prototype chain when decoding an absent array field named __proto__", () => {
        const Evil = build({
            name: "EvilArrayDecode",
            baseType: "ExtensionObject",
            fields: [{ name: "__proto__", isArray: true, fieldType: "opc:Int32" }]
        });
        const evil = new Evil();
        const wire = Buffer.alloc(4);
        wire.writeUInt32LE(0xffffffff, 0); // null array
        (evil as unknown as { decode: (s: BinaryStream) => void }).decode(new BinaryStream(wire));

        should(evil instanceof BaseUAObject).eql(true);
        should(Object.getOwnPropertyDescriptor(evil, "__proto__")?.value).eql(null);
        // no global pollution
        should((Object.prototype as unknown as Record<string, unknown>).__evil).eql(undefined);
    });

    it("keeps an array field named __proto__ as an own key of toJSON()", () => {
        const Evil = build({
            name: "EvilArrayJson",
            baseType: "ExtensionObject",
            fields: [{ name: "__proto__", isArray: true, fieldType: "opc:Int32" }]
        });
        const json = new Evil().toJSON() as Record<string, unknown>;
        should(Object.getPrototypeOf(json)).equal(Object.prototype);
        should(Object.hasOwn(json, "__proto__")).eql(true);
    });

    it("refuses a field named constructor, which would shadow the class on every instance", () => {
        should(() =>
            build({
                name: "EvilConstructor",
                baseType: "ExtensionObject",
                fields: [{ name: "constructor", fieldType: "opc:Int32" }]
            })
        ).throw(/Unsupported structure field name/);
    });

    it("does not resolve a type name to a member inherited from Object.prototype", () => {
        const dictionary = new InternalTypeDictionary();
        should(dictionary.getStructuredTypesRawByName("tns:constructor")).eql(undefined);
        should(dictionary.getStructuredTypesRawByName("toString")).eql(undefined);
    });

    describe("union", () => {
        type UnionInstance = Omit<InstanceType<AnyConstructorFunc>, "toJSON"> & { toJSON(): Record<string, unknown> };

        const ownValue = (obj: object, name: string) => Object.getOwnPropertyDescriptor(obj, name)?.value;
        const reservedOption = (value: unknown) => Object.fromEntries([["__proto__", value]]);

        function buildUnion(name: string, reservedField: Partial<StructureTypeRaw["fields"][number]>): AnyConstructorFunc {
            return build({
                name,
                baseType: "Union",
                fields: [
                    { name: "SwitchField", fieldType: "opc:UInt32" },
                    { name: "__proto__", fieldType: "opc:Int32", ...reservedField, switchValue: 1 },
                    { name: "Other", fieldType: "opc:Int32", switchValue: 2 }
                ]
            });
        }
        function toWire(union: UnionInstance): Buffer {
            const stream = new BinaryStream(union.binaryStoreSize());
            union.encode(stream);
            return stream.buffer;
        }
        /** the switch value, then the Int32 values */
        function wire(switchValue: number, ...values: number[]): Buffer {
            const buffer = Buffer.alloc(4 + values.length * 4);
            buffer.writeUInt32LE(switchValue, 0);
            values.forEach((value, i) => {
                buffer.writeInt32LE(value, 4 + i * 4);
            });
            return buffer;
        }
        function decodeUnion(Union: AnyConstructorFunc, buffer: Buffer): UnionInstance {
            const union = new Union() as UnionInstance;
            union.decode(new BinaryStream(buffer));
            return union;
        }

        it("has no selected member when it is constructed without options", () => {
            const Union = buildUnion("UnionEmpty", {});
            const union = new Union() as UnionInstance;
            for (const u of [union, union.clone() as UnionInstance]) {
                should(Object.getPrototypeOf(u)).equal(Union.prototype);
                should(ownValue(u, "switchField")).eql(0);
                should(Object.hasOwn(u, "__proto__")).eql(false);
                should(toWire(u)).eql(wire(0));
                should(() => u.toString()).not.throw();
            }
        });

        it("constructs, encodes, decodes and clones a scalar member named __proto__", () => {
            const Union = buildUnion("UnionScalar", {});
            const union = new Union(reservedOption(42)) as UnionInstance;
            const decoded = decodeUnion(Union, wire(1, 42));
            for (const u of [union, decoded, union.clone() as UnionInstance, decoded.clone() as UnionInstance]) {
                should(Object.getPrototypeOf(u)).equal(Union.prototype);
                should(ownValue(u, "switchField")).eql(1);
                should(ownValue(u, "__proto__")).eql(42);
                should(toWire(u)).eql(wire(1, 42));
                should(ownValue(u.toJSON(), "__proto__")).eql(42);
            }
        });

        it("constructs, encodes, decodes and clones an array member named __proto__", () => {
            const Union = buildUnion("UnionArray", { isArray: true });
            const union = new Union(reservedOption([7, 8])) as UnionInstance;
            const decoded = decodeUnion(Union, wire(1, 2, 7, 8));
            for (const u of [union, decoded, union.clone() as UnionInstance, decoded.clone() as UnionInstance]) {
                should(Object.getPrototypeOf(u)).equal(Union.prototype);
                should(Array.from(ownValue(u, "__proto__"))).eql([7, 8]);
                should(toWire(u)).eql(wire(1, 2, 7, 8));
                should(Array.from(ownValue(u.toJSON(), "__proto__"))).eql([7, 8]);
            }
        });

        it("constructs, encodes, decodes and clones a structure member named __proto__", () => {
            build({ name: "UnionInner", baseType: "ExtensionObject", fields: [{ name: "X", fieldType: "opc:Int32" }] });
            const Union = buildUnion("UnionStructure", { fieldType: "tns:UnionInner" });
            const union = new Union(reservedOption({ x: 7 })) as UnionInstance;
            const decoded = decodeUnion(Union, wire(1, 7));
            for (const u of [union, decoded, union.clone() as UnionInstance, decoded.clone() as UnionInstance]) {
                should(Object.getPrototypeOf(u)).equal(Union.prototype);
                should(ownValue(u, "__proto__").x).eql(7);
                should(toWire(u)).eql(wire(1, 7));
                should(ownValue(u.toJSON(), "__proto__")).eql({ x: 7 });
            }
        });

        it("keeps the selected member when the member named __proto__ is not selected", () => {
            const Union = buildUnion("UnionOther", {});
            const union = new Union({ other: 5 }) as UnionInstance;
            const decoded = decodeUnion(Union, wire(2, 5));
            for (const u of [union, decoded, union.clone() as UnionInstance, decoded.clone() as UnionInstance]) {
                should(Object.getPrototypeOf(u)).equal(Union.prototype);
                should(Object.hasOwn(u, "__proto__")).eql(false);
                should(ownValue(u, "other")).eql(5);
                should(toWire(u)).eql(wire(2, 5));
                should(() => u.toString()).not.throw();
            }
        });

        it("accepts a switch field named __proto__", () => {
            const Union = build({
                name: "UnionSwitch",
                baseType: "Union",
                fields: [
                    { name: "__proto__", fieldType: "opc:UInt32" },
                    { name: "Value", fieldType: "opc:Int32", switchValue: 1 }
                ]
            });
            const union = new Union({ value: 3 }) as UnionInstance;
            const decoded = decodeUnion(Union, wire(1, 3));
            for (const u of [union, decoded, decoded.clone() as UnionInstance]) {
                should(Object.getPrototypeOf(u)).equal(Union.prototype);
                should(toWire(u)).eql(wire(1, 3));
                should(ownValue(u.toJSON(), "__proto__")).eql(1);
            }
        });

        it("accepts options whose members are inherited accessors", () => {
            const Union = buildUnion("UnionAccessor", {});
            class Options {
                get other() {
                    return 9;
                }
            }
            const union = new Union(new Options() as unknown as Record<string, unknown>) as UnionInstance;
            should(toWire(union)).eql(wire(2, 9));
        });
    });

    it("clones a structure with a field named __proto__", () => {
        const Structure = build({
            name: "StructureClone",
            baseType: "ExtensionObject",
            fields: [{ name: "__proto__", fieldType: "opc:Int32" }]
        });
        const structure = new Structure(Object.fromEntries([["__proto__", 42]]));
        const clone = structure.clone();
        should(Object.getPrototypeOf(clone)).equal(Structure.prototype);
        should(Object.getOwnPropertyDescriptor(clone, "__proto__")?.value).eql(42);
    });
});

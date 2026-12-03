import should from "should";
import { DataTypeFactory, FieldCategory, getStandardDataTypeFactory, StructuredTypeSchema } from "../dist/index.js";

describe("StructuredTypeSchema", () => {
    let dataTypeFactory: DataTypeFactory;
    beforeEach(() => {
        dataTypeFactory = new DataTypeFactory([getStandardDataTypeFactory()]);
    });

    it("should give a field of unknown type the basic category and then fail to find its builtin type", () => {
        // figureOutFieldCategory falls back to FieldCategory.basic (with a warning)
        // and figureOutSchema then asks for a builtin type that does not exist
        should(
            () =>
                new StructuredTypeSchema({
                    name: "MyStructure1",
                    baseType: "Structure",
                    fields: [{ name: "Field1", fieldType: "NotAKnownType" }],
                    dataTypeFactory
                })
        ).throw(/Cannot find schema for simple type NotAKnownType/);
    });

    it("should use the builtin type of a complex field whose type is not a structure", () => {
        const schema = new StructuredTypeSchema({
            name: "MyStructure2",
            baseType: "Structure",
            fields: [{ name: "Value", fieldType: "Double", category: FieldCategory.complex }],
            dataTypeFactory
        });
        should(schema.fields.length).eql(1);
        should(schema.fields[0].category).eql(FieldCategory.complex);
        should(schema.fields[0].schema).equal(dataTypeFactory.getBuiltInType("Double"));
    });

    it("should throw 'Cannot find Schema for field' when no schema can be resolved for the field category", () => {
        // a category outside FieldCategory leaves figureOutSchema without a schema
        should(
            () =>
                new StructuredTypeSchema({
                    name: "MyStructure3",
                    baseType: "Structure",
                    fields: [{ name: "Field1", fieldType: "NotAKnownType", category: "other" as unknown as FieldCategory }],
                    dataTypeFactory
                })
        ).throw(/Cannot find Schema for field with name Field1 fieldTypeWithoutNS= NotAKnownType with type NotAKnownType/);
    });

    it("should give the basic category to a schema whose name is a builtin type", () => {
        const schema = new StructuredTypeSchema({
            name: "Double",
            baseType: "BaseDataType",
            category: FieldCategory.complex,
            fields: [],
            dataTypeFactory
        });
        should(schema.category).eql(FieldCategory.basic);
    });

    it("should keep the complex category of a schema whose name is not a builtin type", () => {
        const schema = new StructuredTypeSchema({
            name: "MyStructure4",
            baseType: "Structure",
            fields: [],
            dataTypeFactory
        });
        should(schema.category).eql(FieldCategory.complex);
    });

    it("toString should list the name and every field", () => {
        const schema = new StructuredTypeSchema({
            name: "MyStructure5",
            baseType: "Structure",
            fields: [
                { name: "Temperature", fieldType: "Double" },
                { name: "Label", fieldType: "String", isArray: true }
            ],
            dataTypeFactory
        });
        const str = schema.toString();
        should(str).match(/name {11}= MyStructure5/);
        should(str).match(/baseType {7}= Structure/);
        should(str).match(/field {3}= {2}temperature +isArray= false Double/);
        should(str).match(/field {3}= {2}label +isArray= true String/);
    });
});

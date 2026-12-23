import { coerceInt64 } from "node-opcua-basic-types";
import { nodesets } from "node-opcua-nodesets";
import { DataType } from "node-opcua-variant";
import should from "should";

import { AddressSpace, validateDataTypeCorrectness } from "../dist/api/index.js";
import { generateAddressSpace } from "../distNodeJS/index.js";

describe("testing validateDataTypeCorrectness", () => {
    let addressSpace: AddressSpace;

    before(async () => {
        addressSpace = AddressSpace.create();
        const xml_files = [nodesets.standard];
        await generateAddressSpace(addressSpace, xml_files);
        addressSpace.registerNamespace("Private");
        // Create a few variables
        const _namespace = addressSpace.getOwnNamespace();

        const integerDataType = addressSpace.findDataType("Integer")!;
        if (!integerDataType) {
            throw new Error("Cannot find Integer DataType");
        }

        // custom Integer type
        const customTypeNamespace = addressSpace.registerNamespace("http://myorganisation.org/customTypes");
        const _customDataType = customTypeNamespace.createDataType({
            browseName: "INT",
            subtypeOf: "Int16",
            isAbstract: false
        });

        // custom Enumeration type
        const enumeration = addressSpace.findDataType("Enumeration")!;
        const _customEnum = customTypeNamespace.createDataType({
            browseName: "MyEnumeration",
            subtypeOf: enumeration,
            isAbstract: false,
            partialDefinition: [
                {
                    name: "RUNNING",
                    value: coerceInt64(1),
                    description: "The device is running"
                },
                {
                    name: "STOPPED",
                    value: coerceInt64(2),
                    description: "The device is stopped"
                }
            ]
        });
    });
    after(() => {
        if (addressSpace) {
            addressSpace.dispose();
        }
    });
    it("Int16: should accept a DataType.Int16 variant", async () => {
        const dataType = addressSpace.findDataType("Int16")!.nodeId;
        should.exist(dataType);
        validateDataTypeCorrectness(addressSpace, dataType, DataType.Int16, false).should.eql(true);
    });
    it("Int16: should reject a DataType.Int32 variant", async () => {
        const dataType = addressSpace.findDataType("Int16")!.nodeId;
        should.exist(dataType);
        validateDataTypeCorrectness(addressSpace, dataType, DataType.Int32, false).should.eql(false);
    });
    it("Integer: should accept a DataType.Int16 variant", async () => {
        const dataType = addressSpace.findDataType("Integer")!.nodeId;
        should.exist(dataType);
        validateDataTypeCorrectness(addressSpace, dataType, DataType.Int16, false).should.eql(true);
    });
    it("Integer: should accept a DataType.Int32 variant", async () => {
        const dataType = addressSpace.findDataType("Int16")!.nodeId;
        should.exist(dataType);
        validateDataTypeCorrectness(addressSpace, dataType, DataType.Int32, false).should.eql(false);
    });
    it("Integer: should reject a DataType.Double variant", async () => {
        const dataType = addressSpace.findDataType("Int16")!.nodeId;
        should.exist(dataType);
        validateDataTypeCorrectness(addressSpace, dataType, DataType.Double, false).should.eql(false);
    });

    it("Integer: should reject a DataType.ExtensionObject variant", async () => {
        const dataType = addressSpace.findDataType("Int16")!.nodeId;
        should.exist(dataType);
        validateDataTypeCorrectness(addressSpace, dataType, DataType.ExtensionObject, false).should.eql(false);
    });

    it("0:BrokerConnectionTransportDataType: should accept a DataType.ExtensionObject variant", async () => {
        const dataType = addressSpace.findDataType("BrokerConnectionTransportDataType")!.nodeId;
        should.exist(dataType);
        validateDataTypeCorrectness(addressSpace, dataType, DataType.ExtensionObject, false).should.eql(true);
    });
    it("0:BrokerConnectionTransportDataType: should reject a DataType.Int32 variant", async () => {
        const dataType = addressSpace.findDataType("BrokerConnectionTransportDataType")!.nodeId;
        should.exist(dataType);
        validateDataTypeCorrectness(addressSpace, dataType, DataType.Int32, false).should.eql(false);
    });

    it("custom basicType INT(int16): should accept a DataType.Int16 variant", async () => {
        const ns = addressSpace.getNamespaceIndex("http://myorganisation.org/customTypes");
        ns.should.not.eql(-1);
        const dataType = addressSpace.findDataType("INT", ns)!.nodeId;
        should.exist(dataType);
        validateDataTypeCorrectness(addressSpace, dataType, DataType.Int16, false).should.eql(true);
    });
    it("custome basicType INT(int16): should not accept a DataType.Int32 variant", async () => {
        const ns = addressSpace.getNamespaceIndex("http://myorganisation.org/customTypes");
        ns.should.not.eql(-1);
        const dataType = addressSpace.findDataType("INT", ns)!.nodeId;
        should.exist(dataType);
        validateDataTypeCorrectness(addressSpace, dataType, DataType.Int32, false).should.eql(false);
    });
    // Enum
    it("custom Enumeration: should accept a DataType.Int32 variant", async () => {
        const ns = addressSpace.getNamespaceIndex("http://myorganisation.org/customTypes");
        ns.should.not.eql(-1);
        const dataType = addressSpace.findDataType("MyEnumeration", ns)!.nodeId;
        should.exist(dataType);
        validateDataTypeCorrectness(addressSpace, dataType, DataType.Int32, false).should.eql(true);
    });
    it("custom Enumeration: should not accept a DataType.UInt32 variant", async () => {
        const ns = addressSpace.getNamespaceIndex("http://myorganisation.org/customTypes");
        ns.should.not.eql(-1);
        const dataType = addressSpace.findDataType("MyEnumeration", ns)!.nodeId;
        should.exist(dataType);
        validateDataTypeCorrectness(addressSpace, dataType, DataType.UInt32, false).should.eql(false);
    });
    it("custome Enumeration: should not accept a DataType.QualifiedName variant", async () => {
        const ns = addressSpace.getNamespaceIndex("http://myorganisation.org/customTypes");
        ns.should.not.eql(-1);
        const dataType = addressSpace.findDataType("MyEnumeration", ns)!.nodeId;
        should.exist(dataType);
        validateDataTypeCorrectness(addressSpace, dataType, DataType.QualifiedName, false).should.eql(false);
    });

    // Image (-> ImageBMP/ImageGIF/ImageJPG/ImagePNG) is abstract and its members have no
    // built-in encoding of their own: a Variant for any of them is stamped with ByteString,
    // Image's own built-in ancestor - a supertype of Image, never a subtype.
    it("0:Image: should accept a DataType.ByteString variant", async () => {
        const dataType = addressSpace.findDataType("Image")!.nodeId;
        should.exist(dataType);
        validateDataTypeCorrectness(addressSpace, dataType, DataType.ByteString, false).should.eql(true);
    });
    it("0:Image: should reject a DataType.Int32 variant", async () => {
        const dataType = addressSpace.findDataType("Image")!.nodeId;
        should.exist(dataType);
        validateDataTypeCorrectness(addressSpace, dataType, DataType.Int32, false).should.eql(false);
    });

    // The DataType enum's names do not all match the nodeset's browse names: 24 is
    // "Variant" in the enum but "BaseDataType" as a node, 22 is "ExtensionObject" but
    // "Structure". Resolving the incoming type by name therefore threw for any
    // Variant-encoded value, and the escaping exception reached the client as
    // BadInternalError - a server could not even write back a value it had just served.
    it("0:BaseDataType: should accept a DataType.Variant variant", async () => {
        const dataType = addressSpace.findDataType("BaseDataType")!.nodeId;
        should.exist(dataType);
        validateDataTypeCorrectness(addressSpace, dataType, DataType.Variant, false).should.eql(true);
    });
    it("0:BaseDataType: should accept a DataType.Variant variant without throwing", async () => {
        const dataType = addressSpace.findDataType("BaseDataType")!.nodeId;
        (() => validateDataTypeCorrectness(addressSpace, dataType, DataType.Variant, false)).should.not.throw();
    });

    // BaseDataType is the ancestor of every DataType, Structure included: a Variable declared with it
    // (AutoID's LastScanData, for instance) holds a structure as well as a number.
    it("0:BaseDataType: should accept a DataType.ExtensionObject variant", async () => {
        const dataType = addressSpace.findDataType("BaseDataType")!.nodeId;
        validateDataTypeCorrectness(addressSpace, dataType, DataType.ExtensionObject, false).should.eql(true);
    });
    it("0:Structure: should accept a DataType.ExtensionObject variant", async () => {
        const dataType = addressSpace.findDataType("Structure")!.nodeId;
        validateDataTypeCorrectness(addressSpace, dataType, DataType.ExtensionObject, false).should.eql(true);
    });
    it("0:Number, 0:Enumeration, 0:String: should reject a DataType.ExtensionObject variant", async () => {
        for (const name of ["Number", "Enumeration", "String"]) {
            const dataType = addressSpace.findDataType(name)!.nodeId;
            validateDataTypeCorrectness(addressSpace, dataType, DataType.ExtensionObject, false).should.eql(false);
        }
    });

    it("DataType.Null: should accept DataType.Null if allow Null", async () => {
        const ns = addressSpace.getNamespaceIndex("http://myorganisation.org/customTypes");
        ns.should.not.eql(-1);
        const dataType = addressSpace.findDataType("MyEnumeration", ns)!.nodeId;
        should.exist(dataType);
        validateDataTypeCorrectness(addressSpace, dataType, DataType.Null, true).should.eql(true);
    });
});

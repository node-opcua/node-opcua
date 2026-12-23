import fs from "node:fs";
import { BinaryStream } from "node-opcua-binary-stream";
import { coerceLocalizedText, LocalizedText } from "node-opcua-data-model";
import { hexDump } from "node-opcua-debug";
import type { ExtensionObject } from "node-opcua-extension-object";
import { DataTypeFactory, type IBaseUAObject, parameters } from "node-opcua-factory";
import { encode_decode_round_trip_test, type IExtensionObject } from "node-opcua-packet-analyzer/testHelpers.js";
import { DataType, Variant, VariantArrayType } from "node-opcua-variant";
import should from "should";

import { getOrCreateConstructor, parseBinaryXSD } from "../dist/source/index.js";

import { MockProvider } from "./mock_id_provider.js";
import { testFixture } from "./paths.js";

const doDebug = false;

const idProvider = new MockProvider();

// The constructors used in these tests are built at runtime from the .xsd fixtures:
// describe, for the type checker only, the fields that the tests access.
interface WorkOrderLike extends IBaseUAObject {
    assetID: string;
}
interface StructureWithOptionalFieldsLike extends IBaseUAObject {
    optionalInt32?: number;
    optionalStringArray?: string[];
    toJSON(): Record<string, unknown>;
}
interface SystemStateDescriptionLike extends IBaseUAObject {
    state: number;
    toJSON(): Record<string, unknown>;
}
interface ConfigurationLike extends IBaseUAObject {
    internalId: { description: LocalizedText };
}

// ts-lint:disable:no-string-literal
describe("BSHA - Binary Schemas Helper 1", () => {
    let dataTypeFactory: DataTypeFactory;
    let old_schema_helpers_doDebug = false;
    before(async () => {
        const sample_file = testFixture("sample_type.xsd");

        old_schema_helpers_doDebug = parameters.debugSchemaHelper;
        parameters.debugSchemaHelper = true;
        const sample = fs.readFileSync(sample_file, "utf-8");
        dataTypeFactory = new DataTypeFactory([]);
        await parseBinaryXSD(sample, idProvider, dataTypeFactory);
    });

    after(() => {
        parameters.debugSchemaHelper = old_schema_helpers_doDebug;
    });

    it("BSH1 - should parse some structure types", async () => {
        dataTypeFactory.hasStructureByTypeName("WorkOrderType").should.eql(true);
    });
    it("BSH2 - should parse some enumerated types", async () => {
        dataTypeFactory.hasEnumeration("Priority").should.eql(true);
    });
    it("BSH3 - should construct a dynamic object structure", () => {
        const WorkOrderType = getOrCreateConstructor("WorkOrderType", dataTypeFactory);

        const workOrderType = new WorkOrderType({
            assetID: "AssetId1234",

            ID: "00000000-0000-0000-ABCD-000000000000",

            startTime: new Date(),
            statusComments: [
                {
                    actor: "Foo",
                    comment: /* localized text*/ new LocalizedText({ text: "bar" }),
                    timestamp: new Date()
                }
            ]
        }) as WorkOrderLike;

        workOrderType.assetID.should.eql("AssetId1234");
        if (doDebug) {
            console.log(workOrderType.toString());
        }
        encode_decode_round_trip_test(workOrderType, (buffer: Buffer) => {
            if (doDebug) {
                console.log(hexDump(buffer));
            }
            buffer.length.should.equal(66);
        });
    });

    it("BSH4 - should handle StructureWithOptionalFields - 1", () => {
        const StructureWithOptionalFields = getOrCreateConstructor("StructureWithOptionalFields", dataTypeFactory);

        const structureWithOptionalFields1 = new StructureWithOptionalFields({
            mandatoryInt32: 42,
            mandatoryStringArray: ["a"]
        }) as StructureWithOptionalFieldsLike;

        should(structureWithOptionalFields1.optionalInt32).eql(undefined);
        should(structureWithOptionalFields1.optionalStringArray).eql(undefined);

        if (doDebug) {
            console.log(StructureWithOptionalFields.schema);
        }
        encode_decode_round_trip_test(structureWithOptionalFields1, (buffer: Buffer) => {
            if (doDebug) {
                console.log(hexDump(buffer));
            }

            // 32 bits   (4)     => bitfield
            buffer.readInt32LE(0).should.eql(0);
            // 32 bits   (4)     => mandatoryInt32
            buffer.readInt32LE(4).should.eql(42);
            // 32 bits   (4)     => length mandatoryStringArray
            buffer.readInt32LE(8).should.eql(1);
            // 32 bits+1 (5)     => element 1
            buffer.readInt32LE(12).should.eql(1);

            buffer.length.should.equal(17, "expected stream length to be 17 bytes");
        });

        structureWithOptionalFields1.toJSON().should.eql({
            mandatoryInt32: 42,
            mandatoryStringArray: ["a"]
        });
    });
    it("BSH5 - should handle StructureWithOptionalFields - 2", () => {
        const StructureWithOptionalFields = getOrCreateConstructor("StructureWithOptionalFields", dataTypeFactory);
        const structureWithOptionalFields2 = new StructureWithOptionalFields({
            mandatoryInt32: 42,
            mandatoryStringArray: ["h"],
            optionalInt32: 43,
            optionalStringArray: ["a", "b"]
        }) as StructureWithOptionalFieldsLike;

        encode_decode_round_trip_test(structureWithOptionalFields2, (buffer: Buffer) => {
            if (doDebug) {
                console.log(hexDump(buffer));
            }
            // 32 bits   (4)     => bitfield
            buffer.readInt32LE(0).should.eql(3);
            // 32 bits   (4)     => mandatoryInt32
            buffer.readInt32LE(4).should.eql(42);
            // 32 bits   (4)     => optionalInt32
            buffer.readInt32LE(8).should.eql(43);
            // 32 bits   (4)     => length mandatoryStringArray
            // 32 bits+1 (5)     => element 1
            buffer.readInt32LE(12).should.eql(1);
            buffer.readInt32LE(16).should.eql(1);
            // 32 bits   (4)     => length optionalStringArray
            // 32 bits+1 (5)     => element 2
            buffer.readInt32LE(21).should.eql(2);
            buffer.readInt32LE(25).should.eql(1); // length of "a"
            buffer.readInt32LE(30).should.eql(1); // length of "b"
            buffer.length.should.equal(35);
        });
        structureWithOptionalFields2.toJSON().should.eql({
            mandatoryInt32: 42,
            mandatoryStringArray: ["h"],
            optionalInt32: 43,
            optionalStringArray: ["a", "b"]
        });
    });
    it("BSH6 - should handle StructureWithOptionalFields - 13 (all options fields missing)", () => {
        const StructWithOnlyOptionals = getOrCreateConstructor("StructWithOnlyOptionals", dataTypeFactory);
        const unionTest1 = new StructWithOnlyOptionals({
            /* empty */
        });

        encode_decode_round_trip_test(unionTest1, (buffer: Buffer) => {
            buffer.length.should.eql(0);
            if (doDebug) {
                console.log("Buffer = ", hexDump(buffer));
            }
        });
    });
    it("BSH7 - should handle StructureWithOptionalFields - 13 (one field missing)", () => {
        const StructWithOnlyOptionals = getOrCreateConstructor("StructWithOnlyOptionals", dataTypeFactory);
        const unionTest1 = new StructWithOnlyOptionals({
            optionalStringArray: ["Hello", "World"]
        });

        encode_decode_round_trip_test(unionTest1, (buffer: Buffer) => {
            buffer.length.should.eql(26);
            if (doDebug) {
                console.log("Buffer = ", hexDump(buffer));
            }
        });
    });
    it("BSH8 - should handle StructureWithOptionalFields - 13 (one field missing 2)", () => {
        const StructWithOnlyOptionals = getOrCreateConstructor("StructWithOnlyOptionals", dataTypeFactory);
        const unionTest1 = new StructWithOnlyOptionals({
            optionalInt32: 0
        });

        encode_decode_round_trip_test(unionTest1, (buffer: Buffer) => {
            buffer.length.should.eql(8);
            if (doDebug) {
                console.log("Buffer = ", hexDump(buffer));
            }
        });
    });

    it("issue#982 - toJSON should not fail if one field is null", () => {
        const StructureWithOptionalFields = getOrCreateConstructor("StructureWithOptionalFields", dataTypeFactory);
        const structureWithOptionalFields2 = new StructureWithOptionalFields({
            mandatoryInt32: 42,
            mandatoryStringArray: [null],
            optionalInt32: 43,
            optionalStringArray: [null, null]
        }) as StructureWithOptionalFieldsLike;

        structureWithOptionalFields2.toJSON().should.eql({
            mandatoryInt32: 42,
            mandatoryStringArray: [null],
            optionalInt32: 43,
            optionalStringArray: [null, null]
        });

        const v = new Variant({
            dataType: DataType.ExtensionObject,

            arrayType: VariantArrayType.Array,
            value: [null, structureWithOptionalFields2]
        });

        (v.toJSON() as Record<string, unknown>).should.eql({
            dataType: "ExtensionObject",
            arrayType: "Array",
            value: [
                null,
                {
                    mandatoryInt32: 42,
                    optionalInt32: 43,
                    mandatoryStringArray: [null],
                    optionalStringArray: [null, null]
                }
            ]
        });
    });
});

describe("BSHB - Binary Schemas Helper 2", () => {
    let dataTypeFactory: DataTypeFactory;
    let old_schema_helpers_doDebug = false;
    before(async () => {
        const sample_file = testFixture("sample_type1.xsd");

        old_schema_helpers_doDebug = parameters.debugSchemaHelper;
        parameters.debugSchemaHelper = true;
        const sample = fs.readFileSync(sample_file, "utf-8");
        dataTypeFactory = new DataTypeFactory([]);
        await parseBinaryXSD(sample, idProvider, dataTypeFactory);
    });

    after(() => {
        parameters.debugSchemaHelper = old_schema_helpers_doDebug;
    });

    it("BSHB1 - should parse some structure types", async () => {
        dataTypeFactory.hasStructureByTypeName("SystemStateDescriptionDataType").should.eql(true);
    });

    it("BSHB2 - should parse some enumerated types", async () => {
        dataTypeFactory.hasEnumeration("SystemStateDataType").should.eql(true);
    });

    // a const object rather than an enum: an enum is not erasable syntax, so it cannot be run
    // by Node's own type stripping (NATIVE_TS=1 in packages/run_all_mocha_tests.js)
    const SystemStateEnum2 = {
        PRD_1: 1,
        SBY_2: 2,
        ENG_3: 3,
        SDT_4: 4,
        UDT_5: 5,
        NST_6: 6
    } as const;

    it("BSHB3 - should construct a dynamic object structure 1", () => {
        const SystemStateDescriptionDataType = getOrCreateConstructor("SystemStateDescriptionDataType", dataTypeFactory);

        const _SystemState = dataTypeFactory.getEnumeration("SystemStateDataType")!.enumValues;

        const systemStateDescription = new SystemStateDescriptionDataType({
            state: SystemStateEnum2.ENG_3,
            stateDescription: "Hello"
        }) as SystemStateDescriptionLike;
        systemStateDescription.state.should.eql(SystemStateEnum2.ENG_3);

        encode_decode_round_trip_test(systemStateDescription, (buffer: Buffer) => {
            if (doDebug) {
                console.log(hexDump(buffer));
            }

            // 32 bits (4)     => bitfield
            // 32 bits (4)     => state
            // 32 bits + 5 (9) => stateDescription with 5 letter
            buffer.length.should.equal(17);
        });

        systemStateDescription.toJSON().should.eql({
            state: SystemStateEnum2.ENG_3,
            stateDescription: "Hello"
        });
    });
    it("BSHB4 - should construct a dynamic object structure 2", () => {
        const SystemStateDescriptionDataType = getOrCreateConstructor("SystemStateDescriptionDataType", dataTypeFactory);
        const systemStateDescription = new SystemStateDescriptionDataType({
            state: SystemStateEnum2.ENG_3
            // not specified ( can be omitted ) stateDescription: undefined
        });
        encode_decode_round_trip_test(systemStateDescription, (buffer: Buffer) => {
            // 32 bits => bitfield
            // 32 bits => state
            // 0  bits => stateDescription is missing
            buffer.length.should.equal(8);
        });
    });
});

describe("BSHC - Binary Schemas Helper 3 (with bit fields)", () => {
    let dataTypeFactory: DataTypeFactory;
    let old_schema_helpers_doDebug = false;
    before(async () => {
        const sample_file = testFixture("sample_type2.xsd");

        old_schema_helpers_doDebug = parameters.debugSchemaHelper;
        parameters.debugSchemaHelper = true;
        const sample = fs.readFileSync(sample_file, "utf-8");
        dataTypeFactory = new DataTypeFactory([]);
        await parseBinaryXSD(sample, idProvider, dataTypeFactory);
    });

    after(() => {
        parameters.debugSchemaHelper = old_schema_helpers_doDebug;
    });

    it("BSHC1 - should parse ProcessingTimesDataType structure types", async () => {
        dataTypeFactory.hasStructureByTypeName("ProcessingTimesDataType").should.eql(true);
        const ProcessingTimesDataType = dataTypeFactory.getStructureInfoByTypeName("ProcessingTimesDataType");
        ProcessingTimesDataType.schema.name.should.eql("ProcessingTimesDataType");
    });

    it("BSHC2 - should construct a dynamic object structure ProcessingTimesDataType - 1", () => {
        interface ProcessingTimes extends ExtensionObject {
            startTime: Date;
            endTime: Date;
            acquisitionDuration?: number;
            processingDuration?: number;
            toJSON(): Record<string, unknown>;
        }

        const ProcessingTimesDataType = getOrCreateConstructor("ProcessingTimesDataType", dataTypeFactory);

        const refDate = new Date(Date.UTC(2020, 14, 2, 13, 0)).getTime();
        const pojo = {
            endTime: new Date(refDate - 110),
            startTime: new Date(refDate - 150)
        };
        // the constructor is produced at runtime from the schema: only IBaseUAObject is known statically
        const processingTimes = new ProcessingTimesDataType(pojo) as unknown as ProcessingTimes;

        encode_decode_round_trip_test(processingTimes as unknown as IExtensionObject, (buffer: Buffer) => {
            if (doDebug) {
                console.log(hexDump(buffer));
            }
            // 32 bits (4)     => bitfield
            // 64 bits (8)     => startTime
            // 64 bits (8)     => endTime
            buffer.length.should.equal(20);
        });

        processingTimes.toJSON().should.eql({
            endTime: new Date(refDate - 110),
            startTime: new Date(refDate - 150)
        });
    });

    it("BSHC3 - should construct a dynamic object structure ProcessingTimesDataType - 2", () => {
        const ProcessingTimesDataType = getOrCreateConstructor("ProcessingTimesDataType", dataTypeFactory);

        const processingTimes = new ProcessingTimesDataType({
            acquisitionDuration: 1000,
            endTime: new Date(Date.now() - 110),
            processingDuration: 500,
            startTime: new Date(Date.now() - 150)
        });
        encode_decode_round_trip_test(processingTimes, (buffer: Buffer) => {
            // 32 bits (4)     => bitfield
            // 64 bits (8)     => startTime
            // 64 bits (8)     => endTime
            // 64 bits (8)     => acquisitionDuration
            // 64 bits (8)     => processingDuration
            buffer.length.should.equal(36);
        });
    });

    it("BSHC4 - should construct a ConfigurationDataType - 1", () => {
        const ConfigurationDataType = getOrCreateConstructor("ConfigurationDataType", dataTypeFactory);

        const configuration = new ConfigurationDataType({
            externalId: {
                id: "SomeID1",
                major: 1
            },
            internalId: {
                id: "SomeID2",
                major: 1,
                minor: 2,
                version: "Version1",

                description: coerceLocalizedText("Some description")
            },
            lastModified: new Date(Date.now() - 1000),

            hasTransferableDataOnFile: undefined
        }) as ConfigurationLike;
        configuration.internalId.description.should.eql(coerceLocalizedText("Some description"));

        const reloaded = encode_decode_round_trip_test(configuration, (buffer: Buffer) => {
            buffer.length.should.eql(87);
        });
        console.log(reloaded.toString());
        console.log(reloaded.toJSON());
    });

    it("BSHC5 - should construct a ResultDataType - 1", () => {
        const ResultDataType = getOrCreateConstructor("ResultDataType", dataTypeFactory);

        const result = new ResultDataType({
            resultContent: [new Variant({ dataType: DataType.Double, value: 1000 })]
        });
        const reloaded = encode_decode_round_trip_test(result, (buffer: Buffer) => {
            buffer.length.should.eql(35);
        });
        console.log(reloaded.toString());
        console.log(reloaded.toJSON());
    });
});

describe("BSHD - Binary Schemas Helper 4", () => {
    let dataTypeFactory: DataTypeFactory;
    let old_schema_helpers_doDebug = false;
    before(async () => {
        const sample_file = testFixture("sample_type3.xsd");

        old_schema_helpers_doDebug = parameters.debugSchemaHelper;
        parameters.debugSchemaHelper = true;
        const sample = fs.readFileSync(sample_file, "utf-8");
        dataTypeFactory = new DataTypeFactory([]);
        await parseBinaryXSD(sample, idProvider, dataTypeFactory);
    });

    after(() => {
        parameters.debugSchemaHelper = old_schema_helpers_doDebug;
    });

    it("BSHD1 - should parse NodeId2 structure types", async () => {
        dataTypeFactory.hasStructureByTypeName("NodeId2").should.eql(true);
    });

    it("BSHD2 - should construct a dynamic object structure ProcessingTimesDataType - 1", () => {
        //
    });
});

describe("BSHE - Binary Schemas Helper 5 (Union)", () => {
    let dataTypeFactory: DataTypeFactory;
    let old_schema_helpers_doDebug = false;
    before(async () => {
        const sample_file = testFixture("sample_type4.xsd");

        old_schema_helpers_doDebug = parameters.debugSchemaHelper;
        parameters.debugSchemaHelper = true;
        const sample = fs.readFileSync(sample_file, "utf-8");
        dataTypeFactory = new DataTypeFactory([]);
        await parseBinaryXSD(sample, idProvider, dataTypeFactory);
    });

    after(() => {
        parameters.debugSchemaHelper = old_schema_helpers_doDebug;
    });

    it("BSHE1 - should parse ScanData union", async () => {
        const ScanData = getOrCreateConstructor("ScanData", dataTypeFactory);

        const _scanData2a = new ScanData({ byteString: Buffer.allocUnsafe(10) });
        const scanData2b = new ScanData({ switchField: 1, byteString: Buffer.allocUnsafe(10) });
        const _reloaded2b = encode_decode_round_trip_test(scanData2b, (buffer: Buffer) => {
            buffer.length.should.eql(4 + 4 + 10);
        });

        const scanData4a = new ScanData({ string: "Hello" });
        const _reloaded4a = encode_decode_round_trip_test(scanData4a, (buffer: Buffer) => {
            buffer.length.should.eql(4 + 4 + 5);
        });
        const scanData4b = new ScanData({ switchField: 2, string: "Hello" });
        const _reloaded4b = encode_decode_round_trip_test(scanData4b, (buffer: Buffer) => {
            buffer.length.should.eql(4 + 4 + 5);
        });

        const scanData5a = new ScanData({ string: "36" });
        const _reloaded5a = encode_decode_round_trip_test(scanData5a, (buffer: Buffer) => {
            buffer.length.should.eql(10);
        });
        const scanData5b = new ScanData({ switchField: 3, value: 36 });
        const _reloaded5b = encode_decode_round_trip_test(scanData5b, (buffer: Buffer) => {
            buffer.length.should.eql(8);
        });

        const _scanData6a = new ScanData({ custom: { dataType: "Double", value: 36 } });
        const scanData6b = new ScanData({ switchField: 4, custom: { dataType: "Double", value: 36 } });
        const reloaded6b = encode_decode_round_trip_test(scanData6b, (_buffer: Buffer) => {
            // buffer.length.should.eql(35);
        });
        console.log(reloaded6b.toString());
        const reloaded = reloaded6b as unknown as { switchField: number; custom: { dataType: DataType; value: number } };
        reloaded.switchField.should.eql(4);
        reloaded.custom.dataType.should.eql(DataType.Double);
        reloaded.custom.value.should.eql(36);

        const scanData1 = new ScanData({}); // should throw
        const _reloaded1 = encode_decode_round_trip_test(scanData1, (buffer: Buffer) => {
            buffer.length.should.eql(4);
        });
    });
    it("BSHE1b - a union with no selected member is a valid value", async () => {
        const ScanData = getOrCreateConstructor("ScanData", dataTypeFactory);

        const isNullUnion = (union: unknown) => {
            (union as { switchField: number }).switchField.should.eql(0);
            encode_decode_round_trip_test(union as Parameters<typeof encode_decode_round_trip_test>[0], (buffer: Buffer) => {
                buffer.toString("hex").should.eql("00000000");
            });
        };
        isNullUnion(new ScanData());
        isNullUnion(new ScanData({}));
        isNullUnion(new ScanData({ switchField: 0 }));
        isNullUnion(new ScanData({ string: undefined }));
        isNullUnion(new ScanData({ switchField: 0, string: undefined, byteString: null }));
        // a clone is what a server keeps of the value that a client writes
        isNullUnion(new ScanData({}).clone());
        isNullUnion(new ScanData({}).clone().clone());
        JSON.stringify(new ScanData({}).toJSON()).should.eql(JSON.stringify({ switchField: 0 }));
    });
    it("BSHE1c - a union refuses to be encoded when its options do not select a member", async () => {
        const ScanData = getOrCreateConstructor("ScanData", dataTypeFactory);
        const encode = (options: Record<string, unknown>) => () =>
            new ScanData(options).encode(new BinaryStream(Buffer.alloc(100)));

        // no such member
        encode({ switchField: 99 }).should.throw(/Invalid switchValue/);
        // the switch says "nothing", the options hold a value: it is not dropped silently
        encode({ switchField: 0, string: "Hello" }).should.throw(/Invalid switchValue/);
    });
    it("BSHE1d - a structure can hold a union with no selected member", async () => {
        const MyScanResult = getOrCreateConstructor("MyScanResult", dataTypeFactory);
        const result = new MyScanResult({ scanData: { switchField: 0 } });
        for (const object of [result, result.clone() as typeof result]) {
            const reloaded = encode_decode_round_trip_test(object, () => {
                /** */
            });
            (reloaded as unknown as { scanData: { switchField: number } }).scanData.switchField.should.eql(0);
        }
    });
    it("BSHE2 - should parse MyScanResult structure types", async () => {
        dataTypeFactory.hasStructureByTypeName("MyScanResult").should.eql(true);

        const MyScanResult = getOrCreateConstructor("MyScanResult", dataTypeFactory);

        const result = new MyScanResult({
            scanData: {
                string: "36"
            }
        });
        const reloaded = encode_decode_round_trip_test(result, (_buffer: Buffer) => {
            // buffer.length.should.eql(35);
        });
        console.log(reloaded.toString());
        // xx console.log(reloaded.toJSON());
    });

    it("BSHE3 -  should construct a dynamic object structure ProcessingTimesDataType - 1", () => {
        /* */
    });
});

describe("BSSGF - Binary Schemas Helper 5 (DerivedType -1)", () => {
    let dataTypeFactory: DataTypeFactory;
    let old_schema_helpers_doDebug = false;
    before(async () => {
        const sample_file = testFixture("sample_type5.xsd");

        old_schema_helpers_doDebug = parameters.debugSchemaHelper;
        parameters.debugSchemaHelper = true;
        const sample = fs.readFileSync(sample_file, "utf-8");
        dataTypeFactory = new DataTypeFactory([]);
        await parseBinaryXSD(sample, idProvider, dataTypeFactory);
    });

    after(() => {
        parameters.debugSchemaHelper = old_schema_helpers_doDebug;
    });

    it("BSHF1 - should handle RecipeIdExternalDataType", async () => {
        const RecipeIdExternalDataType = getOrCreateConstructor("RecipeIdExternalDataType", dataTypeFactory);

        const data = new RecipeIdExternalDataType({ id: "Id", hash: Buffer.alloc(10) });
        const reloadedData = encode_decode_round_trip_test(data, (buffer: Buffer) => {
            buffer.length.should.eql(4 /* optionalBit*/ + 4 + 4 + 2 + 10);
        });
        console.log(reloadedData.toJSON());
    });
});

describe("BSHG - Binary Schema Helper 6 - Milo", () => {
    let dataTypeFactory: DataTypeFactory;
    let old_schema_helpers_doDebug = false;
    before(async () => {
        const sample_file = testFixture("sample_milo.xsd");

        old_schema_helpers_doDebug = parameters.debugSchemaHelper;
        parameters.debugSchemaHelper = true;
        const sample = fs.readFileSync(sample_file, "utf-8");
        dataTypeFactory = new DataTypeFactory([]);
        await parseBinaryXSD(sample, idProvider, dataTypeFactory);
    });

    after(() => {
        parameters.debugSchemaHelper = old_schema_helpers_doDebug;
    });

    it("BSHG-1 - should handle CustomUnionType", async () => {
        const CustomUnionType = getOrCreateConstructor("CustomUnionType", dataTypeFactory);

        const data1 = new CustomUnionType({ foo: 42 });
        const reloadedData1 = encode_decode_round_trip_test(data1, (buffer: Buffer) => {
            buffer.length.should.eql(4 /* optionalBit*/ + 4 /* UInt32 */);
            const stream = new BinaryStream(buffer);
            stream.readUInt32().should.eql(0x0001);
            stream.readUInt32().should.eql(42);
        });
        console.log(reloadedData1.toJSON());

        const data2 = new CustomUnionType({ bar: "Hello" });
        const _reloadedData2 = encode_decode_round_trip_test(data2, (buffer: Buffer) => {
            buffer.length.should.eql(4 /* optionalBit*/ + 4 /* string length*/ + 5 /* Hello*/);
        });
        console.log(reloadedData1.toJSON());
    });
});

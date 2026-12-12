// Issue 1477: one CODESYS PLC (CODESYS Control Win V3 x64 3.5.22.60) advertises ComplexTypes2017 in its
// ServerProfileArray, and each namespace of its address space describes its data types in a different way.
// The fixture was captured from that server (see the comment at the top of the XML file).
import fs from "node:fs";
import {
    DataTypeExtractStrategy,
    type ExtraDataTypeManager,
    getExtraDataTypeManager,
    resolveDynamicExtensionObject,
    serverImplementsDataTypeDefinition
} from "node-opcua-client-dynamic-extension-object";
import { ReferenceTypeIds, VariableIds } from "node-opcua-constants";
import { AttributeIds, BrowseDirection } from "node-opcua-data-model";
import { DataValue } from "node-opcua-data-value";
import { OpaqueStructure } from "node-opcua-extension-object";
import { describeWithLeakDetector as describe } from "node-opcua-leak-detector";
import { coerceNodeId, NodeId, NodeIdType, resolveNodeId, sameNodeId } from "node-opcua-nodeid";
import { nodesets } from "node-opcua-nodesets";
import { type BrowseDescriptionOptions, BrowseResult } from "node-opcua-service-browse";
import { StatusCodes } from "node-opcua-status-code";
import { DataType, VariantArrayType } from "node-opcua-variant";
import should from "should";
import { AddressSpace, PseudoSession, type UADataType, type UAVariable } from "../dist/api/index.js";
import { generateAddressSpace } from "../distNodeJS/index.js";
import { getAddressSpaceFixture } from "../test_helpers/get_address_space_fixture.js";

const uriB = "CODESYSSPV3/3S/IecVarAccess";
const uriD = "http://opcfoundation.org/UA/DI/";
const uriC = "urn:symbolset:Device:Application:Symbol Set";
// namespace indexes used inside the fixture files: they are mapped to the runtime indexes
const fixtureNamespaceUris = ["", uriB, uriD, uriC];

interface CapturedVariable {
    isArray: boolean;
    binaryEncodingNodeId: string;
    bodies: string[];
    className: string;
    decoded: Record<string, unknown>;
}
type Captured = { serverProfileArray: string[] } & Record<string, unknown>;

const strategies = [
    ["Auto", DataTypeExtractStrategy.Auto],
    ["Lazy", DataTypeExtractStrategy.Lazy]
] as const;

describe("CODESYS address space mixing four ways of describing data types (issue 1477)", () => {
    const captured = JSON.parse(
        fs.readFileSync(getAddressSpaceFixture("nodeset_codesys_hybrid_types.values.json"), "utf-8")
    ) as Captured;
    const variableKeys = Object.keys(captured).filter((k) => /^ns=\d+;[sb]=/.test(k));

    let addressSpace: AddressSpace;

    /** converts a node id string of the fixture (fixture namespace index) to a runtime NodeId */
    function toRuntime(fixtureNodeId: string): NodeId {
        const m = /^ns=(\d+);([sbi])=(.*)$/.exec(fixtureNodeId);
        should(m).not.eql(null);
        const [, fixtureNs, kind, id] = m as RegExpExecArray;
        const ns = addressSpace.getNamespaceIndex(fixtureNamespaceUris[Number(fixtureNs)]);
        should(ns).be.greaterThan(0);
        return coerceNodeId(`ns=${ns};${kind}=${id}`);
    }
    const nsOf = (uri: string) => addressSpace.getNamespaceIndex(uri);
    const dataTypeD = (i: number) => new NodeId(NodeIdType.NUMERIC, i, nsOf(uriD));
    const dataTypeB = (name: string) => toRuntime(`ns=1;s=|type|CODESYS Control Win V3 x64.Application.${name}`);

    // the PLC answers BadAttributeIdInvalid when reading the DataTypeDefinition of the DataTypes of B and D
    function hideDataTypeDefinition(dataType: UADataType): void {
        const original = dataType.readAttribute.bind(dataType);
        dataType.readAttribute = (context, attributeId, indexRange, dataEncoding) =>
            attributeId === AttributeIds.DataTypeDefinition
                ? new DataValue({ statusCode: StatusCodes.BadAttributeIdInvalid })
                : original(context, attributeId, indexRange, dataEncoding);
    }

    beforeEach(async () => {
        addressSpace = AddressSpace.create();
        await generateAddressSpace(addressSpace, [nodesets.standard, getAddressSpaceFixture("nodeset_codesys_hybrid_types.xml")]);

        const profileArray = addressSpace.findNode(
            resolveNodeId(VariableIds.Server_ServerCapabilities_ServerProfileArray)
        ) as UAVariable;
        profileArray.setValueFromSource({
            dataType: DataType.String,
            arrayType: VariantArrayType.Array,
            value: captured.serverProfileArray
        });

        const hidden = [
            ...["BasicTypes", "BasicTypeArray", "StructInStruct", "Colours"].map(dataTypeB),
            ...[6522, 15888, 15889, 6525].map(dataTypeD)
        ];
        for (const nodeId of hidden) {
            const dataType = addressSpace.findNode(nodeId) as UADataType;
            should.exist(dataType);
            hideDataTypeDefinition(dataType);
        }

        // what a client receives off the wire for structures whose DataType it does not know
        for (const key of variableKeys) {
            const info = captured[key] as CapturedVariable;
            const node = addressSpace.findNode(toRuntime(key)) as UAVariable;
            should.exist(node);
            const encodingId = toRuntime(info.binaryEncodingNodeId);
            const opaques = info.bodies.map((body) => new OpaqueStructure(encodingId, Buffer.from(body, "hex")));
            // the address space refuses to hold an OpaqueStructure: answer the read ourselves
            // a fresh DataValue per read: the client rewrites the opaque structures in place
            const makeDataValue = () =>
                new DataValue({
                    value: info.isArray
                        ? { dataType: DataType.ExtensionObject, arrayType: VariantArrayType.Array, value: [...opaques] }
                        : { dataType: DataType.ExtensionObject, value: opaques[0] }
                });
            node.readValueAsync = (async () => makeDataValue()) as UAVariable["readValueAsync"];
        }
    });
    afterEach(async () => {
        await addressSpace.shutdown();
        addressSpace.dispose();
    });

    async function readDataTypeDefinitionStatus(session: PseudoSession, nodeId: NodeId) {
        return await session.read({ nodeId, attributeId: AttributeIds.DataTypeDefinition });
    }

    async function decodeAndCheck(session: PseudoSession, manager: ExtraDataTypeManager, key: string) {
        const info = captured[key] as CapturedVariable;
        const dataValue = await session.read({ nodeId: toRuntime(key), attributeId: AttributeIds.Value });
        const variant = dataValue.value;
        const before = info.isArray ? (variant.value as unknown[]) : [variant.value];
        should(before.length).eql(info.bodies.length);
        for (const v of before) {
            should(v).be.instanceOf(OpaqueStructure);
        }

        await resolveDynamicExtensionObject(session, variant, manager);

        const after = info.isArray ? (variant.value as unknown[]) : [variant.value];
        should(after.length).eql(info.bodies.length);
        const expected = info.isArray ? (info.decoded as unknown as Record<string, unknown>[]) : [info.decoded];
        for (let i = 0; i < after.length; i++) {
            const value = after[i] as object;
            should(value).not.be.instanceOf(OpaqueStructure);
            should(value.constructor.name).eql(info.className);
            should(JSON.parse(JSON.stringify(value))).eql(expected[i]);
        }
    }

    describe("pattern A (namespace 0): dictionary and DataTypeDefinition", () => {
        // the standard nodeset: Opc.Ua dictionary (i=7617) and a DataTypeDefinition on every structure
        it("has the Opc.Ua dictionary under OPCBinarySchema", async () => {
            const session = new PseudoSession(addressSpace);
            const browseResult = await session.browse({
                nodeId: resolveNodeId("OPCBinarySchema_TypeSystem"),
                referenceTypeId: resolveNodeId("HasComponent"),
                browseDirection: BrowseDirection.Forward,
                includeSubtypes: true,
                nodeClassMask: 0,
                resultMask: 63
            });
            const ids = (browseResult.references ?? []).map((r) => r.nodeId.toString());
            should(ids).containEql("ns=0;i=7617");
        });
        it("answers a DataTypeDefinition with fields for BuildInfo", async () => {
            const session = new PseudoSession(addressSpace);
            const dataValue = await readDataTypeDefinitionStatus(session, resolveNodeId("BuildInfo"));
            should(dataValue.statusCode).eql(StatusCodes.Good);
            const definition = dataValue.value.value as { fields: unknown[] };
            should(definition.fields.length).be.greaterThan(0);
        });
    });

    describe("pattern B (IecVarAccess): non-deprecated 1.03 dictionary only", () => {
        // the PLC variables use these types: the dictionary is the only description, DataTypeDefinition is not readable
        const keys = () => variableKeys.filter((k) => k.startsWith("ns=1;"));

        it("has a dictionary without Deprecated property and no readable DataTypeDefinition", async () => {
            const session = new PseudoSession(addressSpace);
            const dictionary = addressSpace.findNode(toRuntime("ns=1;i=10001")) as UAVariable;
            should.exist(dictionary);
            should.not.exist(dictionary.getPropertyByName("Deprecated"));
            for (const name of ["BasicTypes", "BasicTypeArray", "StructInStruct"]) {
                const dataValue = await readDataTypeDefinitionStatus(session, dataTypeB(name));
                should(dataValue.statusCode).eql(StatusCodes.BadAttributeIdInvalid);
            }
        });
        it("has the three structure variables", () => {
            should(keys().length).eql(3);
        });
        for (const [strategyName, strategy] of strategies) {
            for (const name of ["structValue", "structWithArray", "structWithStruct"]) {
                it(`should decode ${name} with the ${strategyName} strategy`, async () => {
                    const key = variableKeys.find((k) => k.endsWith(`.${name}`)) as string;
                    should.exist(key);
                    const session = new PseudoSession(addressSpace);
                    const manager = await getExtraDataTypeManager(session, strategy);
                    await decodeAndCheck(session, manager, key);
                });
            }
        }
    });

    describe("pattern C (symbol set): DataTypeDefinition only", () => {
        // definitions are served and there is no dictionary at all in this namespace
        it("has DataTypeDefinitions with fields and no dictionary", async () => {
            const session = new PseudoSession(addressSpace);
            for (const name of ["BasicTypes", "BasicTypeArray", "StructInStruct"]) {
                const dataValue = await readDataTypeDefinitionStatus(session, toRuntime(`ns=3;s=${name}|type`));
                should(dataValue.statusCode).eql(StatusCodes.Good);
                const definition = dataValue.value.value as { fields: unknown[] };
                should(definition.fields.length).be.greaterThan(0);
            }
            const browseResult = await session.browse({
                nodeId: resolveNodeId("OPCBinarySchema_TypeSystem"),
                referenceTypeId: resolveNodeId("HasComponent"),
                browseDirection: BrowseDirection.Forward,
                includeSubtypes: true,
                nodeClassMask: 0,
                resultMask: 63
            });
            const ns = nsOf(uriC);
            const dictionaries = (browseResult.references ?? []).filter((r) => r.nodeId.namespace === ns);
            should(dictionaries.length).eql(0);
        });
        for (const [strategyName, strategy] of strategies) {
            it(`should decode the two array variables with the ${strategyName} strategy`, async () => {
                const keys = variableKeys.filter((k) => k.startsWith("ns=3;"));
                should(keys.length).eql(2);
                const session = new PseudoSession(addressSpace);
                const manager = await getExtraDataTypeManager(session, strategy);
                for (const key of keys) {
                    await decodeAndCheck(session, manager, key);
                }
            });
        }
    });

    describe("pattern D (DI): deprecated dictionary without DataTypeDefinition", () => {
        // the dictionary says Deprecated = true, but the DataTypeDefinition of its types is not readable either.
        // CODESYS marks the DI dictionary Deprecated yet serves no DataTypeDefinition, so the BSD is the only description.
        // No variable of the PLC uses these types, so the manager is asked for them directly.
        it("reads Deprecated as true and DataTypeDefinition as BadAttributeIdInvalid", async () => {
            const session = new PseudoSession(addressSpace);
            const deprecated = await session.read({ nodeId: toRuntime("ns=2;i=15893"), attributeId: AttributeIds.Value });
            should(deprecated.value.value).eql(true);
            for (const id of [6525, 15888, 15889]) {
                const dataValue = await readDataTypeDefinitionStatus(session, dataTypeD(id));
                should(dataValue.statusCode).eql(StatusCodes.BadAttributeIdInvalid);
            }
        });
    });

    describe("pattern D (DI): the deprecated dictionary is still read", () => {
        const expected = [
            ["ParameterResultDataType", 6525, ["nodePath", "statusCode", "diagnostics"]],
            ["TransferResultErrorDataType", 15888, ["status", "diagnostics"]]
        ] as const;
        for (const [strategyName, strategy] of strategies) {
            for (const [typeName, id, fieldNames] of expected) {
                it(`should know ${typeName} with the ${strategyName} strategy`, async () => {
                    const session = new PseudoSession(addressSpace);
                    const manager = await getExtraDataTypeManager(session, strategy);
                    const info = await manager.getStructureInfoForDataTypeAsync(dataTypeD(id));
                    should.exist(info);
                    should(info.schema.name).eql(typeName);
                    should(info.schema.fields.map((f) => f.name)).eql([...fieldNames]);
                    should(info.constructor).not.eql(null);
                });
            }
            it(`should construct a ParameterResultDataType with the ${strategyName} strategy`, async () => {
                const session = new PseudoSession(addressSpace);
                const manager = await getExtraDataTypeManager(session, strategy);
                const info = await manager.getStructureInfoForDataTypeAsync(dataTypeD(6525));
                const Constructor = info.constructor;
                if (!Constructor) {
                    throw new Error("ParameterResultDataType has no constructor");
                }
                const obj = new Constructor({ statusCode: StatusCodes.Good });
                should.exist(obj);
                should(obj).have.property("nodePath");
                should(obj).have.property("statusCode", StatusCodes.Good);
            });
        }
    });

    describe("a server that pages its Browse answers", () => {
        // the server answers one reference to Browse, whatever requestedMaxReferencesPerNode says,
        // then 100 references per BrowseNext
        function makePagingSession(session: PseudoSession): PseudoSession {
            const pending = new Map<string, BrowseResult["references"]>();
            let counter = 0;
            const page = (references: NonNullable<BrowseResult["references"]>, size: number): BrowseResult => {
                const head = references.slice(0, size);
                const rest = references.slice(size);
                let continuationPoint: Buffer | undefined;
                if (rest.length > 0) {
                    continuationPoint = Buffer.from(`cp${++counter}`);
                    pending.set(continuationPoint.toString(), rest);
                }
                return new BrowseResult({ statusCode: StatusCodes.Good, references: head, continuationPoint });
            };
            const browse = async (arg: unknown): Promise<BrowseResult | BrowseResult[]> => {
                const results = (await session.browse(arg as never)) as BrowseResult | BrowseResult[];
                const paged = (r: BrowseResult) => (r.references?.length ? page(r.references, 1) : r);
                return Array.isArray(results) ? results.map(paged) : paged(results);
            };
            const browseNext = async (arg: unknown): Promise<BrowseResult | BrowseResult[]> => {
                const next = (cp: Buffer) => {
                    const references = pending.get(cp.toString());
                    pending.delete(cp.toString());
                    return page(references ?? [], 100);
                };
                return Array.isArray(arg) ? (arg as Buffer[]).map(next) : next(arg as Buffer);
            };
            return new Proxy(session, {
                get(target, prop) {
                    if (prop === "browse") return browse;
                    if (prop === "browseNext") return browseNext;
                    const value = Reflect.get(target, prop);
                    return typeof value === "function" ? value.bind(target) : value;
                }
            });
        }

        for (const [strategyName, strategy] of strategies) {
            it(`should know the types of B, C and D with the ${strategyName} strategy`, async () => {
                const session = makePagingSession(new PseudoSession(addressSpace));
                const manager = await getExtraDataTypeManager(session, strategy);
                for (const key of variableKeys) {
                    await decodeAndCheck(session as PseudoSession, manager, key);
                }
                for (const [typeName, id] of [
                    ["ParameterResultDataType", 6525],
                    ["TransferResultErrorDataType", 15888]
                ] as const) {
                    const info = await manager.getStructureInfoForDataTypeAsync(dataTypeD(id));
                    should(info.schema.name).eql(typeName);
                }
            });
        }
    });

    describe("decision of serverImplementsDataTypeDefinition", () => {
        const dictionaryB = () => toRuntime("ns=1;i=10001");
        const dictionaryD = () => toRuntime("ns=2;i=6435");

        it("is false on the full address space (B and D need the 1.03 dictionaries)", async () => {
            should(await serverImplementsDataTypeDefinition(new PseudoSession(addressSpace))).eql(false);
        });
        it("is still false without the dictionary of B: D alone forces the 1.03 dictionaries", async () => {
            addressSpace.deleteNode(dictionaryB());
            should(await serverImplementsDataTypeDefinition(new PseudoSession(addressSpace))).eql(false);
        });
        it("is false when no description leads to a DataType and the dictionary is not deprecated", async () => {
            addressSpace.deleteNode(dictionaryD());
            const session = new PseudoSession(addressSpace);
            const hasDescription = resolveNodeId(ReferenceTypeIds.HasDescription);
            const blind = new Proxy(session, {
                get(target, prop) {
                    const value = Reflect.get(target, prop);
                    if (prop !== "browse" || typeof value !== "function") {
                        return typeof value === "function" ? value.bind(target) : value;
                    }
                    return async (arg: BrowseDescriptionOptions | BrowseDescriptionOptions[]) => {
                        const results = (await value.call(target, arg)) as BrowseResult | BrowseResult[];
                        const blinded = (request: BrowseDescriptionOptions, result: BrowseResult) =>
                            request.browseDirection === BrowseDirection.Inverse &&
                            request.referenceTypeId &&
                            sameNodeId(resolveNodeId(request.referenceTypeId), hasDescription)
                                ? new BrowseResult({ statusCode: result.statusCode, references: [] })
                                : result;
                        return Array.isArray(results)
                            ? results.map((r, i) => blinded((arg as BrowseDescriptionOptions[])[i], r))
                            : blinded(arg as BrowseDescriptionOptions, results);
                    };
                }
            });
            should(await serverImplementsDataTypeDefinition(blind)).eql(false);
        });
        it("is true when only A and C are left", async () => {
            addressSpace.deleteNode(dictionaryB());
            addressSpace.deleteNode(dictionaryD());
            should(await serverImplementsDataTypeDefinition(new PseudoSession(addressSpace))).eql(true);
        });
    });
});

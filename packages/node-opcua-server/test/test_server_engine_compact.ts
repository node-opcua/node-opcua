import { type CompactAddressSpace, ContinuationPointManager, SessionContext } from "node-opcua-address-space";
import { makeMockSessionContext } from "node-opcua-address-space/testHelpers.js";
import type { StoreAddressSpace, StoreVariableView } from "node-opcua-address-space-store";
import { AttributeIds, BrowseDirection, NodeClass, ResultMask } from "node-opcua-data-model";
import { DataValue } from "node-opcua-data-value";
import { resolveNodeId } from "node-opcua-nodeid";
import { nodesets } from "node-opcua-nodesets";
import { HistoryReadRequest, ReadRawModifiedDetails } from "node-opcua-service-history";
import { ReadRequest, TimestampsToReturn } from "node-opcua-service-read";
import { makeBrowsePath } from "node-opcua-service-translate-browse-path";
import { WriteValue } from "node-opcua-service-write";
import { StatusCodes } from "node-opcua-status-code";
import { BrowseDescription, CallMethodRequest, ReadValueId } from "node-opcua-types";
import { DataType, Variant } from "node-opcua-variant";
import should from "should";
import { ServerEngine } from "../dist/server_engine.js";

describe("ServerEngine with a compact address space: Read, Write, Browse, Translate, Call and HistoryRead on compact namespaces", function () {
    this.timeout(60000);
    let engine: ServerEngine;
    let compact: CompactAddressSpace;
    let ns: number;
    const context = SessionContext.defaultContext;
    let machineId = "";
    let plantId = "";

    before((done) => {
        engine = new ServerEngine({ applicationUri: "urn:test:compact" });
        engine.initialize({ nodeset_filename: nodesets.standard, compactAddressSpace: true }, () => {
            compact = engine.compactAddressSpace as CompactAddressSpace;
            ns = engine.registerCompactNamespace("urn:test:compact:plant");
            const objects = compact.findNode("ns=0;i=85") as never;
            const plant = compact.addFolder(objects, "Plant");
            const machine = compact.addObject({ browseName: "Machine", organizedBy: plant });
            compact.addVariable({
                nodeId: `ns=${ns};s=Speed`,
                browseName: "Speed",
                componentOf: machine,
                dataType: "Double",
                value: { dataType: DataType.Double, value: 12.5 }
            });
            let reads = 0;
            compact.addVariable({
                nodeId: `ns=${ns};s=Counter`,
                browseName: "Counter",
                componentOf: machine,
                dataType: "UInt32",
                value: { get: () => new Variant({ dataType: DataType.UInt32, value: ++reads }) }
            });
            compact.addVariable({
                nodeId: `ns=${ns};s=Refreshed`,
                browseName: "Refreshed",
                organizedBy: objects,
                dataType: "Double"
            });
            (compact.findNode(`ns=${ns};s=Refreshed`) as unknown as StoreVariableView).bindVariable({
                refreshFunc: (cb) =>
                    setImmediate(() => cb(null, new DataValue({ value: new Variant({ dataType: DataType.Double, value: 42 }) })))
            });
            compact
                .addMethod({
                    nodeId: `ns=${ns};s=Machine.Double`,
                    browseName: "Double",
                    componentOf: machine,
                    inputArguments: [{ name: "x", dataType: resolveNodeId("Double"), valueRank: -1 }],
                    outputArguments: [{ name: "twice", dataType: resolveNodeId("Double"), valueRank: -1 }]
                })
                .bindMethod((inputs) => ({
                    outputArguments: [{ dataType: DataType.Double, value: 2 * (inputs[0].value as number) }]
                }));
            machineId = machine.nodeId.toString();
            plantId = plant.nodeId.toString();
            done();
        });
    });
    after(async () => {
        await engine.shutdown();
    });

    it("registers the compact namespace on both tables, at the same index", () => {
        should(ns).eql(2, "after the UA namespace and the server's own");
        should(engine.addressSpace?.getNamespaceArray().map((n) => n.namespaceUri)).eql(compact.namespaceUris);
    });

    it("reads a compact node through the Read service, with the timestamps asked for", () => {
        const request = new ReadRequest({
            maxAge: 0,
            timestampsToReturn: TimestampsToReturn.Both,
            nodesToRead: [
                { nodeId: `ns=${ns};s=Speed`, attributeId: AttributeIds.Value },
                { nodeId: `ns=${ns};s=Speed`, attributeId: AttributeIds.BrowseName },
                { nodeId: `ns=${ns};s=Counter`, attributeId: AttributeIds.Value },
                { nodeId: `ns=${ns};s=Nope`, attributeId: AttributeIds.Value },
                { nodeId: "ns=0;i=2256", attributeId: AttributeIds.BrowseName }
            ]
        });
        const values = engine.readSync(context, request);
        should(values[0].statusCode).eql(StatusCodes.Good);
        should(values[0].value.value).eql(12.5);
        should(values[0].sourceTimestamp).be.instanceOf(Date);
        should(values[0].serverTimestamp).be.instanceOf(Date);
        should(values[1].value.value.name).eql("Speed");
        should(values[2].value.value).eql(1, "the getter is read");
        should(values[3].statusCode).eql(StatusCodes.BadNodeIdUnknown);
        should(values[4].value.value.name).eql("ServerStatus", "the node objects still answer their namespaces");
    });

    it("refreshes a compact node bound with a refreshFunc before the Read service answers", async () => {
        const request = new ReadRequest({
            maxAge: 0,
            timestampsToReturn: TimestampsToReturn.Both,
            nodesToRead: [{ nodeId: `ns=${ns};s=Refreshed`, attributeId: AttributeIds.Value }]
        });
        await new Promise<void>((resolve, reject) =>
            engine.prepareRead(context, request, (err) => (err ? reject(err) : resolve()))
        );
        const values = engine.readSync(context, request);
        should(values[0].statusCode).eql(StatusCodes.Good);
        should(values[0].value.value).eql(42);
    });

    it("serves the rest of a Read when one bound Variable has no value to give", async () => {
        // a device with nothing to give used to raise an Error out of the refresh, which failed the
        // WHOLE Read: every healthy node of the request lost its value to one bad driver
        const objects = compact.findNode("ns=0;i=85") as never;
        const silent = compact.addVariable({
            nodeId: `ns=${ns};s=Silent`,
            browseName: "Silent",
            organizedBy: objects,
            dataType: "Double"
        }) as unknown as StoreVariableView;
        silent.bindVariable({ refreshFunc: (cb) => setImmediate(() => cb(null)) });
        const request = new ReadRequest({
            maxAge: 0,
            timestampsToReturn: TimestampsToReturn.Both,
            nodesToRead: [
                { nodeId: `ns=${ns};s=Silent`, attributeId: AttributeIds.Value },
                { nodeId: `ns=${ns};s=Speed`, attributeId: AttributeIds.Value }
            ]
        });
        await new Promise<void>((resolve, reject) =>
            engine.prepareRead(context, request, (err) => (err ? reject(err) : resolve()))
        );
        const values = engine.readSync(context, request);
        should(values[0].statusCode).eql(StatusCodes.BadNoDataAvailable, "the device that had nothing");
        should(values[1].value.value).eql(12.5, "the healthy Variable of the same Read");
    });

    it("records the values of a historized Variable and answers HistoryRead", async () => {
        const level = compact.addVariable({
            nodeId: `ns=${ns};s=Level`,
            browseName: "Level",
            organizedBy: compact.findNode("ns=0;i=85") as never,
            dataType: "Double",
            value: { dataType: DataType.Double, value: 0 }
        });
        compact.installHistoricalDataNode(level);
        should(level.historizing).eql(true);
        const start = new Date(Date.now() - 1000);
        for (const value of [1, 2, 3]) {
            await engine.write(context, [
                new WriteValue({
                    nodeId: level.nodeId,
                    attributeId: AttributeIds.Value,
                    value: new DataValue({ value: new Variant({ dataType: DataType.Double, value }), sourceTimestamp: new Date() })
                })
            ]);
            await new Promise((resolve) => setTimeout(resolve, 2));
        }
        // HistoryRead keeps its continuation points in the session
        const historyContext = makeMockSessionContext({ continuationPointManager: new ContinuationPointManager() });
        const [result] = await engine.historyRead(
            historyContext,
            new HistoryReadRequest({
                historyReadDetails: new ReadRawModifiedDetails({
                    startTime: start,
                    endTime: new Date(Date.now() + 1000),
                    numValuesPerNode: 0
                }),
                nodesToRead: [{ nodeId: level.nodeId }],
                timestampsToReturn: TimestampsToReturn.Both
            })
        );
        should(result.statusCode).eql(StatusCodes.Good);
        const values = ((result.historyData as unknown as { dataValues: DataValue[] }).dataValues ?? []).map((d) => d.value.value);
        should(values).eql([1, 2, 3]);
        // a Variable without history
        const [none] = await engine.historyRead(
            historyContext,
            new HistoryReadRequest({
                historyReadDetails: new ReadRawModifiedDetails({ startTime: start, endTime: new Date(), numValuesPerNode: 0 }),
                nodesToRead: [{ nodeId: `ns=${ns};s=Speed` }],
                timestampsToReturn: TimestampsToReturn.Both
            })
        );
        should(none.statusCode).eql(StatusCodes.BadNotReadable);
    });

    it("calls a Method of the compact namespace through the Call service", async () => {
        const [result, wrong] = await engine.call(context, [
            new CallMethodRequest({
                objectId: machineId,
                methodId: `ns=${ns};s=Machine.Double`,
                inputArguments: [new Variant({ dataType: DataType.Double, value: 21 })]
            }),
            new CallMethodRequest({ objectId: machineId, methodId: `ns=${ns};s=Machine.Double`, inputArguments: [] })
        ]);
        should(result.statusCode).eql(StatusCodes.Good);
        should((result.outputArguments ?? [])[0]?.value).eql(42);
        should(wrong.statusCode).eql(StatusCodes.BadArgumentsMissing);
    });

    it("writes a compact node through the Write service", async () => {
        const write = (value: Variant) =>
            engine.write(context, [
                new WriteValue({ nodeId: `ns=${ns};s=Speed`, attributeId: AttributeIds.Value, value: new DataValue({ value }) })
            ]);
        should((await write(new Variant({ dataType: DataType.Double, value: 42 })))[0]).eql(StatusCodes.Good);
        should(
            engine.readSync(
                context,
                new ReadRequest({ nodesToRead: [{ nodeId: `ns=${ns};s=Speed`, attributeId: AttributeIds.Value }] })
            )[0].value.value
        ).eql(42);
        should((await write(new Variant({ dataType: DataType.String, value: "x" })))[0]).eql(StatusCodes.BadTypeMismatch);
    });

    it("browses from the Objects folder into the compact namespace, and on from there", async () => {
        const browse = (nodeId: string) =>
            engine.browse(context, [
                new BrowseDescription({
                    nodeId,
                    browseDirection: BrowseDirection.Forward,
                    referenceTypeId: "ns=0;i=33",
                    includeSubtypes: true,
                    nodeClassMask: 0,
                    resultMask: ResultMask.BrowseName | ResultMask.NodeClass | ResultMask.TypeDefinition | ResultMask.IsForward
                })
            ]);
        const objects = (await browse("ns=0;i=85"))[0];
        should(objects.statusCode).eql(StatusCodes.Good);
        const names = (objects.references ?? []).map((r) => r.browseName.toString());
        should(names).containEql("Server");
        should(names).containEql(`${ns}:Plant`);
        should(names.filter((n) => n === "Server").length).eql(1, "the base namespace references are not doubled");
        const plant = (objects.references ?? []).find((r) => r.browseName.name === "Plant");
        should(plant?.nodeClass).eql(NodeClass.Object);
        should(plant?.typeDefinition.toString()).eql("ns=0;i=61");

        const machines = (await browse(plant?.nodeId.toString() ?? ""))[0];
        should((machines.references ?? []).map((r) => r.browseName.toString())).eql([`${ns}:Machine`]);
        const machine = (await browse(machines.references?.[0].nodeId.toString() ?? ""))[0];
        should((machine.references ?? []).map((r) => r.browseName.name).sort()).eql(["Counter", "Double", "Speed"]);
    });

    it("translates a path from the Objects folder into the compact namespace", async () => {
        const result = await engine.translateBrowsePath(makeBrowsePath("ns=0;i=85", `/${ns}:Plant/${ns}:Machine/${ns}:Speed`));
        should(result.statusCode).eql(StatusCodes.Good);
        should(result.targets?.[0].targetId.toString()).eql(`ns=${ns};s=Speed`);
        const missing = await engine.translateBrowsePath(makeBrowsePath("ns=0;i=85", `/${ns}:Plant/${ns}:Nope`));
        should(missing.statusCode).eql(StatusCodes.BadNoMatch);
        const objectPath = await engine.translateBrowsePath(makeBrowsePath("ns=0;i=85", "/0:Server/0:ServerStatus"));
        should(objectPath.targets?.[0].targetId.toString()).eql("ns=0;i=2256");
    });

    it("instantiates a type in a compact namespace, and a client reaches into the instance", async () => {
        // the two together: instantiate builds the nested typed tree, and Translate follows a path
        // from the instance, whose NodeId only the compact space knows. The members carry the browse
        // name of the type's children, so the path uses namespace 0.
        const instance = compact.instantiate({
            browseName: { namespaceIndex: ns, name: "MyServer" },
            namespaceIndex: ns,
            nodeId: `ns=${ns};s=MyServer`,
            organizedBy: compact.findNode("ns=0;i=85") as never,
            typeDefinition: "ns=0;i=2004"
        });
        should(instance.typeDefinition.toString()).eql("ns=0;i=2004");

        const oneHop = await engine.translateBrowsePath(makeBrowsePath(`ns=${ns};s=MyServer`, ".0:ServerStatus"));
        should(oneHop.statusCode).eql(StatusCodes.Good);
        const twoHops = await engine.translateBrowsePath(makeBrowsePath(`ns=${ns};s=MyServer`, ".0:ServerStatus.0:BuildInfo"));
        should(twoHops.statusCode).eql(StatusCodes.Good);
        should(twoHops.targets?.[0].targetId.toString()).not.eql(oneHop.targets?.[0].targetId.toString());

        const read = await engine.read(context, {
            nodesToRead: [{ nodeId: oneHop.targets?.[0].targetId.toString(), attributeId: AttributeIds.NodeClass }]
        } as never);
        should(read[0].statusCode).eql(StatusCodes.Good);
    });

    it("translates a path whose STARTING node is itself in a compact namespace", async () => {
        // the node objects never knew the start, so their answer is BadNodeIdUnknown rather than
        // BadNoMatch; the compact space holds both ends and must still be asked. A client that
        // translates from a node it already holds takes exactly this path.
        const fromMachine = await engine.translateBrowsePath(makeBrowsePath(machineId, `.${ns}:Speed`));
        should(fromMachine.statusCode).eql(StatusCodes.Good);
        should(fromMachine.targets?.[0].targetId.toString()).eql(`ns=${ns};s=Speed`);

        const twoHops = await engine.translateBrowsePath(makeBrowsePath(plantId, `/${ns}:Machine.${ns}:Speed`));
        should(twoHops.statusCode).eql(StatusCodes.Good);
        should(twoHops.targets?.[0].targetId.toString()).eql(`ns=${ns};s=Speed`);

        // a compact start node with a path that leads nowhere is a miss, not an unknown node
        const miss = await engine.translateBrowsePath(makeBrowsePath(machineId, `.${ns}:Nope`));
        should(miss.statusCode).eql(StatusCodes.BadNoMatch);

        // a node neither space knows is still BadNodeIdUnknown
        const unknown = await engine.translateBrowsePath(makeBrowsePath(`ns=${ns};s=NoSuchNode`, `.${ns}:Speed`));
        should(unknown.statusCode).eql(StatusCodes.BadNodeIdUnknown);
    });
});

/**
 * BY DESIGN: a Read of a compact Variable with no binding builds no view. StoreServices.read answers
 * it from the columns, and refreshValues asks the space the one question that needs no view
 * (StoreAddressSpace#variableToRefresh). A general node finder on the way in built a view per node of
 * every Read and pushed the cache round its ring - on 5000 Variables with a cache of 1000, 0.4 ms
 * and no view became 1.3 ms and a view for each of them - so this suite exists to fail if that ever
 * comes back. The cache here is smaller
 * than the Read on purpose: with a cache large enough to hold them all, a view per node would be a
 * cache hit and the count would not move.
 */
describe("ServerEngine with a compact address space: a Read of unbound Variables builds no view", function () {
    this.timeout(60000);
    const count = 200;
    const context = SessionContext.defaultContext;
    let engine: ServerEngine;
    let compact: CompactAddressSpace;
    let ns: number;

    before((done) => {
        engine = new ServerEngine({ applicationUri: "urn:test:compact:noview" });
        engine.initialize({ nodeset_filename: nodesets.standard, compactAddressSpace: { viewCacheSize: 64 } }, () => {
            compact = engine.compactAddressSpace as CompactAddressSpace;
            ns = engine.registerCompactNamespace("urn:test:compact:noview:plant");
            const objects = compact.findNode("ns=0;i=85") as never;
            for (let i = 0; i < count; i++) {
                compact.addVariable({
                    nodeId: `ns=${ns};s=Plain${i}`,
                    browseName: `Plain${i}`,
                    organizedBy: objects,
                    dataType: "Double",
                    value: { dataType: DataType.Double, value: i }
                });
            }
            // one bound Variable, so the space is in the state where the cheap gate (hasAsyncBindings)
            // is open and `variableToRefresh` has to answer for every node without building a view
            const bound = compact.addVariable({
                nodeId: `ns=${ns};s=Bound`,
                browseName: "Bound",
                organizedBy: objects,
                dataType: "Double"
            }) as unknown as StoreVariableView;
            bound.bindVariable({
                refreshFunc: (cb) => cb(null, new DataValue({ value: new Variant({ dataType: DataType.Double, value: 1 }) }))
            });
            done();
        });
    });
    after(async () => {
        await engine.shutdown();
    });

    const readAll = async () => {
        const request = new ReadRequest({
            maxAge: 0,
            timestampsToReturn: TimestampsToReturn.Both,
            nodesToRead: Array.from({ length: count }, (_, i) => ({
                nodeId: `ns=${ns};s=Plain${i}`,
                attributeId: AttributeIds.Value
            }))
        });
        await new Promise<void>((resolve, reject) =>
            engine.prepareRead(context, request, (err) => (err ? reject(err) : resolve()))
        );
        return engine.readSync(context, request);
    };

    it("builds no view for 200 unbound Variables, with a cache of 64", async () => {
        should(compact.hasAsyncBindings).eql(true, "a binding exists, so the cheap gate is open");
        await readAll(); // the views addVariable made are long gone from a cache of 64
        const before = compact.viewsBuilt;
        const values = await readAll();
        should(values.length).eql(count);
        should(values[7].value.value).eql(7, "the values come from the columns");
        should(compact.viewsBuilt).eql(before, "not one view was built for the Read");
    });

    it("still refreshes the bound Variable, for which one view is right", async () => {
        const request = new ReadRequest({
            maxAge: 0,
            timestampsToReturn: TimestampsToReturn.Both,
            nodesToRead: [{ nodeId: `ns=${ns};s=Bound`, attributeId: AttributeIds.Value }]
        });
        await new Promise<void>((resolve, reject) =>
            engine.prepareRead(context, request, (err) => (err ? reject(err) : resolve()))
        );
        should(engine.readSync(context, request)[0].value.value).eql(1, "the binding was called");
    });
});

/**
 * The bound Variables of a Read: maxAge decided once for the whole Read, one clock for it, and a
 * view for each bound Variable once, not once per Read. `viewCacheSize` is far below the count so
 * that a view built per Read would show.
 */
describe("ServerEngine with a compact address space: Reads of bound Variables", function () {
    this.timeout(60000);
    const count = 50;
    let engine: ServerEngine;
    let compact: CompactAddressSpace;
    let ns: number;
    // counts what each binding was asked, by name
    const calls = new Map<string, number>();
    const context = SessionContext.defaultContext;

    // answers at once, after the clock has moved on, so that a clock read made by a refresh is later
    // than the timestamps the other Variables hold
    const spin = () => {
        const until = Date.now() + 30;
        while (Date.now() < until) {
            /* the clock moves on */
        }
    };
    const bind = (name: string, value: number, answerAfterSpin = true) => {
        const node = compact.addVariable({
            nodeId: `ns=${ns};s=${name}`,
            browseName: name,
            organizedBy: compact.findNode("ns=0;i=85") as never,
            dataType: "Double"
        }) as unknown as StoreVariableView;
        node.bindVariable({
            refreshFunc: (cb) => {
                calls.set(name, (calls.get(name) ?? 0) + 1);
                if (answerAfterSpin) spin();
                cb(null, new DataValue({ value: new Variant({ dataType: DataType.Double, value }) }));
            }
        });
        return node;
    };
    const store = () => (compact as unknown as { store: StoreAddressSpace["store"] }).store;
    const stored = (name: string, serverTimestamp: number) => {
        const index = store().find(resolveNodeId(`ns=${ns};s=${name}`));
        store().values.setScalar(index, DataType.Double, 1, 0, serverTimestamp, serverTimestamp);
    };
    const refresh = (names: string[], maxAge: number) =>
        new Promise<DataValue[]>((resolve, reject) =>
            engine.refreshValues(
                names.map((name) => new ReadValueId({ nodeId: `ns=${ns};s=${name}`, attributeId: AttributeIds.Value })),
                maxAge,
                (err, dataValues) => (err ? reject(err) : resolve(dataValues as DataValue[])),
                context
            )
        );

    before((done) => {
        engine = new ServerEngine({ applicationUri: "urn:test:compact:bound" });
        engine.initialize({ nodeset_filename: nodesets.standard, compactAddressSpace: { viewCacheSize: 16 } }, () => {
            compact = engine.compactAddressSpace as CompactAddressSpace;
            ns = engine.registerCompactNamespace("urn:test:compact:bound:plant");
            done();
        });
    });
    after(async () => {
        await engine.shutdown();
    });
    beforeEach(() => calls.clear());

    it("a maxAge holds for every Variable of a Read, not only the first one", async () => {
        // the stale one is first and its binding takes the clock past the others' timestamps: a clock
        // shared with that read, kept as it was handed out, would have lost the maxAge for the rest
        bind("Stale", 1);
        bind("Fresh1", 2);
        bind("Fresh2", 3);
        stored("Stale", Date.now() - 3600_000);
        stored("Fresh1", Date.now() - 20);
        stored("Fresh2", Date.now() - 20);
        const values = await refresh(["Stale", "Fresh1", "Fresh2"], 5000);
        should(values.length).eql(3);
        should({ stale: calls.get("Stale") ?? 0, fresh1: calls.get("Fresh1") ?? 0, fresh2: calls.get("Fresh2") ?? 0 }).eql({
            stale: 1,
            fresh1: 0,
            fresh2: 0
        });
    });

    it("a maxAge of 0 reads the device every time", async () => {
        bind("Device", 5);
        await refresh(["Device"], 0);
        await refresh(["Device"], 0);
        should(calls.get("Device")).eql(2);
    });

    it("one Read has one ServerTimestamp, for every binding that answers at once", async () => {
        const names = ["Clock1", "Clock2", "Clock3", "Clock4"];
        for (const [i, name] of names.entries()) bind(name, 10 + i);
        const values = await refresh(names, 0);
        should(values.length).eql(4);
        const first = values[0];
        for (const dataValue of values) {
            should(dataValue.serverTimestamp?.getTime()).eql(first.serverTimestamp?.getTime());
            should(dataValue.serverPicoseconds).eql(first.serverPicoseconds);
        }
        should(first.serverTimestamp).not.eql(null);
    });

    it("builds a view for a bound Variable once, however many Reads", async () => {
        const names = Array.from({ length: count }, (_, i) => `Many${i}`);
        for (const name of names) bind(name, 1, false);
        // a ring of 16 forgets the views the additions made
        for (let i = 0; i < 3 * count; i++) {
            compact.findNode(`ns=0;i=${2000 + i}`);
        }
        const before = compact.viewsBuilt;
        await refresh(names, 0);
        const first = compact.viewsBuilt;
        should(first - before).eql(count, "one view for each bound Variable, not a multiple");
        await refresh(names, 0);
        await refresh(names, 0);
        should(compact.viewsBuilt).eql(first, "the later Reads built none");
    });
});

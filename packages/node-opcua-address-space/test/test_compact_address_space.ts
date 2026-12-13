import type { StoreVariableView } from "node-opcua-address-space-store";
import { AttributeIds, NodeClass } from "node-opcua-data-model";
import { DataValue } from "node-opcua-data-value";
import { resolveNodeId } from "node-opcua-nodeid";
import { nodesets } from "node-opcua-nodesets";
import { StatusCodes } from "node-opcua-status-code";
import { DataType, Variant } from "node-opcua-variant";
import should from "should";
import { AddressSpace, type CompactAddressSpace } from "../dist/api/index.js";
import { generateAddressSpace, generateCompactAddressSpace } from "../nodeJS.js";

describe("compact address space: AddressSpace.createCompact and the file loader", function () {
    this.timeout(60000);
    let addressSpace: CompactAddressSpace;

    before(async () => {
        addressSpace = AddressSpace.createCompact({ expectedNodes: 40000 });
        await generateCompactAddressSpace(addressSpace, [nodesets.standard, nodesets.di]);
    });

    it("loads several documents into one store", () => {
        should(addressSpace.nodeCount).be.above(5500, "the standard nodeset and DI together");
        should(addressSpace.namespaceUris).eql(["http://opcfoundation.org/UA/", "http://opcfoundation.org/UA/DI/"]);
        const deviceSet = addressSpace.findNode("ns=1;i=5001");
        should(deviceSet?.browseName.toString()).eql("1:DeviceSet");
        should(deviceSet?.nodeClass).eql(NodeClass.Object);
        should(deviceSet?.findReferences("Organizes", false)[0].node.nodeId.toString()).eql("ns=0;i=85");
    });

    it("answers reads as the object address space does", () => {
        const serverStatus = addressSpace.findNode("ns=0;i=2256");
        should(serverStatus?.readAttribute(null, AttributeIds.BrowseName).value.value.name).eql("ServerStatus");
        const currentTime = serverStatus?.getComponentByName("CurrentTime") as StoreVariableView;
        should(currentTime.readValue().statusCode).eql(StatusCodes.BadWaitingForInitialData);
        currentTime.bindVariable({ get: () => ({ dataType: DataType.DateTime, value: new Date(0) }) as never });
        should(currentTime.readValue().value.value).eql(new Date(0));
    });

    describe("asynchronous bindings", () => {
        const makeVariable = (name: string, accessLevel?: number): StoreVariableView => {
            const objects = addressSpace.findNode("ns=0;i=85") as never;
            return addressSpace.addVariable({
                nodeId: `ns=1;s=Async.${name}`,
                browseName: name,
                organizedBy: objects,
                dataType: "Double",
                ...(accessLevel === undefined ? {} : { accessLevel, userAccessLevel: accessLevel })
            }) as StoreVariableView;
        };
        const readAsync = (v: StoreVariableView, context: never = null as never) =>
            new Promise<DataValue>((resolve, reject) =>
                v.readValueAsync(context, (err, dataValue) => (err ? reject(err) : resolve(dataValue as DataValue)))
            );
        const dv = (value: number) => new DataValue({ value: new Variant({ dataType: DataType.Double, value }) });

        it("delivers the value of a refreshFunc, and a plain read sees it", async () => {
            const v = makeVariable("Refresh");
            should(v.hasAsyncBinding()).eql(false);
            v.bindVariable({ refreshFunc: (cb) => setImmediate(() => cb(null, dv(3.5))) });
            should(v.hasAsyncBinding()).eql(true);
            should(v.readValue().statusCode).eql(StatusCodes.BadWaitingForInitialData);
            const got = await readAsync(v);
            should(got.value.value).eql(3.5);
            should(v.readValue().value.value).eql(3.5);
        });

        it("says whether any Variable of the space waits for a function", async () => {
            // what a Read asks before it looks its nodes up: a space with no such binding costs it
            // nothing. A plain getter is not one of them, since reading the Variable calls it.
            const space = AddressSpace.createCompact({ expectedNodes: 10000 });
            await generateCompactAddressSpace(space, [nodesets.standard]);
            space.namespaceUris.push("urn:test:latch");
            const fresh = (name: string) =>
                space.addVariable({
                    nodeId: `ns=1;s=${name}`,
                    browseName: name,
                    organizedBy: space.findNode("ns=0;i=85") as never,
                    dataType: "Double"
                }) as StoreVariableView;
            should(space.hasAsyncBindings).eql(false);
            fresh("PlainGetter").bindVariable({ get: () => new Variant({ dataType: DataType.Double, value: 1 }) });
            should(space.hasAsyncBindings).eql(false, "reading the Variable calls a plain getter");
            fresh("Refreshed").bindVariable({ refreshFunc: (cb) => cb(null, dv(1)) });
            should(space.hasAsyncBindings).eql(true);
        });

        it("reports the error of a refreshFunc", async () => {
            const v = makeVariable("RefreshFails");
            v.bindVariable({ refreshFunc: (cb) => cb(new Error("boom")) });
            let message = "";
            await readAsync(v).catch((e: Error) => {
                message = e.message;
            });
            should(message).eql("boom");
        });

        it("takes timestamped_get, the name the node objects use for the same function", async () => {
            // namespace_impl tests `options.value.timestamped_get`, so an application that moves a
            // Variable to a compact namespace writes that name. The store took the camel case name
            // only, and a binding written for the node objects was kept and never called.
            const v = makeVariable("SnakeCase");
            should(v.hasAsyncBinding()).eql(false);
            v.bindVariable({ timestamped_get: () => dv(11.5) });
            should(v.hasAsyncBinding()).eql(true);
            const got = await readAsync(v);
            should(got.value.value).eql(11.5);

            const promised = makeVariable("SnakeCasePromised");
            promised.bindVariable({ timestamped_get: async () => dv(13.5) });
            const second = await readAsync(promised);
            should(second.value.value).eql(13.5);
        });

        it("takes a binding given to addVariable, under either name", async () => {
            // addVariable tells a binding from a value by the functions it carries, and the node
            // objects take that binding as `value:` (namespace_impl reads options.value). A binding
            // under the snake case name went down the value path and was dropped without a word.
            const objects = addressSpace.findNode("ns=0;i=85") as never;
            const made = (name: string, value: unknown) =>
                addressSpace.addVariable({
                    nodeId: `ns=1;s=Async.${name}`,
                    browseName: name,
                    organizedBy: objects,
                    dataType: "Double",
                    value: value as never
                }) as StoreVariableView;
            const camel = made("ValueCamel", { timestampedGet: () => dv(17.5) });
            should(camel.hasAsyncBinding()).eql(true);
            should((await readAsync(camel)).value.value).eql(17.5);
            const snake = made("ValueSnake", { timestamped_get: () => dv(19.5) });
            should(snake.hasAsyncBinding()).eql(true);
            should((await readAsync(snake)).value.value).eql(19.5);
        });

        it("moves the timestamps of a value the device gave again", async () => {
            // the same value again is not written again - its listeners have nothing to hear - but the
            // server DID obtain it now (OPC 10000-4), and notBefore is decided on that stamp. Frozen
            // stamps made a point that is polled every second look as if it had never been read since
            // the first time.
            const v = makeVariable("Steady");
            v.bindVariable({ refreshFunc: (cb) => cb(null, dv(5)) });
            const first = await readAsync(v);
            await new Promise((resolve) => setTimeout(resolve, 20));
            const second = await readAsync(v);
            should(second.value.value).eql(5, "the same value");
            should(second.serverTimestamp).be.instanceOf(Date);
            should((second.serverTimestamp as Date).getTime()).be.above(
                (first.serverTimestamp as Date).getTime(),
                "the server obtained the value again"
            );
        });

        it("gives a value recent enough for the read without calling the binding", async () => {
            // what maxAge asks for: two clients reading one point in the same second make one device read
            let reads = 0;
            const v = makeVariable("Cached");
            v.bindVariable({
                refreshFunc: (cb) => {
                    reads += 1;
                    cb(null, dv(8));
                }
            });
            await readAsync(v);
            should(reads).eql(1);
            const recent = { timestamp: new Date(Date.now() - 60000), picoseconds: 0 };
            const held = await new Promise<DataValue>((resolve, reject) =>
                v.readValueAsync(
                    null as never,
                    (err, dataValue) => (err ? reject(err) : resolve(dataValue as DataValue)),
                    undefined,
                    recent
                )
            );
            should(held.value.value).eql(8);
            should(reads).eql(1, "the value held was recent enough: the device was not read again");
            // asking for a value newer than the one held - by one millisecond, so the test does not
            // depend on how fast it runs - goes to the device
            const newerThanHeld = { timestamp: new Date((v.readValue().serverTimestamp as Date).getTime() + 1), picoseconds: 0 };
            await new Promise<DataValue>((resolve, reject) =>
                v.readValueAsync(
                    null as never,
                    (err, dataValue) => (err ? reject(err) : resolve(dataValue as DataValue)),
                    undefined,
                    newerThanHeld
                )
            );
            should(reads).eql(2);
        });

        it("reports BadNoDataAvailable for a refresh that gives no value, and stores it", async () => {
            // a device with nothing to give is a status, not a fault of the server: an Error here
            // failed the whole Read, every other node of the request included
            const v = makeVariable("Nothing");
            v.bindVariable({ refreshFunc: (cb) => cb(null) });
            const got = await readAsync(v);
            should(got.statusCode).eql(StatusCodes.BadNoDataAvailable);
            should(v.readValue().statusCode).eql(StatusCodes.BadNoDataAvailable, "and a plain read says the same");
        });

        it("stores the failure of a refresh, so the next plain read does not say Good", async () => {
            const v = makeVariable("Breaks");
            v.bindVariable({ refreshFunc: (cb) => cb(null, dv(3)) });
            should((await readAsync(v)).value.value).eql(3);
            v.bindVariable(
                {
                    refreshFunc: (cb) => cb(new Error("the device went away"))
                },
                true
            );
            let message = "";
            await readAsync(v).catch((e: Error) => {
                message = e.message;
            });
            should(message).eql("the device went away");
            should(v.readValue().statusCode).eql(StatusCodes.BadNoDataAvailable, "not the value it gave before");
        });

        it("does not store a refresh that lands after its node was deleted", async () => {
            // the store gives the index of a deleted node to the next node added, so a refresh that
            // lands late would write the old device's value into whatever node now holds that index,
            // and tell ITS monitored items about it
            const objects = addressSpace.findNode("ns=0;i=85") as never;
            const doomed = addressSpace.addVariable({
                nodeId: "ns=1;s=Async.Doomed",
                browseName: "Doomed",
                organizedBy: objects,
                dataType: "Double"
            }) as StoreVariableView;
            let release: (() => void) | undefined;
            doomed.bindVariable({
                refreshFunc: (cb) => {
                    release = () => cb(null, dv(999));
                }
            });
            let answered: DataValue | undefined;
            doomed.readValueAsync(null as never, (_err, dataValue) => {
                answered = dataValue;
            });
            const index = doomed.index;
            addressSpace.deleteNode(doomed);
            const taken = addressSpace.addVariable({
                nodeId: "ns=1;s=Async.Taken",
                browseName: "Taken",
                organizedBy: objects,
                dataType: "Double",
                value: { dataType: DataType.Double, value: 1 }
            }) as StoreVariableView;
            should(taken.index).eql(index, "the index of the deleted node was given to this one");
            (release as () => void)();
            should(taken.readValue().value.value).eql(1, "the late refresh did not reach this node");
            should(answered?.statusCode).eql(StatusCodes.BadNodeIdUnknown, "the reader is told the node is gone");
        });

        it("hands out the Bad status a refreshFunc reports, with or without a value", async () => {
            // what a device read that failed gives: a status and nothing else. It must reach the
            // reader as that status, and not as an error about a missing dataValue.
            const bare = makeVariable("RefreshBadBare");
            bare.bindVariable({
                refreshFunc: (cb) => cb(null, new DataValue({ statusCode: StatusCodes.BadCommunicationError }))
            });
            const first = await readAsync(bare);
            should(first.statusCode).eql(StatusCodes.BadCommunicationError);

            const nulled = makeVariable("RefreshBadNull");
            nulled.bindVariable({
                refreshFunc: (cb) =>
                    cb(
                        null,
                        new DataValue({
                            statusCode: StatusCodes.BadDeviceFailure,
                            value: new Variant({ dataType: DataType.Null, value: null })
                        })
                    )
            });
            const second = await readAsync(nulled);
            should(second.statusCode).eql(StatusCodes.BadDeviceFailure);
        });

        it("delivers the value of a timestampedGet, returned or promised", async () => {
            const v = makeVariable("Timestamped");
            v.bindVariable({ timestampedGet: () => dv(7) });
            should((await readAsync(v)).value.value).eql(7);
            should(v.readValue().value.value).eql(7);
            const w = makeVariable("TimestampedPromise");
            w.bindVariable({ timestampedGet: async () => dv(8) });
            should((await readAsync(w)).value.value).eql(8);
            should(w.readValue().value.value).eql(8);
        });

        it("calls the binding once for concurrent reads, and both get the value", async () => {
            const v = makeVariable("Coalesced");
            let calls = 0;
            v.bindVariable({
                refreshFunc: (cb) => {
                    calls++;
                    setTimeout(() => cb(null, dv(11)), 20);
                }
            });
            const [a, b] = await Promise.all([readAsync(v), readAsync(v)]);
            should(calls).eql(1);
            should(a.value.value).eql(11);
            should(b.value.value).eql(11);
            await readAsync(v);
            should(calls).eql(2, "a read after the refresh completed refreshes again");
        });

        it("does not call the binding when the read is denied", async () => {
            const v = makeVariable("Denied", 0x02);
            let calls = 0;
            v.bindVariable({
                refreshFunc: (cb) => {
                    calls++;
                    cb(null, dv(1));
                }
            });
            const got = await readAsync(v);
            should(calls).eql(0);
            should(got.statusCode).eql(StatusCodes.BadNotReadable);
        });
    });
    describe("instantiate", () => {
        const objects = () => addressSpace.findNode("ns=0;i=85") as never;
        const childNames = (node: {
            getComponents(): { browseName: { name?: string | null } }[];
            getProperties(): { browseName: { name?: string | null } }[];
        }) => [...node.getComponents(), ...node.getProperties()].map((c) => c.browseName.name);
        const MANDATORY = { referenceType: "ns=0;i=37", nodeId: "ns=0;i=78" };
        const HAS_ADD_IN = "ns=0;i=17604";

        it("makes an instance of AnalogItemType with its Mandatory EURange", () => {
            const analog = addressSpace.instantiate({
                browseName: "Analog",
                organizedBy: objects(),
                typeDefinition: "ns=0;i=2368",
                dataType: "Double",
                value: { dataType: DataType.Double, value: 12.5 }
            }) as StoreVariableView;
            should(analog.typeDefinition.toString()).eql("ns=0;i=2368");
            should(analog.readValue().value.value).eql(12.5);
            const euRange = analog.getPropertyByName("EURange") as StoreVariableView;
            should(euRange === null).eql(false);
            should(euRange.typeDefinition.toString()).eql("ns=0;i=68");
            should(euRange.readAttribute(null, AttributeIds.DataType).value.value.toString()).eql("ns=0;i=884");
            should(childNames(analog)).not.containEql("InstrumentRange");
        });

        it("makes the nested tree of ServerType", () => {
            const server = addressSpace.instantiate({
                browseName: "MyServer",
                organizedBy: objects(),
                typeDefinition: "ns=0;i=2004"
            });
            should(server.typeDefinition.toString()).eql("ns=0;i=2004");
            const status = server.getComponentByName("ServerStatus") as StoreVariableView;
            should(status === null).eql(false);
            should(status.typeDefinition.toString()).eql("ns=0;i=2138");
            // a member keeps the browse name of the type's child, the namespace included, which is
            // what the classic instantiate does too. A client addresses it as `0:ServerStatus`, and
            // not in the namespace of the instance, so a change here breaks every browse path.
            should(status.browseName.namespaceIndex).eql(0);
            should(childNames(status)).containEql("BuildInfo").containEql("CurrentTime").containEql("State");
            const buildInfo = status.getComponentByName("BuildInfo");
            should(buildInfo === null).eql(false);
            should(buildInfo?.typeDefinition.toString()).eql("ns=0;i=3051");
            should(status.getComponentByName("CurrentTime")?.typeDefinition.toString()).eql("ns=0;i=63");
            should(status.getComponentByName("State")?.typeDefinition.toString()).eql("ns=0;i=63");
            should(childNames(buildInfo as never)).containEql("ProductName");
        });

        it("makes an Optional member only when it is named in optionals", () => {
            const without = addressSpace.instantiate({
                browseName: "NoOptional",
                organizedBy: objects(),
                typeDefinition: "ns=0;i=2004"
            });
            should(without.getComponentByName("GetMonitoredItems") === null).eql(true);
            const withMethod = addressSpace.instantiate({
                browseName: "WithOptional",
                organizedBy: objects(),
                typeDefinition: "ns=0;i=2004",
                optionals: ["GetMonitoredItems"]
            });
            const method = withMethod.getComponentByName("GetMonitoredItems");
            should(method?.nodeClass).eql(NodeClass.Method);
            should(childNames(withMethod)).not.containEql("ResendData");
            should(method?.getPropertyByName("InputArguments") === null).eql(false);
            should(method?.getPropertyByName("OutputArguments") === null).eql(false);
        });

        it("reaches an Optional member deeper in the tree with a dotted name", () => {
            // the node objects keep a nested optionals map and descend it per child
            // (_mandatory_child_or_requested_optional_filter#filterFor), so a dotted path must work
            // here too. MaxSessions is Optional on ServerCapabilitiesType, which is the type of the
            // Mandatory member ServerCapabilities of ServerType.
            const shallow = addressSpace.instantiate({
                browseName: "DottedNo",
                organizedBy: objects(),
                typeDefinition: "ns=0;i=2004"
            });
            const shallowCaps = shallow.getComponentByName("ServerCapabilities");
            should(childNames(shallowCaps as never)).not.containEql("MaxSessions");

            const deep = addressSpace.instantiate({
                browseName: "DottedYes",
                organizedBy: objects(),
                typeDefinition: "ns=0;i=2004",
                optionals: ["ServerCapabilities.MaxSessions"]
            });
            const deepCaps = deep.getComponentByName("ServerCapabilities");
            should(childNames(deepCaps as never)).containEql("MaxSessions");
            // only the member that was asked for: the other Optionals of that level stay out
            should(childNames(deepCaps as never)).not.containEql("MaxSubscriptions");
            // and the dotted name does not make the first segment an Optional of the top level
            should(childNames(deep)).containEql("ServerCapabilities");
        });

        it("never makes a placeholder member", () => {
            const caps = addressSpace.instantiate({
                browseName: "Caps",
                organizedBy: objects(),
                typeDefinition: "ns=0;i=2013",
                optionals: ["<VendorCapability>"]
            });
            should(childNames(caps)).not.containEql("<VendorCapability>");
            should(childNames(caps)).containEql("ServerProfileArray");
        });

        // an ObjectType of the test's own, a subtype of BaseObjectType, in namespace 1
        const makeType = (name: string): never => {
            const index = addressSpace.store.addNode({
                nodeId: resolveNodeId(`ns=1;s=${name}`),
                nodeClass: NodeClass.ObjectType,
                browseName: name,
                browseNameNamespace: 1,
                isAbstract: false
            });
            addressSpace.addReference(addressSpace.viewOf(index), "ns=0;i=45", "ns=0;i=58", false);
            return addressSpace.viewOf(index) as never;
        };
        // the nodeId makeType gives a type of its own: its return is typed `never`, as everything the
        // compact facade hands this file is, so the nodeId comes from the name and not from the node
        const typeNodeId = (name: string) => `ns=1;s=${name}`;
        const addMandatory = (type: never, name: string) =>
            addressSpace.addVariable({
                browseName: { name, namespaceIndex: 1 },
                propertyOf: type,
                dataType: "Double",
                references: [{ referenceType: "ns=0;i=37", nodeId: "ns=0;i=78" }]
            });

        it("gives two instances of one type the same children", () => {
            const type = makeType("SameChildrenType");
            addMandatory(type, "A");
            addMandatory(type, "B");
            const first = addressSpace.instantiate({ browseName: "SameOne", organizedBy: objects(), typeDefinition: type });
            const second = addressSpace.instantiate({ browseName: "SameTwo", organizedBy: objects(), typeDefinition: type });
            should(childNames(first).sort()).eql(["A", "B"]);
            should(childNames(second).sort()).eql(["A", "B"]);
        });

        it("copies the RolePermissions and AccessRestrictions of a member declaration (OPC 10000-3 6.4.2)", () => {
            const type = makeType("GuardedMembersType");
            const guarded = addMandatory(type, "Guarded") as unknown as { index: number };
            const open = addMandatory(type, "Open") as unknown as { index: number };
            const nodes = addressSpace.store.nodes;
            const table = [{ roleId: resolveNodeId("ns=0;i=15680"), permissions: 4129 }];
            nodes.setRolePermissions(guarded.index, table);
            nodes.setAccessRestrictions(guarded.index, 1);

            const instance = addressSpace.instantiate({ browseName: "Guarded1", organizedBy: objects(), typeDefinition: type });
            const memberIndex = (name: string) =>
                (
                    (instance as { getProperties(): { browseName: { name?: string | null }; index: number }[] })
                        .getProperties()
                        .find((p) => p.browseName.name === name) as { index: number }
                ).index;

            const copied = nodes.rolePermissions(memberIndex("Guarded"));
            should(copied).eql(table);
            should(copied).not.equal(nodes.rolePermissions(guarded.index));
            should(nodes.accessRestrictions(memberIndex("Guarded"))).eql(1);
            should(nodes.rolePermissions(memberIndex("Open"))).eql(null);
            should(nodes.accessRestrictions(memberIndex("Open"))).eql(undefined);
            should(nodes.rolePermissions(open.index)).eql(null);
        });

        it("sees a member added to a type after an instance was made", () => {
            const type = makeType("GrowingType");
            addMandatory(type, "First");
            const before = addressSpace.instantiate({ browseName: "GrowBefore", organizedBy: objects(), typeDefinition: type });
            should(childNames(before)).eql(["First"]);
            addMandatory(type, "Second");
            const after = addressSpace.instantiate({ browseName: "GrowAfter", organizedBy: objects(), typeDefinition: type });
            should(childNames(after).sort()).eql(["First", "Second"]);
        });

        it("does not see a member deleted from a type after an instance was made", () => {
            const type = makeType("ShrinkingType");
            addMandatory(type, "Stays");
            const goes = addMandatory(type, "Goes");
            const before = addressSpace.instantiate({ browseName: "ShrinkBefore", organizedBy: objects(), typeDefinition: type });
            should(childNames(before).sort()).eql(["Goes", "Stays"]);
            addressSpace.deleteNode(goes);
            const after = addressSpace.instantiate({ browseName: "ShrinkAfter", organizedBy: objects(), typeDefinition: type });
            should(childNames(after)).eql(["Stays"]);
        });

        it("deletes what it made when a member cannot be made", () => {
            // all of it or none of it: a member whose creation throws used to leave the instance and
            // the members made before it in the store - browsable, never finished - and the nodeId of
            // the instance taken for the rest of the process.
            const type = makeType("RollbackType");
            addMandatory(type, "First");
            addMandatory(type, "Second");
            const nodes = addressSpace.store.nodes;
            const live = () => {
                let n = 0;
                for (let i = 0; i < nodes.count; i++) if (!nodes.isDeleted(i)) n++;
                return n;
            };
            const before = live();
            const store = addressSpace.store;
            const addNode = store.addNode.bind(store);
            let count = 0;
            // the instance, then First, then Second: the third node is the one that fails
            (store as unknown as { addNode: unknown }).addNode = (record: never) => {
                if (++count === 3) throw new Error("boom: this member cannot be made");
                return addNode(record);
            };
            const instance = () =>
                addressSpace.instantiate({
                    nodeId: typeNodeId("RolledBack"),
                    browseName: { name: "RolledBack", namespaceIndex: 1 },
                    organizedBy: objects(),
                    typeDefinition: type
                });
            try {
                should(instance).throw(/this member cannot be made/);
            } finally {
                (store as unknown as { addNode: unknown }).addNode = addNode;
            }
            should(addressSpace.findNode(typeNodeId("RolledBack"))).eql(null, "the instance went with the member");
            should(live()).eql(before, "and so did the member made before the one that failed");
            // the nodeId it had is free again
            should(childNames(instance() as never).sort()).eql(["First", "Second"]);
        });

        describe("the memo of the members of a type", () => {
            const MODELLING_RULE = "ns=0;i=37";
            const MANDATORY_RULE = "ns=0;i=78";
            const instantiateOf = (type: never, browseName: string) =>
                addressSpace.instantiate({ browseName, organizedBy: objects(), typeDefinition: type });
            // a member declaration that is not under any type yet
            const looseObject = (name: string, rule = true) =>
                addressSpace.addObject({
                    browseName: { name, namespaceIndex: 1 },
                    references: rule ? [{ referenceType: MODELLING_RULE, nodeId: MANDATORY_RULE }] : []
                });
            const looseVariable = (name: string, rule = true) =>
                addressSpace.addVariable({
                    browseName: { name, namespaceIndex: 1 },
                    dataType: "Double",
                    references: rule ? [{ referenceType: MODELLING_RULE, nodeId: MANDATORY_RULE }] : []
                });

            it("keeps the memo when a reference that is not a member of any type is added or removed", () => {
                const type = makeType("MemoKeptType");
                addMandatory(type, "A");
                const first = instantiateOf(type, "MemoKept1");
                const second = instantiateOf(type, "MemoKept2");
                const computed = addressSpace.membersComputed;
                should(addressSpace.addReference(first, "Organizes", second)).eql(true);
                should(addressSpace.addReference(first, "ns=0;i=40", second)).eql(true, "a HasTypeDefinition");
                should(addressSpace.removeReference(first, "Organizes", second)).eql(true);
                should(addressSpace.addReference(first, "Organizes", second)).eql(true);
                should(addressSpace.removeReference(first, "Organizes", second)).eql(true);
                should(addressSpace.membersComputed).eql(computed, "no reference of these types changes a member list");
                const third = instantiateOf(type, "MemoKept3");
                should(childNames(third)).eql(["A"]);
                should(addressSpace.membersComputed).eql(
                    computed,
                    "the second instantiate of the type found its members in the memo"
                );
            });

            it("does nothing for a reference that was already there, or that was not", () => {
                const type = makeType("MemoNoopType");
                const member = looseObject("Member");
                should(addressSpace.addReference(type, "ns=0;i=47", member)).eql(true);
                instantiateOf(type, "MemoNoop1");
                const computed = addressSpace.membersComputed;
                should(addressSpace.addReference(type, "ns=0;i=47", member)).eql(false, "there already");
                should(addressSpace.removeReference(type, "ns=0;i=46", member)).eql(false, "never was a HasProperty");
                instantiateOf(type, "MemoNoop2");
                should(addressSpace.membersComputed).eql(computed);
            });

            it("sees a HasComponent added to the type", () => {
                const type = makeType("MemoComponentType");
                addMandatory(type, "Old");
                should(childNames(instantiateOf(type, "MemoComponent1"))).eql(["Old"]);
                should(addressSpace.addReference(type, "ns=0;i=47", looseObject("NewComponent"))).eql(true);
                should(childNames(instantiateOf(type, "MemoComponent2")).sort()).eql(["NewComponent", "Old"]);
            });

            it("sees a HasProperty added to the type", () => {
                const type = makeType("MemoPropertyType");
                addMandatory(type, "Old");
                should(childNames(instantiateOf(type, "MemoProperty1"))).eql(["Old"]);
                should(addressSpace.addReference(type, "ns=0;i=46", looseVariable("NewProperty"))).eql(true);
                should(childNames(instantiateOf(type, "MemoProperty2")).sort()).eql(["NewProperty", "Old"]);
            });

            it("sees a HasProperty added to the type from the inverse side", () => {
                const type = makeType("MemoInverseType");
                should(childNames(instantiateOf(type, "MemoInverse1"))).eql([]);
                should(addressSpace.addReference(looseVariable("Inverse"), "ns=0;i=46", type, false)).eql(true);
                should(childNames(instantiateOf(type, "MemoInverse2"))).eql(["Inverse"]);
            });

            it("sees a member whose link to the type is written at the member's creation", () => {
                // `references:` writes both ends itself, where addReference also drops the member
                // list of the node it changed. A member declared that way was there for
                // getProperties() and missing from the next instantiate, for as long as the process
                // ran, which is how a nodeset-shaped declaration (an inverse HasProperty plus the
                // modelling rule, both at creation) is written by hand.
                const type = makeType("MemoAtCreationType");
                should(childNames(instantiateOf(type, "MemoAtCreation1"))).eql([], "the empty list is memoised");
                addressSpace.addVariable({
                    browseName: { name: "AtCreation", namespaceIndex: 1 },
                    dataType: "Double",
                    references: [
                        { referenceType: "ns=0;i=46", isForward: false, nodeId: type },
                        { referenceType: MODELLING_RULE, nodeId: MANDATORY_RULE }
                    ]
                });
                should(childNames(type)).eql(["AtCreation"], "the type carries the member");
                should(childNames(instantiateOf(type, "MemoAtCreation2"))).eql(["AtCreation"], "and so does a new instance");
            });

            it("keeps the memo when a node is created with a modelling rule of its own", () => {
                // the rule of a node written at its creation can only be in the member list of the
                // parent of that node, and the link to that parent drops that list in the same add.
                // Clearing the whole memo for it would cost an instance declaration one clear for
                // every member it copies, since each of those carries the rule of the type.
                const type = makeType("MemoOwnRuleType");
                addMandatory(type, "A");
                should(childNames(instantiateOf(type, "MemoOwnRule1"))).eql(["A"]);
                const computed = addressSpace.membersComputed;
                looseObject("MemoOwnRuleLoose");
                should(childNames(instantiateOf(type, "MemoOwnRule2"))).eql(["A"]);
                should(addressSpace.membersComputed).eql(computed, "no member list was computed again");
            });

            it("sees a member of a supertype once a HasSubtype makes it one", () => {
                const base = makeType("MemoBaseType");
                addMandatory(base, "Inherited");
                const type = makeType("MemoSubType");
                should(childNames(instantiateOf(type, "MemoSub1"))).eql([]);
                // the type was a subtype of BaseObjectType: it becomes one of the base
                should(addressSpace.removeReference(type, "ns=0;i=45", "ns=0;i=58", false)).eql(true);
                should(addressSpace.addReference(type, "ns=0;i=45", base, false)).eql(true);
                should(childNames(instantiateOf(type, "MemoSub2"))).eql(["Inherited"]);
            });

            it("sees a modelling rule added to a member", () => {
                const type = makeType("MemoRuleType");
                const member = looseVariable("Ruled", false);
                should(addressSpace.addReference(type, "ns=0;i=46", member)).eql(true);
                should(childNames(instantiateOf(type, "MemoRule1"))).eql([], "no rule: not copied");
                should(addressSpace.addReference(member, MODELLING_RULE, MANDATORY_RULE)).eql(true);
                should(childNames(instantiateOf(type, "MemoRule2"))).eql(["Ruled"], "Mandatory now: copied");
            });

            it("does not see a HasComponent removed from the type", () => {
                const type = makeType("MemoRemovedType");
                addMandatory(type, "Stays");
                const goes = looseObject("Goes");
                should(addressSpace.addReference(type, "ns=0;i=47", goes)).eql(true);
                should(childNames(instantiateOf(type, "MemoRemoved1")).sort()).eql(["Goes", "Stays"]);
                should(addressSpace.removeReference(type, "ns=0;i=47", goes)).eql(true);
                should(childNames(instantiateOf(type, "MemoRemoved2"))).eql(["Stays"]);
            });
        });

        it("refuses an abstract type, and names it", () => {
            should(() =>
                addressSpace.instantiate({ browseName: "Abstract", organizedBy: objects(), typeDefinition: "ns=0;i=62" })
            ).throw(/BaseVariableType.*abstract/);
        });

        it("refuses a node that is not a type", () => {
            should(() =>
                addressSpace.instantiate({ browseName: "NotAType", organizedBy: objects(), typeDefinition: "ns=0;i=2256" })
            ).throw(/ns=0;i=2256.*Variable/);
        });

        it("makes an instance and children that can be read", () => {
            const analog = addressSpace.instantiate({
                browseName: "Readable",
                organizedBy: objects(),
                typeDefinition: "ns=0;i=2368",
                dataType: "Double",
                value: { dataType: DataType.Double, value: 7 }
            }) as StoreVariableView;
            should(analog.readValue().value.value).eql(7);
            const dv = addressSpace.findNode(analog.nodeId)?.readAttribute(null, AttributeIds.Value);
            should(dv?.value.value).eql(7);
            should(
                (analog.getPropertyByName("EURange") as StoreVariableView).readAttribute(null, AttributeIds.ValueRank).value.value
            ).eql(-1);
        });

        it("copies a child that a member declares for itself, as the node objects do", async () => {
            // ServerType and the DI types mirror their member types, so comparing them cannot tell
            // apart "the members of the member's TYPE" from "the children the member declares". This
            // shape can, and it is the ordinary companion-spec one: a Mandatory FolderType member
            // that declares the Variables it is there to hold. Reading the member's type gave an
            // empty folder, because FolderType declares nothing.
            const classic = AddressSpace.create();
            await generateAddressSpace(classic, [nodesets.standard]);
            const own = classic.registerNamespace("urn:test:declared");
            const classicType = own.addObjectType({ browseName: "HolderType" });
            const classicFolder = own.addObject({
                browseName: "Holder",
                componentOf: classicType,
                typeDefinition: classic.findObjectType("FolderType") as never,
                modellingRule: "Mandatory"
            });
            own.addVariable({ browseName: "Held", componentOf: classicFolder, dataType: "Double", modellingRule: "Mandatory" });
            const fromClassic = classicType.instantiate({ browseName: "Inst", organizedBy: classic.rootFolder.objects });
            const classicHolder = fromClassic.getComponentByName("Holder", own.index) as never;
            should(childNames(classicHolder)).eql(["Held"], "the node objects copy the child of the member");

            const compactType = makeType("HolderTypeCompact");
            const compactFolder = addressSpace.addObject({
                browseName: { name: "Holder", namespaceIndex: 1 },
                componentOf: compactType,
                typeDefinition: "ns=0;i=61",
                references: [{ referenceType: "ns=0;i=37", nodeId: "ns=0;i=78" }]
            });
            addressSpace.addVariable({
                browseName: { name: "Held", namespaceIndex: 1 },
                componentOf: compactFolder,
                dataType: "Double",
                references: [{ referenceType: "ns=0;i=37", nodeId: "ns=0;i=78" }]
            });
            const fromCompact = addressSpace.instantiate({
                browseName: "InstCompact",
                organizedBy: objects(),
                typeDefinition: compactType
            });
            const compactHolder = fromCompact.getComponentByName("Holder", 1) as never;
            should(childNames(compactHolder)).eql(["Held"], "and so does the store");
        });

        it("gives a member the children of its own type too, the Optional ones only when named", async () => {
            // measured on the node objects: a member gets the children its declaration carries PLUS
            // the members of the member's own type that the declaration does not repeat, the
            // Mandatory ones always and an Optional one when the caller names it. Taking the
            // declaration alone loses X here, and taking only the Optionals the caller named loses
            // it too.
            const classic = AddressSpace.create();
            await generateAddressSpace(classic, [nodesets.standard]);
            const own = classic.registerNamespace("urn:test:member-type");
            const memberType = own.addObjectType({ browseName: "MemberType" });
            own.addObject({ browseName: "X", componentOf: memberType, modellingRule: "Mandatory" });
            own.addObject({ browseName: "Opt", componentOf: memberType, modellingRule: "Optional" });
            const classicType = own.addObjectType({ browseName: "OwnerType" });
            const classicMember = own.addObject({
                browseName: "M",
                componentOf: classicType,
                typeDefinition: memberType,
                modellingRule: "Mandatory"
            });
            own.addObject({ browseName: "Own", componentOf: classicMember, modellingRule: "Mandatory" });
            const plainClassic = classicType.instantiate({ browseName: "Plain", organizedBy: classic.rootFolder.objects });
            const withOptClassic = classicType.instantiate({
                browseName: "WithOpt",
                organizedBy: classic.rootFolder.objects,
                optionals: ["M.Opt"]
            });
            const sorted = (node: never) => [...childNames(node)].sort();
            should(sorted(plainClassic.getComponentByName("M", own.index) as never)).eql(["Own", "X"]);
            should(sorted(withOptClassic.getComponentByName("M", own.index) as never)).eql(["Opt", "Own", "X"]);

            const compactMemberTypeName = "MemberTypeCompact";
            const compactMemberType = makeType(compactMemberTypeName);
            addressSpace.addObject({
                browseName: { name: "X", namespaceIndex: 1 },
                componentOf: compactMemberType,
                references: [MANDATORY]
            });
            addressSpace.addObject({
                browseName: { name: "Opt", namespaceIndex: 1 },
                componentOf: compactMemberType,
                references: [{ referenceType: "ns=0;i=37", nodeId: "ns=0;i=80" }]
            });
            const compactType = makeType("OwnerTypeCompact");
            const compactMember = addressSpace.addObject({
                browseName: { name: "M", namespaceIndex: 1 },
                componentOf: compactType,
                typeDefinition: typeNodeId(compactMemberTypeName),
                references: [MANDATORY]
            });
            addressSpace.addObject({
                browseName: { name: "Own", namespaceIndex: 1 },
                componentOf: compactMember,
                references: [MANDATORY]
            });
            const plainCompact = addressSpace.instantiate({
                browseName: "PlainCompact",
                organizedBy: objects(),
                typeDefinition: compactType
            });
            const withOptCompact = addressSpace.instantiate({
                browseName: "WithOptCompact",
                organizedBy: objects(),
                typeDefinition: compactType,
                optionals: ["M.Opt"]
            });
            should(sorted(plainCompact.getComponentByName("M", 1) as never)).eql(["Own", "X"], "and so does the store");
            should(sorted(withOptCompact.getComponentByName("M", 1) as never)).eql(["Opt", "Own", "X"], "Optional when named");

            // the same rule for a Variable member and its VariableType, measured the same way
            const classicVarType = own.addVariableType({ browseName: "VT", dataType: "Double" });
            own.addVariable({ propertyOf: classicVarType, browseName: "P", dataType: "Double", modellingRule: "Mandatory" });
            const classicOwner2 = own.addObjectType({ browseName: "OwnerType2" });
            const classicVar = own.addVariable({
                browseName: "V",
                componentOf: classicOwner2,
                dataType: "Double",
                typeDefinition: classicVarType,
                modellingRule: "Mandatory"
            });
            own.addVariable({ browseName: "VOwn", propertyOf: classicVar, dataType: "Double", modellingRule: "Mandatory" });
            const fromClassic2 = classicOwner2.instantiate({ browseName: "Plain2", organizedBy: classic.rootFolder.objects });
            should(sorted(fromClassic2.getComponentByName("V", own.index) as never)).eql(["P", "VOwn"]);

            const varTypeIndex = addressSpace.store.addNode({
                nodeId: resolveNodeId("ns=1;s=VTCompact"),
                nodeClass: NodeClass.VariableType,
                browseName: "VTCompact",
                browseNameNamespace: 1,
                isAbstract: false
            });
            const compactVarType = addressSpace.viewOf(varTypeIndex);
            // BaseDataVariableType is its supertype, as addVariableType gives one
            addressSpace.addReference(compactVarType, "ns=0;i=45", "ns=0;i=63", false);
            addressSpace.addVariable({
                browseName: { name: "P", namespaceIndex: 1 },
                propertyOf: compactVarType,
                dataType: "Double",
                references: [MANDATORY]
            });
            const compactOwner2 = makeType("OwnerType2Compact");
            const compactVar = addressSpace.addVariable({
                browseName: { name: "V", namespaceIndex: 1 },
                componentOf: compactOwner2,
                dataType: "Double",
                typeDefinition: compactVarType.nodeId,
                references: [MANDATORY]
            });
            addressSpace.addVariable({
                browseName: { name: "VOwn", namespaceIndex: 1 },
                propertyOf: compactVar,
                dataType: "Double",
                references: [MANDATORY]
            });
            const fromCompact2 = addressSpace.instantiate({
                browseName: "Plain2Compact",
                organizedBy: objects(),
                typeDefinition: compactOwner2
            });
            should(sorted(fromCompact2.getComponentByName("V", 1) as never)).eql(["P", "VOwn"], "and for a Variable member");
        });

        it("copies a member the type attaches with HasAddIn, as the node objects do", async () => {
            // the node objects clone the members of a type through findReferencesEx("Aggregates"),
            // which is Aggregates AND every subtype of it, so a Mandatory member attached with
            // HasAddIn belongs to the instance. HasAddIn is how the Machinery companion specs
            // attach Identification to MachineToolType; matching HasComponent and HasProperty
            // exactly dropped it, and every browse path through it then answered BadNoMatch.
            const classic = AddressSpace.create();
            await generateAddressSpace(classic, [nodesets.standard]);
            const own = classic.registerNamespace("urn:test:addin");
            const classicType = own.addObjectType({ browseName: "AddInOwnerType" });
            own.addObject({ browseName: "AddIn", addInOf: classicType, modellingRule: "Mandatory" });
            const fromClassic = classicType.instantiate({ browseName: "Owner", organizedBy: classic.rootFolder.objects });
            should(childNames(fromClassic)).eql(["AddIn"], "the node objects copy the AddIn");
            // and they link it with the reference the type declares, not with the base HasComponent
            should(fromClassic.findReferences("HasAddIn", true).length).eql(1, "the node objects keep HasAddIn");

            const compactType = makeType("AddInOwnerTypeCompact");
            addressSpace.addObject({
                browseName: { name: "AddIn", namespaceIndex: 1 },
                references: [{ referenceType: HAS_ADD_IN, isForward: false, nodeId: compactType }, MANDATORY]
            });
            const fromCompact = addressSpace.instantiate({
                browseName: "OwnerCompact",
                organizedBy: objects(),
                typeDefinition: compactType
            });
            should(childNames(fromCompact)).eql(["AddIn"], "and so does the store");
            const addIns = fromCompact.findReferences(resolveNodeId(HAS_ADD_IN), true);
            should(addIns.map((r) => r.node.browseName.name)).eql(["AddIn"], "through HasAddIn, as the type declares it");
            should(fromCompact.findReferences("HasComponent", true).length).eql(0, "and not through HasComponent");
            should(addIns[0].node.parent?.nodeId.toString()).eql(fromCompact.nodeId.toString(), "the instance is its parent");
        });

        it("gives an instance declaration the modelling rules of its members, as the node objects do", async () => {
            // an instance made under a TYPE is an instance declaration: a later instantiate of the
            // host type reads the modelling rules of its members to know what to copy, so without
            // them the members of the declaration were copied nowhere. The node objects copy the
            // rules when the immediate parent of the instance is a type, down the whole subtree, and
            // copy none when it is an Object (topMostParentIsObjectTypeOrVariableType).
            const classic = AddressSpace.create();
            await generateAddressSpace(classic, [nodesets.standard]);
            const own = classic.registerNamespace("urn:test:rules");
            const subType = own.addObjectType({ browseName: "RuleSubType" });
            own.addVariable({ browseName: "Y", componentOf: subType, dataType: "Double", modellingRule: "Mandatory" });
            const memberType = own.addObjectType({ browseName: "RuleMemberType" });
            own.addVariable({ browseName: "X", componentOf: memberType, dataType: "Double", modellingRule: "Mandatory" });
            own.addObject({ browseName: "Sub", componentOf: memberType, typeDefinition: subType, modellingRule: "Mandatory" });
            own.addMethod(memberType, {
                browseName: "Go",
                modellingRule: "Mandatory",
                inputArguments: [{ name: "In", dataType: DataType.Double }],
                outputArguments: []
            });
            const hostClassic = own.addObjectType({ browseName: "RuleHostType" });
            const declaration = memberType.instantiate({ browseName: "Member", componentOf: hostClassic });
            const classicRules = (node: {
                getComponents(): { browseName: { name?: string | null }; modellingRule?: string | null }[];
                getProperties(): { browseName: { name?: string | null }; modellingRule?: string | null }[];
            }) =>
                [...node.getComponents(), ...node.getProperties()]
                    .map((c) => `${c.browseName.name}:${c.modellingRule ?? "-"}`)
                    .sort();
            should(classicRules(declaration)).eql(["Go:Mandatory", "Sub:Mandatory", "X:Mandatory"]);

            const compactSub = makeType("RuleSubTypeCompact");
            addMandatory(compactSub, "Y");
            const compactMember = makeType("RuleMemberTypeCompact");
            addMandatory(compactMember, "X");
            addressSpace.addObject({
                browseName: { name: "Sub", namespaceIndex: 1 },
                componentOf: compactMember,
                typeDefinition: compactSub,
                references: [MANDATORY]
            });
            addressSpace.addMethod({
                browseName: { name: "Go", namespaceIndex: 1 },
                componentOf: compactMember,
                references: [MANDATORY],
                inputArguments: [{ name: "In", dataType: DataType.Double }],
                outputArguments: []
            });
            const compactHost = makeType("RuleHostTypeCompact");
            const compactDeclaration = addressSpace.instantiate({
                browseName: { name: "Member", namespaceIndex: 1 },
                componentOf: compactHost,
                typeDefinition: compactMember
            });
            const rules = (node: never) =>
                [
                    ...(node as unknown as { getComponents(): never[] }).getComponents(),
                    ...(node as unknown as { getProperties(): never[] }).getProperties()
                ]
                    .map((c) => {
                        const child = c as unknown as {
                            browseName: { name?: string | null };
                            findReferences(referenceType: unknown, isForward: boolean): { nodeId: { toString(): string } }[];
                        };
                        const rule = child.findReferences(resolveNodeId(MANDATORY.referenceType), true)[0]?.nodeId;
                        const name =
                            rule === undefined ? "-" : rule.toString() === MANDATORY.nodeId ? "Mandatory" : rule.toString();
                        return `${child.browseName.name}:${name}`;
                    })
                    .sort();
            should(rules(compactDeclaration as never)).eql(
                ["Go:Mandatory", "Sub:Mandatory", "X:Mandatory"],
                "the same as the node objects"
            );
            // down the whole subtree, as the node objects do
            const subOf = (node: never, name: string) =>
                (node as unknown as { getComponentByName(n: string, ns: number): never }).getComponentByName(name, 1);
            should(rules(subOf(compactDeclaration as never, "Sub"))).eql(["Y:Mandatory"]);
            should(classicRules(declaration.getComponentByName("Sub") as never)).eql(["Y:Mandatory"], "and so do they");
            // the arguments of a Method declaration are Mandatory, as addMethod makes them there
            should(rules(subOf(compactDeclaration as never, "Go"))).eql(["InputArguments:Mandatory", "OutputArguments:Mandatory"]);
            should(classicRules(declaration.getMethodByName("Go") as never)).eql(
                ["InputArguments:Mandatory", "OutputArguments:Mandatory"],
                "and so are those of the node objects"
            );
            // an instance under an Object is not a declaration: its members carry no rule
            const instance = addressSpace.instantiate({
                browseName: "RuleInstance",
                organizedBy: objects(),
                typeDefinition: compactMember
            });
            should(rules(instance as never)).eql(["Go:-", "Sub:-", "X:-"]);
            should(rules(subOf(instance as never, "Go"))).eql(["InputArguments:-", "OutputArguments:-"], "its arguments neither");
            const classicInstance = memberType.instantiate({ browseName: "RuleInstance", organizedBy: classic.rootFolder.objects });
            should(classicRules(classicInstance)).eql(["Go:-", "Sub:-", "X:-"], "as on the node objects");
            should(classicRules(classicInstance.getMethodByName("Go") as never)).eql(
                ["InputArguments:-", "OutputArguments:-"],
                "and so are theirs"
            );
        });

        it("fills in a member the declaration respecifies without a rule from the type, as the node objects do", async () => {
            // a declaration that repeats a child of its own type without a modelling rule, or as an
            // Optional nobody asked for, does not say "leave it out": the node objects then take the
            // version of the type, which is Mandatory. Taking the name out before the rule filter
            // dropped the child from the instance altogether.
            const classic = AddressSpace.create();
            await generateAddressSpace(classic, [nodesets.standard]);
            const own = classic.registerNamespace("urn:test:respecified");
            const memberType = own.addObjectType({ browseName: "RespecifiedMemberType" });
            for (const name of ["E1", "E2", "E3"]) {
                own.addVariable({ browseName: name, propertyOf: memberType, dataType: "Double", modellingRule: "Mandatory" });
            }
            const hostType = own.addObjectType({ browseName: "RespecifiedHostType" });
            const declaration = own.addObject({
                browseName: "D",
                componentOf: hostType,
                typeDefinition: memberType,
                modellingRule: "Mandatory"
            });
            own.addVariable({ browseName: "E1", propertyOf: declaration, dataType: "Double" });
            own.addVariable({ browseName: "E2", propertyOf: declaration, dataType: "Double", modellingRule: "Optional" });
            const fromClassic = hostType.instantiate({ browseName: "Respecified", organizedBy: classic.rootFolder.objects });
            should(childNames(fromClassic.getComponentByName("D") as never).sort()).eql(["E1", "E2", "E3"]);

            const compactMemberType = makeType("RespecifiedMemberTypeCompact");
            for (const name of ["E1", "E2", "E3"]) addMandatory(compactMemberType, name);
            const compactHostType = makeType("RespecifiedHostTypeCompact");
            const compactDeclaration = addressSpace.addObject({
                browseName: { name: "D", namespaceIndex: 1 },
                componentOf: compactHostType,
                typeDefinition: compactMemberType,
                references: [MANDATORY]
            });
            addressSpace.addVariable({
                browseName: { name: "E1", namespaceIndex: 1 },
                propertyOf: compactDeclaration,
                dataType: "Double"
            });
            addressSpace.addVariable({
                browseName: { name: "E2", namespaceIndex: 1 },
                propertyOf: compactDeclaration,
                dataType: "Double",
                references: [{ referenceType: MANDATORY.referenceType, nodeId: "ns=0;i=80" }]
            });
            const fromCompact = addressSpace.instantiate({
                browseName: "Respecified",
                organizedBy: objects(),
                typeDefinition: compactHostType
            });
            const d = (fromCompact as unknown as { getComponentByName(n: string, ns: number): never }).getComponentByName("D", 1);
            should(childNames(d).sort()).eql(["E1", "E2", "E3"], "the same as the node objects");
        });

        it("notices a HasAddIn member added to a type after the member list was memoised", () => {
            // what #members reads and what invalidates its memo are the same set of reference
            // types: widening one without the other swaps a missing member for a stale list.
            const type = makeType("AddInMemoType");
            const before = addressSpace.instantiate({
                browseName: "MemoOwnerBefore",
                organizedBy: objects(),
                typeDefinition: type
            });
            should(childNames(before)).eql([], "the type declares nothing yet, and the empty list is memoised");
            const member = addressSpace.addObject({ browseName: { name: "Late", namespaceIndex: 1 }, references: [MANDATORY] });
            should(addressSpace.addReference(type, HAS_ADD_IN, member)).eql(true);
            const after = addressSpace.instantiate({
                browseName: "MemoOwnerAfter",
                organizedBy: objects(),
                typeDefinition: type
            });
            should(childNames(after)).eql(["Late"], "the memo went when the HasAddIn was added");
        });

        it("builds the same tree as the node objects for ServerType and a DI type with Optional members", async () => {
            const classic = AddressSpace.create();
            await generateAddressSpace(classic, [nodesets.standard, nodesets.di]);

            type Shape = { path: string; nodeClass: string; typeDefinition: string | null };
            interface Walkable {
                nodeId: { toString(): string };
                browseName: { toString(): string };
                nodeClass: NodeClass;
                typeDefinition?: { toString(): string };
                getComponents(): Walkable[];
                getProperties(): Walkable[];
            }
            const walk = (root: Walkable, find: (id: string) => Walkable | null): Shape[] => {
                const out: Shape[] = [];
                let level: { node: Walkable; path: string }[] = [{ node: root, path: "" }];
                while (level.length) {
                    const next: { node: Walkable; path: string }[] = [];
                    for (const { node, path } of level) {
                        const children = [...node.getComponents(), ...node.getProperties()];
                        children.sort((a, b) => a.browseName.toString().localeCompare(b.browseName.toString()));
                        for (const child of children) {
                            const childPath = `${path}/${child.browseName.toString()}`;
                            const td = child.typeDefinition ? find(child.typeDefinition.toString()) : null;
                            out.push({
                                path: childPath,
                                nodeClass: NodeClass[child.nodeClass],
                                typeDefinition: td ? td.browseName.toString() : null
                            });
                            next.push({ node: child, path: childPath });
                        }
                    }
                    level = next;
                }
                return out;
            };

            const cases = [
                { typeDefinition: "ns=0;i=2004", optionals: ["ServerCapabilities.MaxSessions"] },
                { typeDefinition: "ns=1;i=6247", optionals: ["Lock"] } // DI NetworkType, concrete, Optional Lock
            ];
            for (const { typeDefinition, optionals } of cases) {
                const browseName = "Same";
                const fromCompact = addressSpace.instantiate({
                    browseName: `${browseName}${typeDefinition}`,
                    organizedBy: objects(),
                    typeDefinition,
                    optionals
                }) as unknown as Walkable;
                const classicObjects = (classic.rootFolder as unknown as { objects: unknown }).objects;
                const fromClassic = (
                    classic.findNode(typeDefinition) as unknown as {
                        instantiate(o: unknown): Walkable;
                    }
                ).instantiate({ browseName: `${browseName}${typeDefinition}`, organizedBy: classicObjects, optionals });

                const actual = walk(fromCompact, (id) => addressSpace.findNode(id) as unknown as Walkable | null);
                const expected = walk(fromClassic, (id) => classic.findNode(id) as unknown as Walkable | null);
                should(actual.length).be.above(0);
                should(actual.map((x) => x.path).join("\n")).containEql(optionals[0].split(".").pop() as string);
                should(actual).eql(expected);
            }
        });
    });
});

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
            v.bindVariable({
                refreshFunc: (cb) => cb(new Error("the device went away"))
            });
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
});

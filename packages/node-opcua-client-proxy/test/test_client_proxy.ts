// the tests against a real server are in node-opcua-end2end-test
import { AttributeIds, NodeClass, QualifiedName } from "node-opcua-data-model";
import { DataValue } from "node-opcua-data-value";
import { coerceExpandedNodeId, type NodeIdLike } from "node-opcua-nodeid";
import { BrowseResult, ReferenceDescription } from "node-opcua-service-browse";
import { type CallMethodRequest, CallMethodResult } from "node-opcua-service-call";
import { StatusCodes } from "node-opcua-status-code";
import { DataType } from "node-opcua-variant";
import should from "should";

import { type IBasicSessionWithSubscriptionAsync, makeRefId, UAProxyManager } from "../dist/index.js";

interface FakeChild {
    browseName: string;
    referenceType: "HasComponent" | "HasProperty" | "Organizes";
    nodeClass: NodeClass;
}

// biome-ignore lint/suspicious/noExplicitAny: the children of a proxy object are only known at runtime
type DynamicProxy = any;

const deviceId = "ns=1;s=Device";
const childId = (browseName: string) => `ns=1;s=Device.${browseName}`;

const component = (browseName: string): FakeChild => ({ browseName, referenceType: "HasComponent", nodeClass: NodeClass.Object });
const method = (browseName: string): FakeChild => ({ browseName, referenceType: "HasComponent", nodeClass: NodeClass.Method });
const property = (browseName: string): FakeChild => ({ browseName, referenceType: "HasProperty", nodeClass: NodeClass.Variable });
const element = (browseName: string): FakeChild => ({ browseName, referenceType: "Organizes", nodeClass: NodeClass.Object });

/** a session on a "Device" object that has the given children */
function makeFakeSession(children: FakeChild[]) {
    const calls: string[] = [];

    const readOne = ({ nodeId, attributeId }: { nodeId: NodeIdLike; attributeId: AttributeIds }) => {
        const child = children.find((c) => childId(c.browseName) === nodeId.toString());
        switch (attributeId) {
            case AttributeIds.BrowseName:
                return new DataValue({
                    value: { dataType: DataType.QualifiedName, value: new QualifiedName({ name: child?.browseName ?? "Device" }) }
                });
            case AttributeIds.NodeClass:
                return new DataValue({ value: { dataType: DataType.Int32, value: child?.nodeClass ?? NodeClass.Object } });
            default:
                return new DataValue({ statusCode: StatusCodes.BadAttributeIdInvalid });
        }
    };

    const browseOne = (description: { nodeId: NodeIdLike; referenceTypeId: NodeIdLike; nodeClassMask?: number }) => {
        if (
            description.nodeId.toString() === deviceId &&
            description.referenceTypeId.toString() === makeRefId("HasTypeDefinition").toString()
        ) {
            return new BrowseResult({
                references: [
                    new ReferenceDescription({
                        browseName: { name: "DeviceType" },
                        nodeClass: NodeClass.ObjectType,
                        nodeId: coerceExpandedNodeId("ns=1;s=DeviceType")
                    })
                ]
            });
        }
        const selected = children.filter(
            (c) =>
                description.nodeId.toString() === deviceId &&
                description.referenceTypeId.toString() === makeRefId(c.referenceType).toString() &&
                (!description.nodeClassMask || (description.nodeClassMask & c.nodeClass) !== 0)
        );
        return new BrowseResult({
            references: selected.map(
                (c) =>
                    new ReferenceDescription({
                        browseName: { name: c.browseName },
                        nodeClass: c.nodeClass,
                        nodeId: coerceExpandedNodeId(childId(c.browseName))
                    })
            )
        });
    };

    const session = {
        read: async (nodes: Parameters<typeof readOne>[0][]) => nodes.map(readOne),
        browse: async (nodes: Parameters<typeof browseOne>[0][]) => nodes.map(browseOne),
        getArgumentDefinition: async () => ({ inputArguments: [], outputArguments: [] }),
        call: async (request: CallMethodRequest) => {
            calls.push(request.methodId.toString());
            return new CallMethodResult({ statusCode: StatusCodes.Good });
        }
    };
    return { calls, session: session as unknown as IBasicSessionWithSubscriptionAsync };
}

async function getDevice(children: FakeChild[]): Promise<{ device: DynamicProxy; calls: string[] }> {
    const { calls, session } = makeFakeSession(children);
    const proxyManager = new UAProxyManager(session);
    const device = await proxyManager.getObject(deviceId);
    return { device, calls };
}

const nodeIdsOf = (nodes: { nodeId: NodeIdLike }[]) => nodes.map((n) => n.nodeId.toString());

describe("client proxy: names of the children", function (this: Mocha.Suite) {
    this.timeout(5000);

    it("exposes an ordinary method, component, property and folder element by name", async () => {
        const { device, calls } = await getDevice([
            method("Start"),
            component("Motor"),
            property("SerialNumber"),
            element("Tools")
        ]);

        device.motor.nodeId.toString().should.eql(childId("Motor"));
        device.serialNumber.should.equal(device.$properties.serialNumber);
        device.tools.nodeId.toString().should.eql(childId("Tools"));
        device.start.should.equal(device.$methods.start.func);
        device.typeDefinition.should.eql("DeviceType");

        const result = await device.start({});
        result.statusCode.should.eql(StatusCodes.Good);
        calls.should.eql([childId("Start")]);
    });

    it("resolves an object that has a method named Then", async () => {
        const { device, calls } = await getDevice([method("Then"), method("Start")]);

        should(device.then).eql(undefined);
        calls.should.eql([]);

        device.$methods.then.nodeId.toString().should.eql(childId("Then"));
        const result = await device.$methods.then.func({});
        result.statusCode.should.eql(StatusCodes.Good);
        calls.should.eql([childId("Then")]);
    });

    it("keeps the list of components when a component is named $components", async () => {
        const { device } = await getDevice([component("$components"), component("Motor")]);

        device.$components.should.be.an.Array();
        nodeIdsOf(device.$components).should.containEql(childId("$components"));
        nodeIdsOf(device.$components).should.containEql(childId("Motor"));
        device.motor.nodeId.toString().should.eql(childId("Motor"));
    });

    it("keeps the list of elements when a folder element is named $organizes", async () => {
        const { device } = await getDevice([element("$organizes"), element("Tools")]);

        nodeIdsOf(device.$organizes).should.eql([childId("$organizes"), childId("Tools")]);
    });

    it("stores a property named __proto__ in $properties only", async () => {
        const { device } = await getDevice([property("__proto__")]);

        Object.hasOwn(device, "__proto__").should.eql(false);
        const stored = Object.getOwnPropertyDescriptor(device.$properties, "__proto__")?.value;
        stored.nodeId.toString().should.eql(childId("__proto__"));
        Object.getPrototypeOf(device.$properties).should.equal(Object.prototype);
    });

    it("stores a method named __proto__ in $methods, where it can be called", async () => {
        const { device, calls } = await getDevice([method("__proto__")]);

        const stored = Object.getOwnPropertyDescriptor(device.$methods, "__proto__")?.value;
        await stored.func({});
        calls.should.eql([childId("__proto__")]);
    });

    for (const name of [
        "On",
        "Emit",
        "ReadValue",
        "ToString",
        "Constructor",
        "HasOwnProperty",
        "_events",
        "__monitoredItem",
        "NodeId",
        "ProxyManager"
    ]) {
        it(`keeps the member of the proxy object when a child is named ${name}`, async () => {
            const { device: reference } = await getDevice([]);
            const accessorName = name.charAt(0).toLowerCase() + name.slice(1);

            for (const child of [method(name), component(name), property(name), element(name)]) {
                const { device } = await getDevice([child]);
                (typeof device[accessorName]).should.eql(typeof reference[accessorName]);
                should(device[accessorName]?.nodeId).eql(undefined);
                should(device[accessorName]?.inputArguments).eql(undefined);
                device.nodeId.toString().should.eql(deviceId);
            }
        });
    }

    it("still exposes a child that is named like a data field", async () => {
        const { device } = await getDevice([property("Description"), property("DataValue")]);

        device.description.should.equal(device.$properties.description);
        device.dataValue.should.equal(device.$properties.dataValue);
    });

    it("resolves an object that has a child named TypeDefinition", async () => {
        const id = childId("TypeDefinition");

        const { device: withProperty } = await getDevice([property("TypeDefinition")]);
        withProperty.typeDefinition.should.equal(withProperty.$properties.typeDefinition);
        withProperty.typeDefinition.nodeId.toString().should.eql(id);

        const { device: withMethod } = await getDevice([method("TypeDefinition")]);
        withMethod.typeDefinition.should.equal(withMethod.$methods.typeDefinition.func);

        for (const child of [component("TypeDefinition"), element("TypeDefinition")]) {
            const { device } = await getDevice([child]);
            device.typeDefinition.nodeId.toString().should.eql(id);
        }
    });
});

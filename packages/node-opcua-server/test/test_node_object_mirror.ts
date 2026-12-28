import { EventEmitter } from "node:events";
import type { IAddressSpace, INamespace } from "node-opcua-address-space";
import { StoreAddressSpace } from "node-opcua-address-space-store";
import { NodeClass } from "node-opcua-data-model";
import { DataValue } from "node-opcua-data-value";
import { resolveNodeId } from "node-opcua-nodeid";
import { StatusCodes } from "node-opcua-status-code";
import { DataType, Variant } from "node-opcua-variant";
import should from "should";
import { mirrorNodeObjects } from "../dist/front_threads/node_object_mirror.js";

/** the least a node object must be for mirrorNodeObjects: an EventEmitter with the rules and a read */
class StubVariable extends EventEmitter {
    public readonly nodeClass = NodeClass.Variable;
    public readonly rolePermissions = null;
    public readonly accessRestrictions = 0;
    public readonly parent = undefined;
    public value = 1;
    public readonly nodeId: string;
    constructor(nodeId: string) {
        super();
        this.nodeId = nodeId;
    }
    public readValue(): DataValue {
        return new DataValue({
            value: new Variant({ dataType: DataType.Double, value: this.value }),
            statusCode: StatusCodes.Good
        });
    }
}

describe("mirrorNodeObjects: a mirrored node deleted from the compact space only", () => {
    it("a value_changed neither throws nor touches the node that reused the index", () => {
        const compact = new StoreAddressSpace({ expectedNodes: 64 });
        compact.registerNamespace("http://opcfoundation.org/UA/");
        const ns = compact.registerNamespace("urn:test:mirror");
        compact.store.addNode({
            nodeId: resolveNodeId("ns=0;i=11"),
            nodeClass: NodeClass.DataType,
            browseName: "Double",
            browseNameNamespace: 0
        });
        compact.store.addNode({
            nodeId: resolveNodeId("ns=0;i=63"),
            nodeClass: NodeClass.VariableType,
            browseName: "BaseDataVariableType",
            browseNameNamespace: 0
        });
        const v = compact.addVariable({
            browseName: "V",
            nodeId: `ns=${ns};s=V`,
            dataType: "Double",
            value: { dataType: DataType.Double, value: 1 },
            accessLevel: 3
        });
        const stub = new StubVariable(`ns=${ns};s=V`);
        const namespace = {
            index: ns,
            getDefaultRolePermissions: () => null,
            getDefaultAccessRestrictions: () => 0,
            nodeIterator: () => [stub]
        } as unknown as INamespace;
        const addressSpace = { getNamespace: () => namespace } as unknown as IAddressSpace;

        const mirror = mirrorNodeObjects(addressSpace, compact, [ns]);
        should(mirror.mirrored).eql(1);

        // the application deletes the node from the compact space only, and a new node reuses the index
        compact.deleteNode(v);
        const w = compact.addVariable({
            browseName: "W",
            nodeId: `ns=${ns};s=W`,
            dataType: "Double",
            value: { dataType: DataType.Double, value: 42 },
            accessLevel: 3
        });
        should(w.index).eql(v.index);

        // the node object still reports a change: the disposed view must neither write nor bind W
        stub.value = 7;
        should(() => stub.emit("value_changed", stub.readValue())).not.throw();
        should(w.readValue(null).value.value).eql(42);
        mirror.stop();
    });
});

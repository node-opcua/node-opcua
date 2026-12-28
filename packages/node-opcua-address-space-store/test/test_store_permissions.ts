import type { ISessionContext } from "node-opcua-address-space-base";
import { AccessLevelFlag, AttributeIds, NodeClass, PermissionFlag } from "node-opcua-data-model";
import { DataValue, TimestampsToReturn } from "node-opcua-data-value";
import { type NodeId, resolveNodeId } from "node-opcua-nodeid";
import { NumericRange } from "node-opcua-numeric-range";
import { StatusCodes } from "node-opcua-status-code";
import { MessageSecurityMode } from "node-opcua-types";
import { DataType } from "node-opcua-variant";
import should from "should";
import { StoreAddressSpace, StoreServices } from "../source/index.js";

const anonymous = resolveNodeId("ns=0;i=15644");
const role1 = resolveNodeId("ns=0;i=1001");

/**
 * the minimal session context StorePermissions reads: the session (with its channel's security
 * mode) and the resolved roles. The rest of ISessionContext is not consulted here.
 */
function contextWith(roles: NodeId[], securityMode: MessageSecurityMode = MessageSecurityMode.SignAndEncrypt): ISessionContext {
    return {
        session: { channel: { securityMode } },
        getCurrentUserRoles: () => roles
    } as unknown as ISessionContext;
}

describe("StorePermissions#userAccessLevel", () => {
    let space: StoreAddressSpace;

    const bare = (id: string, nodeClass: NodeClass, browseName: string) =>
        space.store.addNode({ nodeId: resolveNodeId(id), nodeClass, browseName, browseNameNamespace: 0 });

    beforeEach(() => {
        space = new StoreAddressSpace({ expectedNodes: 64 });
        space.registerNamespace("http://opcfoundation.org/UA/");
        space.registerNamespace("urn:test:permissions");
        // the nodes addVariable resolves: the DataType and the type definition
        bare("ns=0;i=11", NodeClass.DataType, "Double");
        bare("ns=0;i=63", NodeClass.VariableType, "BaseDataVariableType");
    });

    const addVariable = (options: {
        browseName?: string;
        accessLevel?: number;
        userAccessLevel?: number;
        rolePermissions?: { roleId: NodeId; permissions: number }[];
    }) =>
        space.addVariable({
            browseName: "V",
            dataType: "Double",
            value: { dataType: DataType.Double, value: 1 },
            ...options
        });

    it("answers the stored column intersected with the accessLevel when no session is present", () => {
        const v = addVariable({
            accessLevel: AccessLevelFlag.CurrentRead | AccessLevelFlag.CurrentWrite,
            userAccessLevel: AccessLevelFlag.CurrentRead
        });
        // the stored ceiling wins over the accessLevel, and nothing masks without a session
        should(space.permissions.userAccessLevel(null, v.index)).eql(AccessLevelFlag.CurrentRead);
    });

    it("defaults the stored column to the accessLevel", () => {
        const v = addVariable({ accessLevel: AccessLevelFlag.CurrentRead | AccessLevelFlag.CurrentWrite });
        should(space.permissions.userAccessLevel(null, v.index)).eql(AccessLevelFlag.CurrentRead | AccessLevelFlag.CurrentWrite);
    });

    it("masks CurrentRead by the Read permission", () => {
        const v = addVariable({
            accessLevel: AccessLevelFlag.CurrentRead | AccessLevelFlag.CurrentWrite,
            rolePermissions: [{ roleId: anonymous, permissions: PermissionFlag.Write }]
        });
        const context = contextWith([role1]);
        // Anonymous grants Write only: CurrentRead is masked, CurrentWrite kept
        should(space.permissions.userAccessLevel(context, v.index)).eql(AccessLevelFlag.CurrentWrite);
    });

    it("gates StatusWrite and TimestampWrite on the Write permission", () => {
        const bits =
            AccessLevelFlag.CurrentRead |
            AccessLevelFlag.CurrentWrite |
            AccessLevelFlag.StatusWrite |
            AccessLevelFlag.TimestampWrite;
        const granted = addVariable({
            accessLevel: bits,
            rolePermissions: [{ roleId: anonymous, permissions: PermissionFlag.Read | PermissionFlag.Write }]
        });
        const denied = addVariable({
            browseName: "V2",
            accessLevel: bits,
            rolePermissions: [{ roleId: anonymous, permissions: PermissionFlag.Read }]
        });
        const context = contextWith([role1]);
        should(space.permissions.userAccessLevel(context, granted.index)).eql(bits);
        // Write denied: CurrentWrite, StatusWrite and TimestampWrite all go
        should(space.permissions.userAccessLevel(context, denied.index)).eql(AccessLevelFlag.CurrentRead);
    });

    it("gates HistoryRead on ReadHistory and HistoryWrite on DeleteHistory", () => {
        const bits = AccessLevelFlag.HistoryRead | AccessLevelFlag.HistoryWrite;
        const v = addVariable({
            accessLevel: bits,
            rolePermissions: [{ roleId: anonymous, permissions: PermissionFlag.ReadHistory }]
        });
        const context = contextWith([role1]);
        // ReadHistory granted, DeleteHistory not: HistoryWrite is masked
        should(space.permissions.userAccessLevel(context, v.index)).eql(AccessLevelFlag.HistoryRead);
    });

    it("never masks SemanticChange", () => {
        const v = addVariable({
            accessLevel: AccessLevelFlag.CurrentRead | AccessLevelFlag.SemanticChange,
            rolePermissions: [{ roleId: anonymous, permissions: PermissionFlag.None }]
        });
        const context = contextWith([role1]);
        should(space.permissions.userAccessLevel(context, v.index)).eql(AccessLevelFlag.SemanticChange);
    });

    it("keeps the stored ceiling below what the permissions grant", () => {
        const v = addVariable({
            accessLevel: AccessLevelFlag.CurrentRead | AccessLevelFlag.CurrentWrite,
            userAccessLevel: AccessLevelFlag.CurrentRead,
            rolePermissions: [{ roleId: anonymous, permissions: PermissionFlag.Read | PermissionFlag.Write }]
        });
        const context = contextWith([role1]);
        // permissions grant both, but the host ceiling allows only the read
        should(space.permissions.userAccessLevel(context, v.index)).eql(AccessLevelFlag.CurrentRead);
    });
});

describe("StorePermissions chains, fourth step", () => {
    let space: StoreAddressSpace;

    beforeEach(() => {
        space = new StoreAddressSpace({ expectedNodes: 64 });
        space.registerNamespace("http://opcfoundation.org/UA/");
        space.registerNamespace("urn:test:permissions");
        space.store.addNode({
            nodeId: resolveNodeId("ns=0;i=11"),
            nodeClass: NodeClass.DataType,
            browseName: "Double",
            browseNameNamespace: 0
        });
        space.store.addNode({
            nodeId: resolveNodeId("ns=0;i=63"),
            nodeClass: NodeClass.VariableType,
            browseName: "BaseDataVariableType",
            browseNameNamespace: 0
        });
    });

    it("denies the read when the stored ceiling withholds CurrentRead, though accessLevel and permissions allow it", () => {
        const v = space.addVariable({
            browseName: "V",
            dataType: "Double",
            value: { dataType: DataType.Double, value: 1 },
            accessLevel: AccessLevelFlag.CurrentRead,
            userAccessLevel: AccessLevelFlag.CurrentWrite, // the ceiling withholds the read
            rolePermissions: [{ roleId: anonymous, permissions: PermissionFlag.Read }]
        });
        const context = contextWith([role1]);
        should(space.permissions.readValueStatus(context, v.index)).eql(StatusCodes.BadNotReadable.value);
    });

    it("denies the write at the fourth step when the stored ceiling withholds CurrentWrite", () => {
        const v = space.addVariable({
            browseName: "V",
            dataType: "Double",
            value: { dataType: DataType.Double, value: 1 },
            accessLevel: AccessLevelFlag.CurrentRead | AccessLevelFlag.CurrentWrite,
            userAccessLevel: AccessLevelFlag.CurrentRead, // the ceiling withholds the write
            rolePermissions: [{ roleId: anonymous, permissions: PermissionFlag.Read | PermissionFlag.Write }]
        });
        const context = contextWith([role1]);
        // accessLevel allows, the Write permission is granted: only the fourth step denies
        should(space.permissions.writeValueStatus(context, v.index)).eql(StatusCodes.BadNotWritable.value);
    });

    it("denies the history read at the fourth step when the derived UserAccessLevel withholds HistoryRead", () => {
        const v = space.addVariable({
            browseName: "V",
            dataType: "Double",
            value: { dataType: DataType.Double, value: 1 },
            accessLevel: AccessLevelFlag.HistoryRead,
            userAccessLevel: AccessLevelFlag.CurrentRead, // the ceiling withholds the history read
            rolePermissions: [{ roleId: anonymous, permissions: PermissionFlag.ReadHistory }]
        });
        const context = contextWith([role1]);
        should(space.permissions.historyReadStatus(context, v.index)).eql(StatusCodes.BadUserAccessDenied.value);
    });
});

describe("StoreServices read of the UserAccessLevel attribute", () => {
    let space: StoreAddressSpace;
    let services: StoreServices;

    beforeEach(() => {
        space = new StoreAddressSpace({ expectedNodes: 64 });
        space.registerNamespace("http://opcfoundation.org/UA/");
        space.registerNamespace("urn:test:permissions");
        space.store.addNode({
            nodeId: resolveNodeId("ns=0;i=11"),
            nodeClass: NodeClass.DataType,
            browseName: "Double",
            browseNameNamespace: 0
        });
        space.store.addNode({
            nodeId: resolveNodeId("ns=0;i=63"),
            nodeClass: NodeClass.VariableType,
            browseName: "BaseDataVariableType",
            browseNameNamespace: 0
        });
        space.store.addNode({
            nodeId: resolveNodeId("ns=0;i=58"),
            nodeClass: NodeClass.ObjectType,
            browseName: "BaseObjectType",
            browseNameNamespace: 0
        });
        services = new StoreServices(space);
    });

    const readUserAccessLevel = (nodeId: string, context: ISessionContext | null, timestampsToReturn?: TimestampsToReturn) =>
        services.read(context, { nodeId, attributeId: AttributeIds.UserAccessLevel }, 0, timestampsToReturn);

    it("answers the derived value for a session, not the stored column", () => {
        space.addVariable({
            browseName: "V",
            nodeId: "ns=2;s=V",
            dataType: "Double",
            value: { dataType: DataType.Double, value: 1 },
            accessLevel: AccessLevelFlag.CurrentRead | AccessLevelFlag.CurrentWrite,
            rolePermissions: [{ roleId: anonymous, permissions: PermissionFlag.Read | PermissionFlag.Browse }]
        });
        const context = contextWith([role1]);
        // Both keeps the source timestamp and its picoseconds: the assertion on the
        // picoseconds pins the helper, where a Neither read would clear them anyway.
        // Repeated reads make the pin practical: the old helper stamped a fresh clock
        // reading each time, and a nonzero picoseconds reading fails the assertion.
        for (let i = 0; i < 50; i++) {
            const dataValue = readUserAccessLevel("ns=2;s=V", context, TimestampsToReturn.Both);
            should(dataValue.statusCode).eql(StatusCodes.Good);
            should(dataValue.value.dataType).eql(DataType.Byte);
            // Write is not granted: CurrentWrite is masked off the stored column
            should(dataValue.value.value).eql(AccessLevelFlag.CurrentRead);
            // the wire shape of the other column attributes: a non-Value attribute carries no
            // source timestamp, and no source picoseconds either (the helper must not emit
            // them, the timestamp clearing does not)
            should(dataValue.sourceTimestamp).be.null();
            should(dataValue.sourcePicoseconds).eql(0);
        }
    });

    it("answers the same derived value through the node view, as subscriptions read it", () => {
        const v = space.addVariable({
            browseName: "V",
            nodeId: "ns=2;s=V",
            dataType: "Double",
            value: { dataType: DataType.Double, value: 1 },
            accessLevel: AccessLevelFlag.CurrentRead | AccessLevelFlag.CurrentWrite,
            rolePermissions: [{ roleId: anonymous, permissions: PermissionFlag.Read | PermissionFlag.Browse }]
        });
        const context = contextWith([role1]);
        const dataValue = v.readAttribute(context, AttributeIds.UserAccessLevel);
        should(dataValue.statusCode).eql(StatusCodes.Good);
        should(dataValue.value.value).eql(AccessLevelFlag.CurrentRead);
    });

    it("answers BadAttributeIdInvalid on a node class that has no UserAccessLevel", () => {
        space.addObject({ browseName: "O", nodeId: "ns=2;s=O" });
        const dataValue = readUserAccessLevel("ns=2;s=O", contextWith([role1]));
        should(dataValue.statusCode).eql(StatusCodes.BadAttributeIdInvalid);
    });

    it("answers BadAttributeIdInvalid through the node view as well", () => {
        const object = space.addObject({ browseName: "O", nodeId: "ns=2;s=O" });
        const dataValue = object.readAttribute(contextWith([role1]), AttributeIds.UserAccessLevel);
        should(dataValue.statusCode).eql(StatusCodes.BadAttributeIdInvalid);
    });

    it("rejects an index range on the UserAccessLevel attribute", () => {
        space.addVariable({
            browseName: "V",
            nodeId: "ns=2;s=V",
            dataType: "Double",
            value: { dataType: DataType.Double, value: 1 },
            accessLevel: AccessLevelFlag.CurrentRead
        });
        const dataValue = services.read(
            contextWith([role1]),
            { nodeId: "ns=2;s=V", attributeId: AttributeIds.UserAccessLevel, indexRange: new NumericRange("1:2") },
            0
        );
        should(dataValue.statusCode).eql(StatusCodes.BadIndexRangeNoData);
    });

    it("answers the stored column intersected with the accessLevel without a session", () => {
        space.addVariable({
            browseName: "V",
            nodeId: "ns=2;s=V",
            dataType: "Double",
            value: { dataType: DataType.Double, value: 1 },
            accessLevel: AccessLevelFlag.CurrentRead | AccessLevelFlag.CurrentWrite,
            userAccessLevel: AccessLevelFlag.CurrentRead
        });
        const dataValue = readUserAccessLevel("ns=2;s=V", null);
        should(dataValue.statusCode).eql(StatusCodes.Good);
        should(dataValue.value.value).eql(AccessLevelFlag.CurrentRead);
    });
});

describe("StorePermissions evaluation cost and wire mask", () => {
    let space: StoreAddressSpace;

    beforeEach(() => {
        space = new StoreAddressSpace({ expectedNodes: 64 });
        space.registerNamespace("http://opcfoundation.org/UA/");
        space.registerNamespace("urn:test:permissions");
        space.store.addNode({
            nodeId: resolveNodeId("ns=0;i=11"),
            nodeClass: NodeClass.DataType,
            browseName: "Double",
            browseNameNamespace: 0
        });
        space.store.addNode({
            nodeId: resolveNodeId("ns=0;i=63"),
            nodeClass: NodeClass.VariableType,
            browseName: "BaseDataVariableType",
            browseNameNamespace: 0
        });
    });

    const addVariable = () =>
        space.addVariable({
            browseName: "V",
            dataType: "Double",
            value: { dataType: DataType.Double, value: 1 },
            accessLevel: AccessLevelFlag.CurrentRead | AccessLevelFlag.CurrentWrite,
            rolePermissions: [
                { roleId: anonymous, permissions: PermissionFlag.Read | PermissionFlag.Write | PermissionFlag.Browse }
            ]
        });

    /** counts the permissions() evaluations while `run` executes */
    function countPermissions(run: () => void): number {
        const store = space.permissions;
        const original = store.permissions.bind(store);
        let count = 0;
        (store as { permissions: unknown }).permissions = (...args: unknown[]) => {
            count += 1;
            return (original as (...a: unknown[]) => number)(...args);
        };
        try {
            run();
        } finally {
            (store as { permissions: unknown }).permissions = original;
        }
        return count;
    }

    it("evaluates the permissions once per value status check", () => {
        const v = addVariable();
        const context = contextWith([role1]);
        const count = countPermissions(() => {
            space.permissions.readValueStatus(context, v.index);
        });
        should(count).eql(1);
    });

    it("evaluates the permissions once per UserAccessLevel attribute read through the view", () => {
        const v = addVariable();
        const context = contextWith([role1]);
        const count = countPermissions(() => {
            v.readAttribute(context, AttributeIds.UserAccessLevel);
        });
        should(count).eql(1);
    });

    it("never emits the reserved bit 7 on the wire", () => {
        const v = space.addVariable({
            browseName: "V",
            dataType: "Double",
            value: { dataType: DataType.Double, value: 1 },
            accessLevel: 0x80 | AccessLevelFlag.CurrentRead,
            userAccessLevel: 0x80 | AccessLevelFlag.CurrentRead
        });
        // the stored columns carry the reserved bit; the answer masks it, as the classic read does
        should(space.permissions.userAccessLevel(null, v.index)).eql(AccessLevelFlag.CurrentRead);
    });
});

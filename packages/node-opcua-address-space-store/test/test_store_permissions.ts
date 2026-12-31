import type { ISessionContext, IVariableHistorian } from "node-opcua-address-space-base";
import { AccessLevelExFlag, AccessLevelFlag, AttributeIds, NodeClass, PermissionFlag } from "node-opcua-data-model";
import { DataValue, TimestampsToReturn } from "node-opcua-data-value";
import { type NodeId, resolveNodeId } from "node-opcua-nodeid";
import { NumericRange } from "node-opcua-numeric-range";
import { StatusCodes } from "node-opcua-status-code";
import { MessageSecurityMode } from "node-opcua-types";
import { DataType, Variant } from "node-opcua-variant";
import should from "should";
import { StoreAddressSpace, StoreServices, type StoreVariableView } from "../source/index.js";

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

describe("StorePermissions chains, fourth step (the stored column, as the classic chains test it)", () => {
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

    it("denies the read at the fourth step when the stored column withholds CurrentRead, though accessLevel and permissions allow it", () => {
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

    it("denies the write at the fourth step when the stored column withholds CurrentWrite", () => {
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

    it("denies the history read at the fourth step when the stored column withholds HistoryRead", () => {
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
        // Both preserves the picoseconds field (a Neither read would clear them), so the
        // assertion pins the wire shape; the source timestamp itself is cleared for a
        // non-Value attribute. Repeated reads sample fresh clock readings: a helper that
        // stamped the clock's picoseconds would fail on any nonzero reading.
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

    it("answers BadNodeIdUnknown through a held view of a deleted Variable", () => {
        const v = space.addVariable({
            browseName: "V",
            nodeId: "ns=2;s=V",
            dataType: "Double",
            value: { dataType: DataType.Double, value: 1 },
            accessLevel: AccessLevelFlag.CurrentRead | AccessLevelFlag.CurrentWrite
        });
        const context = contextWith([role1]);
        space.deleteNode(v);
        // the derived branch must not bypass the reader's deleted-node check
        const dataValue = v.readAttribute(context, AttributeIds.UserAccessLevel);
        should(dataValue.statusCode).eql(StatusCodes.BadNodeIdUnknown);
        // the other attributes through the same held view answer the same
        should(v.readAttribute(context, AttributeIds.AccessLevel).statusCode).eql(StatusCodes.BadNodeIdUnknown);
    });

    it("answers BadNodeIdUnknown through a held view whose index a new node has reused", () => {
        const stale = space.addVariable({
            browseName: "V",
            nodeId: "ns=2;s=V",
            dataType: "Double",
            value: { dataType: DataType.Double, value: 1 },
            accessLevel: AccessLevelFlag.CurrentRead | AccessLevelFlag.CurrentWrite
        });
        const context = contextWith([role1]);
        space.deleteNode(stale);
        const replacement = space.addVariable({
            browseName: "V2",
            nodeId: "ns=2;s=V2",
            dataType: "Double",
            value: { dataType: DataType.Double, value: 2 },
            accessLevel: AccessLevelFlag.CurrentRead
        });
        // the allocator reuses the freed index: the held view is of the deleted node, not
        // of the replacement, and must not read the replacement's row
        should(replacement.index).eql(stale.index);
        should(stale.readAttribute(context, AttributeIds.UserAccessLevel).statusCode).eql(StatusCodes.BadNodeIdUnknown);
        should(stale.readAttribute(context, AttributeIds.AccessLevel).statusCode).eql(StatusCodes.BadNodeIdUnknown);
        // the replacement's own view reads normally
        should(replacement.readAttribute(context, AttributeIds.UserAccessLevel).statusCode).eql(StatusCodes.Good);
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

    it("evaluates the permissions once on a successful session status check", () => {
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

    it("evaluates the permissions once per UserAccessLevel attribute read through the Read service", () => {
        const v = addVariable();
        const services = new StoreServices(space);
        const context = contextWith([role1]);
        const count = countPermissions(() => {
            services.read(context, { nodeId: v.nodeId, attributeId: AttributeIds.UserAccessLevel }, 0);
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

describe("AccessLevelEx attribute", () => {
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

    const readAccessLevelEx = (nodeId: string, context: ISessionContext | null) =>
        services.read(context, { nodeId, attributeId: AttributeIds.AccessLevelEx }, 0);

    it("defaults to the accessLevel, whose bits are its first 8", () => {
        space.addVariable({
            browseName: "V",
            nodeId: "ns=2;s=V",
            dataType: "Double",
            value: { dataType: DataType.Double, value: 1 },
            accessLevel: AccessLevelFlag.CurrentRead | AccessLevelFlag.CurrentWrite
        });
        const dataValue = readAccessLevelEx("ns=2;s=V", null);
        should(dataValue.statusCode).eql(StatusCodes.Good);
        should(dataValue.value.dataType).eql(DataType.UInt32);
        should(dataValue.value.value).eql(AccessLevelFlag.CurrentRead | AccessLevelFlag.CurrentWrite);
    });

    it("answers the stored flags, extended bits included", () => {
        const flags = AccessLevelFlag.CurrentRead | AccessLevelExFlag.NonatomicRead | AccessLevelExFlag.Constant;
        space.addVariable({
            browseName: "V",
            nodeId: "ns=2;s=V",
            dataType: "Double",
            value: { dataType: DataType.Double, value: 1 },
            accessLevel: AccessLevelFlag.CurrentRead,
            accessLevelEx: flags
        });
        const dataValue = readAccessLevelEx("ns=2;s=V", null);
        should(dataValue.statusCode).eql(StatusCodes.Good);
        should(dataValue.value.value).eql(flags);
        // the same value through the node view
        const view = space.findNode("ns=2;s=V");
        should(view?.readAttribute(null, AttributeIds.AccessLevelEx).value.value).eql(flags);
    });

    it("answers BadAttributeIdInvalid on a node class that has no AccessLevelEx", () => {
        space.addObject({ browseName: "O", nodeId: "ns=2;s=O" });
        const dataValue = readAccessLevelEx("ns=2;s=O", null);
        should(dataValue.statusCode).eql(StatusCodes.BadAttributeIdInvalid);
    });

    it("shows a later accessLevel raise in AccessLevelEx (installHistoricalDataNode)", () => {
        // setAccessLevels updates the accessLevel columns only: the composed getter must
        // show the new HistoryRead bit in AccessLevelEx without a third column update
        space.historianFactory = () => ({}) as unknown as IVariableHistorian;
        const v = space.addVariable({
            browseName: "V",
            nodeId: "ns=2;s=V",
            dataType: "Double",
            value: { dataType: DataType.Double, value: 1 },
            accessLevel: AccessLevelFlag.CurrentRead | AccessLevelFlag.CurrentWrite
        });
        space.installHistoricalDataNode(v);
        const accessLevel = services.read(null, { nodeId: "ns=2;s=V", attributeId: AttributeIds.AccessLevel }, 0);
        should(accessLevel.value.value).eql(
            AccessLevelFlag.CurrentRead | AccessLevelFlag.CurrentWrite | AccessLevelFlag.HistoryRead
        );
        const dataValue = readAccessLevelEx("ns=2;s=V", null);
        should(dataValue.statusCode).eql(StatusCodes.Good);
        should(dataValue.value.value).eql(accessLevel.value.value);
    });

    it("composes the low bits from the accessLevel when accessLevelEx is given without them", () => {
        // bits 0-7 of a given accessLevelEx are ignored in favour of accessLevel
        space.addVariable({
            browseName: "V",
            nodeId: "ns=2;s=V",
            dataType: "Double",
            value: { dataType: DataType.Double, value: 1 },
            accessLevel: AccessLevelFlag.CurrentRead | AccessLevelFlag.CurrentWrite,
            accessLevelEx: AccessLevelExFlag.Constant
        });
        const dataValue = readAccessLevelEx("ns=2;s=V", null);
        should(dataValue.statusCode).eql(StatusCodes.Good);
        should(dataValue.value.value).eql(AccessLevelFlag.CurrentRead | AccessLevelFlag.CurrentWrite | AccessLevelExFlag.Constant);
    });

    it("keeps the extended bits when a member is instantiated", () => {
        // #copyMember copies accessLevelEx with the member
        space.store.addNode({
            nodeId: resolveNodeId("ns=0;i=78"),
            nodeClass: NodeClass.Object,
            browseName: "Mandatory",
            browseNameNamespace: 0
        });
        space.store.addNode({
            nodeId: resolveNodeId("ns=2;i=100"),
            nodeClass: NodeClass.ObjectType,
            browseName: "MyType",
            browseNameNamespace: 2
        });
        space.addVariable({
            browseName: "M",
            nodeId: "ns=2;s=M",
            componentOf: "ns=2;i=100",
            references: [{ referenceType: resolveNodeId("ns=0;i=37"), nodeId: resolveNodeId("ns=0;i=78") }],
            dataType: "Double",
            value: { dataType: DataType.Double, value: 1 },
            accessLevel: AccessLevelFlag.CurrentRead | AccessLevelFlag.CurrentWrite,
            accessLevelEx: AccessLevelExFlag.Constant
        });
        const instance = space.instantiate({
            typeDefinition: "ns=2;i=100",
            browseName: "I",
            nodeId: "ns=2;s=I"
        });
        const copy = instance.findReferences(resolveNodeId("ns=0;i=47"), true)[0]?.node;
        if (!copy) throw new Error("the member was not instantiated");
        const dataValue = copy.readAttribute(null, AttributeIds.AccessLevelEx);
        should(dataValue.statusCode).eql(StatusCodes.Good);
        should(dataValue.value.value).eql(AccessLevelFlag.CurrentRead | AccessLevelFlag.CurrentWrite | AccessLevelExFlag.Constant);
    });

    it("keeps the extended bits of an accessLevel given to store.addNode", () => {
        // the insert default takes the record's accessLevel, not the column already cut to 8 bits
        space.store.addNode({
            nodeId: resolveNodeId("ns=2;s=V"),
            nodeClass: NodeClass.Variable,
            browseName: "V",
            browseNameNamespace: 2,
            accessLevel: 0x403 // CurrentRead | CurrentWrite | WriteFullArrayOnly
        });
        const dataValue = readAccessLevelEx("ns=2;s=V", null);
        should(dataValue.statusCode).eql(StatusCodes.Good);
        should(dataValue.value.value).eql(0x403);
    });

    it("masks the reserved bits of a given accessLevelEx", () => {
        // reserved bit 7 and bits 14-31 never leave the store
        space.addVariable({
            browseName: "V",
            nodeId: "ns=2;s=V",
            dataType: "Double",
            value: { dataType: DataType.Double, value: 1 },
            accessLevel: AccessLevelFlag.CurrentRead | AccessLevelFlag.CurrentWrite,
            accessLevelEx: 0xffffffff
        });
        const dataValue = readAccessLevelEx("ns=2;s=V", null);
        should(dataValue.statusCode).eql(StatusCodes.Good);
        should(dataValue.value.value).eql(0x3f03);
    });
});

describe("a held view of a deleted Variable whose index a new node has reused", () => {
    let space: StoreAddressSpace;
    let stale: StoreVariableView;
    let replacement: StoreVariableView;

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
        stale = space.addVariable({
            browseName: "V",
            nodeId: "ns=2;s=V",
            dataType: "Double",
            value: { dataType: DataType.Double, value: 1 },
            accessLevel: AccessLevelFlag.CurrentRead | AccessLevelFlag.CurrentWrite
        });
        space.deleteNode(stale);
        replacement = space.addVariable({
            browseName: "V2",
            nodeId: "ns=2;s=V2",
            dataType: "Double",
            value: { dataType: DataType.Double, value: 42 },
            accessLevel: AccessLevelFlag.CurrentRead | AccessLevelFlag.CurrentWrite
        });
        // the allocator reuses the freed index: the held view is of the deleted node
        should(replacement.index).eql(stale.index);
    });

    it("readValue answers BadNodeIdUnknown, not the replacement's value", () => {
        should(stale.readValue(null).statusCode).eql(StatusCodes.BadNodeIdUnknown);
    });

    it("readValueStatus answers BadNodeIdUnknown", () => {
        should(stale.readValueStatus(null)).eql(StatusCodes.BadNodeIdUnknown);
    });

    it("writeValue answers BadNodeIdUnknown and leaves the replacement's value alone", () => {
        const status = stale.writeValue(new DataValue({ value: new Variant({ dataType: DataType.Double, value: 7 }) }), null);
        should(status).eql(StatusCodes.BadNodeIdUnknown.value);
        should(replacement.readValue(null).value.value).eql(42);
    });

    it("setValueFromSource throws and leaves the replacement's value alone", () => {
        should(() => stale.setValueFromSource({ dataType: DataType.Double, value: 8 })).throw();
        should(replacement.readValue(null).value.value).eql(42);
    });

    it("bindVariable throws and leaves the replacement unbound", () => {
        should(() => stale.bindVariable({ get: () => new Variant({ dataType: DataType.Double, value: 9 }) })).throw();
        should(replacement.readValue(null).value.value).eql(42);
    });

    it("deleteNode refuses the stale view and leaves the replacement alive", () => {
        should(() => space.deleteNode(stale)).throw(/deleted/);
        should(space.findNode("ns=2;s=V2")).not.eql(null);
        should(replacement.readValue(null).value.value).eql(42);
    });

    it("installHistoricalDataNode refuses the stale view and leaves the replacement alone", () => {
        space.historianFactory = () => ({}) as unknown as IVariableHistorian;
        should(() => space.installHistoricalDataNode(stale)).throw(/deleted/);
        should(space.store.nodes.accessLevel(replacement.index)).eql(AccessLevelFlag.CurrentRead | AccessLevelFlag.CurrentWrite);
        should(space.store.nodes.historizing(replacement.index)).eql(false);
    });

    it("the stale view's listeners do not touch the replacement's WATCHED flag", () => {
        const nodes = space.store.nodes;
        const onChange = () => {};
        replacement.addListener("value_changed", onChange);
        should(nodes.isWatched(replacement.index)).eql(true);
        // the application still holds the stale view and changes its own listeners
        stale.addListener("value_changed", onChange);
        stale.removeListener("value_changed", onChange);
        should(nodes.isWatched(replacement.index)).eql(true);
        replacement.removeListener("value_changed", onChange);
    });
});

describe("a held view of a deleted node passed as a reference or bound", () => {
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

    const staleVariable = (): { stale: StoreVariableView; replacement: StoreVariableView } => {
        const stale = space.addVariable({
            browseName: "V",
            nodeId: "ns=2;s=V",
            dataType: "Double",
            value: { dataType: DataType.Double, value: 1 },
            accessLevel: AccessLevelFlag.CurrentRead | AccessLevelFlag.CurrentWrite
        });
        space.deleteNode(stale);
        const replacement = space.addVariable({
            browseName: "W",
            nodeId: "ns=2;s=W",
            dataType: "Double",
            value: { dataType: DataType.Double, value: 42 },
            accessLevel: AccessLevelFlag.CurrentRead | AccessLevelFlag.CurrentWrite
        });
        should(replacement.index).eql(stale.index);
        return { stale, replacement };
    };

    it("addVariable with componentOf the stale view throws and attaches nothing", () => {
        const { stale, replacement } = staleVariable();
        should(() =>
            space.addVariable({
                browseName: "C",
                nodeId: "ns=2;s=C",
                componentOf: stale,
                dataType: "Double",
                value: { dataType: DataType.Double, value: 1 }
            })
        ).throw(/deleted/);
        // the references are resolved before the node is added: nothing is left behind
        should(space.findNode("ns=2;s=C")).eql(null);
        should(replacement.findReferences(resolveNodeId("ns=0;i=47"), true).length).eql(0);
    });

    it("addReference from the stale view throws and leaves the replacement without the reference", () => {
        const { stale, replacement } = staleVariable();
        should(() => space.addReference(stale, resolveNodeId("ns=0;i=47"), replacement)).throw(/deleted/);
        should(replacement.findReferences(resolveNodeId("ns=0;i=47"), true).length).eql(0);
    });

    it("bindMethod on a stale Method view throws and leaves the replacement unbound", () => {
        const staleMethod = space.addMethod({ browseName: "M", nodeId: "ns=2;s=M" });
        space.deleteNode(staleMethod);
        const newMethod = space.addMethod({ browseName: "M2", nodeId: "ns=2;s=M2" });
        should(newMethod.index).eql(staleMethod.index);
        should(() => staleMethod.bindMethod(() => ({ statusCode: StatusCodes.Good, outputArguments: [] }))).throw(/deleted/);
        should(newMethod.isBound).eql(false);
    });
});

describe("StorePermissions#namespaceDefaults version guard", () => {
    let space: StoreAddressSpace;

    beforeEach(() => {
        space = new StoreAddressSpace({ expectedNodes: 64 });
        space.registerNamespace("http://opcfoundation.org/UA/");
        space.registerNamespace("urn:test:metadata");

        // bare type nodes the adds resolve
        const bare = (id: string, nodeClass: NodeClass, browseName: string) =>
            space.store.addNode({ nodeId: resolveNodeId(id), nodeClass, browseName, browseNameNamespace: 0 });
        bare("ns=0;i=7", NodeClass.DataType, "UInt32");
        bare("ns=0;i=58", NodeClass.ObjectType, "BaseObjectType");
        bare("ns=0;i=68", NodeClass.VariableType, "PropertyType");

        // the Server/Namespaces folder #findMetadata searches under
        bare("ns=0;i=11715", NodeClass.Object, "Namespaces");

        // the namespace metadata object: a component of Server/Namespaces, named by the URI
        space.addObject({
            browseName: "1:urn:test:metadata",
            nodeId: "ns=1;s=Metadata",
            componentOf: "ns=0;i=11715"
        });

        // a PARTIAL metadata tree: only DefaultAccessRestrictions is present;
        // DefaultRolePermissions and DefaultUserRolePermissions are absent (index -1)
        space.addVariable({
            browseName: "0:DefaultAccessRestrictions",
            nodeId: "ns=1;s=DefaultAccessRestrictions",
            propertyOf: "ns=1;s=Metadata",
            dataType: "UInt32",
            value: { dataType: DataType.UInt32, value: 0 }
        });

        // build the reference name index so getPropertyByName can find the Default* properties
        space.compact();
    });

    it("caches the defaults when a Default* property is absent — no re-read on every access", () => {
        const d1 = space.permissions.namespaceDefaults(1);
        const d2 = space.permissions.namespaceDefaults(1);
        // without the version guard, values.version(-1) reads undefined ≠ the captured 0,
        // so every call re-runs #readMetadata and returns a fresh object instead of the cache
        should(d1).equal(d2);
    });

    it("still re-reads when a present property's value changes", () => {
        const d1 = space.permissions.namespaceDefaults(1);
        const prop = space.findNode("ns=1;s=DefaultAccessRestrictions") as StoreVariableView;
        prop.setValueFromSource({ dataType: DataType.UInt32, value: 1 });
        const d2 = space.permissions.namespaceDefaults(1);
        // the version of a present property moved, so a re-read is correct — and it picks up the new value
        should(d2.accessRestrictions).eql(1);
        should(d1).not.equal(d2);
    });
});

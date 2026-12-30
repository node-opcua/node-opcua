import {
    AccessLevelFlag,
    AccessRestrictionsFlag,
    AttributeIds,
    makeAccessLevelFlag,
    makePermissionFlag
} from "node-opcua-data-model";
import { describeWithLeakDetector as describe } from "node-opcua-leak-detector";
import { resolveNodeId } from "node-opcua-nodeid";
import { StatusCodes } from "node-opcua-status-code";
import {
    type CallMethodResultOptions,
    HistoryData,
    HistoryReadResult,
    PermissionType,
    ReadRawModifiedDetails,
    type RolePermissionTypeOptions
} from "node-opcua-types";
import { DataType, Variant } from "node-opcua-variant";
import should from "should";
import {
    type AddressSpace,
    type ContinuationPoint,
    ContinuationPointManager,
    type ISessionContext,
    makeRoles,
    type Namespace,
    SessionContext,
    setNamespaceMetaData,
    type UAMethod,
    type UAObject,
    WellKnownRoles
} from "../dist/api/index.js";

// let's make sure should don't get removed by typescript optimizer
const _keep_should = should;

import { date_add, getMiniAddressSpace, makeMockSessionContext } from "../testHelpers.js";

// canUserXXXHistory methods are implemented on UAVariableImpl but are not part of the public UAVariable interface
interface UAVariableWithHistoryPermissions {
    canUserReadHistory(context: ISessionContext): boolean;
    canUserInsertHistory(context: ISessionContext): boolean;
    canUserModifyHistory(context: ISessionContext): boolean;
    canUserDeleteHistory(context: ISessionContext): boolean;
}

describe("Variable#setPermissions & checkPermission", () => {
    let addressSpace: AddressSpace;
    let _namespace: Namespace;
    before(async () => {
        addressSpace = await getMiniAddressSpace();
        _namespace = addressSpace.getOwnNamespace();
    });
    after(() => {
        addressSpace.dispose();
    });

    it("checkPermission-v1 should obey default flags when variable has no specific permission", () => {
        const context = new SessionContext();
        context.getCurrentUserRoles = () => {
            return [WellKnownRoles.AuthenticatedUser, WellKnownRoles.Engineer].map((r: number) => resolveNodeId(r));
        };

        const someNode = addressSpace.getOwnNamespace().addVariable({
            browseName: "SomeNode",
            dataType: DataType.Double,
            userAccessLevel: "CurrentRead"
        });
        context.checkPermission(someNode, PermissionType.Read).should.eql(true);
        context.checkPermission(someNode, PermissionType.Write).should.eql(true);

        const dataValue = someNode.readAttribute(context, AttributeIds.UserAccessLevel);
        dataValue.value.value.should.eql(makeAccessLevelFlag("CurrentRead"));
        someNode.isUserWritable(context).should.eql(false);
        someNode.isUserReadable(context).should.eql(true);
    });
    it("checkPermission-v2 should obey default flags when variable has no specific permission", () => {
        const context = new SessionContext();
        context.getCurrentUserRoles = () => {
            return [WellKnownRoles.AuthenticatedUser, WellKnownRoles.Engineer].map((r: number) => resolveNodeId(r));
        };

        const someVariable1 = addressSpace.getOwnNamespace().addVariable({
            browseName: "SomeVariable1",
            dataType: DataType.Double,
            accessLevel: "CurrentRead | CurrentWrite",
            userAccessLevel: "CurrentRead"
        });
        someVariable1.setRolePermissions([{ roleId: WellKnownRoles.Engineer, permissions: makePermissionFlag("Read | Write") }]);
        // someVariable1.setPermissions({
        //     [Permission.Read]: ["!*", WellKnownRoles.Engineer],
        //     [Permission.Write]: ["!*", WellKnownRoles.Engineer],
        // });

        context.checkPermission(someVariable1, PermissionType.Read).should.eql(true);
        context.checkPermission(someVariable1, PermissionType.Write).should.eql(true);

        const someVariable2 = addressSpace.getOwnNamespace().addVariable({
            browseName: "SomeVariable2",
            dataType: DataType.Double,
            userAccessLevel: "CurrentRead"
        });
        someVariable2.setRolePermissions([
            { roleId: WellKnownRoles.ConfigureAdmin, permissions: makePermissionFlag("Read | Write") }
        ]);
        // someVariable2.setPermissions({
        //     [Permission.Read]: ["!*", WellKnownRoles.ConfigureAdmin],
        //     [Permission.Write]: ["!*", WellKnownRoles.ConfigureAdmin]
        // });

        context.checkPermission(someVariable2, PermissionType.Read).should.eql(false);
        context.checkPermission(someVariable2, PermissionType.Write).should.eql(false);

        const someVariable3 = addressSpace.getOwnNamespace().addVariable({
            browseName: "SomeVariable3",
            dataType: DataType.Double,
            userAccessLevel: "CurrentRead"
        });
        someVariable3.setRolePermissions([
            { roleId: WellKnownRoles.ConfigureAdmin, permissions: makePermissionFlag("Read | Write") }
        ]);
        // someVariable3.setPermissions({
        //     [Permission.Read]: ["*", "!" + WellKnownRoles.Engineer],
        //     [Permission.Write]: ["!*", "!" + WellKnownRoles.Engineer]
        // });

        context.checkPermission(someVariable3, PermissionType.Read).should.eql(false);
        context.checkPermission(someVariable3, PermissionType.Write).should.eql(false);
    });
});

async function defaultMethod(
    this: UAMethod,
    _inputArguments: Variant[],
    _context: ISessionContext
): Promise<CallMethodResultOptions> {
    /** empty */
    return { statusCode: StatusCodes.Good };
}
describe("Method#setPermissions & checkPermission", () => {
    let addressSpace: AddressSpace;
    let _namespace: Namespace;
    let someObject: UAObject;
    before(async () => {
        addressSpace = await getMiniAddressSpace();
        _namespace = addressSpace.getOwnNamespace();
        someObject = addressSpace.getOwnNamespace().addObject({
            browseName: "SomeName",
            nodeId: "i=13"
        });
    });
    after(() => {
        addressSpace.dispose();
    });
    it("checkPermission-m1 should obey default flags when method has no specific permission", () => {
        const someMethod = addressSpace.getOwnNamespace().addMethod(someObject, {
            browseName: "SomeNode",
            executable: true,
            userExecutable: true
        });
        someMethod.bindMethod(defaultMethod);

        const context = new SessionContext();
        context.getCurrentUserRoles = () => makeRoles([WellKnownRoles.AuthenticatedUser, WellKnownRoles.Engineer]);

        context.checkPermission(someMethod, PermissionType.Call).should.eql(true);
    });
    it("checkPermission-m2 should obey default flags when method has no specific permission", () => {
        const context = new SessionContext();
        context.getCurrentUserRoles = () => makeRoles([WellKnownRoles.AuthenticatedUser, WellKnownRoles.Engineer]);

        const someMethod = addressSpace.getOwnNamespace().addMethod(someObject, {
            browseName: "SomeNode",
            executable: true,
            userExecutable: true
        });
        someMethod.bindMethod(defaultMethod);

        someMethod.setRolePermissions([{ roleId: WellKnownRoles.Engineer, permissions: makePermissionFlag("Call") }]);
        // someMethod.setPermissions({
        //     [Permission.Call]: ["!*", WellKnownRoles.Engineer],
        // });

        context.checkPermission(someMethod, PermissionType.Call).should.eql(true);

        const someMethod2 = addressSpace.getOwnNamespace().addMethod(someObject, {
            browseName: "SomeMethod2",
            executable: true,
            userExecutable: true
        });
        someMethod2.bindMethod(defaultMethod);

        someMethod2.setRolePermissions([{ roleId: WellKnownRoles.ConfigureAdmin, permissions: makePermissionFlag("Call") }]);
        // someMethod2.setPermissions({
        //     [Permission.Call]: ["!*", WellKnownRoles.ConfigureAdmin]
        // });
        context.checkPermission(someMethod2, PermissionType.Call).should.eql(false);

        const someMethod3 = addressSpace.getOwnNamespace().addMethod(someObject, {
            browseName: "SomeMethod3",
            executable: true,
            userExecutable: true
        });
        someMethod3.bindMethod(defaultMethod);

        someMethod3.setRolePermissions([{ roleId: WellKnownRoles.ConfigureAdmin, permissions: makePermissionFlag("Call") }]);
        // someMethod3.setPermissions({
        //     [Permission.Call]: ["!*", WellKnownRoles.ConfigureAdmin]
        // });

        context.checkPermission(someMethod3, PermissionType.Call).should.eql(false);
    });
    it("checkPermission-m3 UserExecutable flag should be false if user has no Call permission #1197", () => {
        const _namespace1 = addressSpace.getOwnNamespace();
        const context = new SessionContext();

        const someMethod = addressSpace.getOwnNamespace().addMethod(someObject, {
            browseName: "MethodForTest3",
            executable: true,
            userExecutable: true
        });
        someMethod.bindMethod(defaultMethod);
        // every role may see the method (Browse), only the Engineer may call it
        someMethod.setRolePermissions([
            { roleId: WellKnownRoles.Engineer, permissions: makePermissionFlag("Browse | Call") },
            { roleId: WellKnownRoles.Anonymous, permissions: makePermissionFlag("Browse") }
        ]);

        context.getCurrentUserRoles = () => makeRoles([WellKnownRoles.AuthenticatedUser, WellKnownRoles.Engineer]);
        someMethod.readAttribute(context, AttributeIds.Executable).value.value.should.eql(true);
        someMethod.readAttribute(context, AttributeIds.UserExecutable).value.value.should.eql(true);

        context.getCurrentUserRoles = () => makeRoles([WellKnownRoles.Anonymous]);
        someMethod.readAttribute(context, AttributeIds.Executable).value.value.should.eql(true);
        someMethod.readAttribute(context, AttributeIds.UserExecutable).value.value.should.eql(false);
    });

    it("checkPermission-WriteHistorizing", async () => {
        const _namespace1 = addressSpace.getOwnNamespace();
        const context = new SessionContext();

        const uaVariable = addressSpace.getOwnNamespace().addVariable({
            browseName: "VariableForTestHistorizing",
            dataType: "Double",
            historizing: true
        });
        uaVariable.setRolePermissions([
            { roleId: WellKnownRoles.Engineer, permissions: PermissionType.ReadHistory | PermissionType.WriteHistorizing }
        ]);
        const _haConfiguration = addressSpace.getOwnNamespace().addObject({
            componentOf: uaVariable,
            browseName: "HA Configuration"
        });

        context.getCurrentUserRoles = () => makeRoles([WellKnownRoles.AuthenticatedUser, WellKnownRoles.Engineer]);
        (
            await uaVariable.writeAttribute(context, {
                attributeId: AttributeIds.Historizing,
                value: { value: { dataType: DataType.Boolean, value: true } }
            })
        ).should.eql(StatusCodes.Good);

        context.getCurrentUserRoles = () => makeRoles([WellKnownRoles.Anonymous]);
        (
            await uaVariable.writeAttribute(context, {
                attributeId: AttributeIds.Historizing,
                value: { value: { dataType: DataType.Boolean, value: true } }
            })
        ).should.eql(StatusCodes.BadUserAccessDenied);
    });

    it("checkPermission-ReadHistory", async () => {
        const _namespace1 = addressSpace.getOwnNamespace();
        // a real ContinuationPointManager: this test actually reads history through it
        const context = makeMockSessionContext({ continuationPointManager: new ContinuationPointManager() });

        const uaVariable = addressSpace.getOwnNamespace().addVariable({
            browseName: "VariableForTestReadHistory",
            dataType: "Double",
            historizing: true,
            accessLevel: AccessLevelFlag.HistoryRead | AccessLevelFlag.HistoryWrite
        });
        addressSpace.installHistoricalDataNode(uaVariable, {
            maxOnlineValues: 3 // Only very few values !!!!
        });
        uaVariable.setRolePermissions([{ roleId: WellKnownRoles.Engineer, permissions: PermissionType.ReadHistory }]);
        const _haConfiguration = addressSpace.getOwnNamespace().addObject({
            componentOf: uaVariable,
            browseName: "HA Configuration"
        });

        context.getCurrentUserRoles = () => makeRoles([WellKnownRoles.AuthenticatedUser, WellKnownRoles.Engineer]);
        (uaVariable as unknown as UAVariableWithHistoryPermissions).canUserReadHistory(context).should.eql(true);
        (uaVariable as unknown as UAVariableWithHistoryPermissions).canUserInsertHistory(context).should.eql(false);
        (uaVariable as unknown as UAVariableWithHistoryPermissions).canUserModifyHistory(context).should.eql(false);
        (uaVariable as unknown as UAVariableWithHistoryPermissions).canUserDeleteHistory(context).should.eql(false);

        context.getCurrentUserRoles = () => makeRoles([WellKnownRoles.Anonymous]);
        (uaVariable as unknown as UAVariableWithHistoryPermissions).canUserReadHistory(context).should.eql(false);
        (uaVariable as unknown as UAVariableWithHistoryPermissions).canUserInsertHistory(context).should.eql(false);
        (uaVariable as unknown as UAVariableWithHistoryPermissions).canUserModifyHistory(context).should.eql(false);
        (uaVariable as unknown as UAVariableWithHistoryPermissions).canUserDeleteHistory(context).should.eql(false);

        const today = new Date();

        const historyReadDetails = new ReadRawModifiedDetails({
            endTime: date_add(today, { seconds: 10 }),
            isReadModified: false,
            numValuesPerNode: 1000,
            // this test is about role-based access control, not bounds; with no value ever
            // pushed to this node, returnBounds true would turn the expected GoodNoData below
            // into two Bad_BoundNotFound entries
            returnBounds: false,
            startTime: date_add(today, { seconds: -10 })
        });
        const indexRange = null;
        const dataEncoding = null;
        const continuationPoint: ContinuationPoint | null = null;

        context.getCurrentUserRoles = () => makeRoles([WellKnownRoles.AuthenticatedUser, WellKnownRoles.Engineer]);
        {
            const r = await uaVariable.historyRead(context, historyReadDetails, indexRange, dataEncoding, { continuationPoint });
            r.statusCode.should.eql(StatusCodes.GoodNoData);
        }
        context.getCurrentUserRoles = () => makeRoles([WellKnownRoles.Anonymous]);
        {
            const r = await uaVariable.historyRead(context, historyReadDetails, indexRange, dataEncoding, { continuationPoint });
            r.statusCode.should.eql(StatusCodes.BadUserAccessDenied);
        }
    });

    it("checkPermission-ReadHistory with a historyRead function given by the application", async () => {
        const context = makeMockSessionContext({ continuationPointManager: new ContinuationPointManager() });

        let calls = 0;
        const uaVariable = addressSpace.getOwnNamespace().addVariable({
            browseName: "VariableForTestReadHistoryBound",
            dataType: "Double",
            historizing: true,
            accessLevel: AccessLevelFlag.CurrentRead | AccessLevelFlag.HistoryRead,
            value: {
                get: () => new Variant({ dataType: DataType.Double, value: 42 }),
                historyRead: (_context, _details, _indexRange, _dataEncoding, _continuationData, callback) => {
                    calls++;
                    callback(
                        null,
                        new HistoryReadResult({ statusCode: StatusCodes.Good, historyData: new HistoryData({ dataValues: [] }) })
                    );
                }
            }
        });
        uaVariable.setRolePermissions([{ roleId: WellKnownRoles.Engineer, permissions: PermissionType.ReadHistory }]);

        const historyReadDetails = new ReadRawModifiedDetails({
            startTime: date_add(new Date(), { seconds: -10 }),
            endTime: date_add(new Date(), { seconds: 10 }),
            isReadModified: false,
            numValuesPerNode: 10,
            returnBounds: false
        });

        context.getCurrentUserRoles = () => makeRoles([WellKnownRoles.Anonymous]);
        {
            const r = await uaVariable.historyRead(context, historyReadDetails, null, null, { continuationPoint: null });
            r.statusCode.should.eql(StatusCodes.BadUserAccessDenied);
            calls.should.eql(0, "the function of the application must not run for this user");
        }
        context.getCurrentUserRoles = () => makeRoles([WellKnownRoles.AuthenticatedUser, WellKnownRoles.Engineer]);
        {
            const r = await uaVariable.historyRead(context, historyReadDetails, null, null, { continuationPoint: null });
            r.statusCode.should.eql(StatusCodes.Good);
            calls.should.eql(1);
        }
        uaVariable.setRolePermissions([{ roleId: WellKnownRoles.Engineer, permissions: PermissionType.Browse }]);
        {
            const r = await uaVariable.historyRead(context, historyReadDetails, null, null, { continuationPoint: null });
            r.statusCode.should.eql(StatusCodes.BadUserAccessDenied);
            calls.should.eql(1);
        }
    });

    it("checkPermission-InsertHistory", async () => {
        const _namespace1 = addressSpace.getOwnNamespace();
        const context = new SessionContext();

        const uaVariable = addressSpace.getOwnNamespace().addVariable({
            browseName: "VariableForTestInsertHistory",
            dataType: "Double",
            historizing: true,
            accessLevel: AccessLevelFlag.HistoryRead | AccessLevelFlag.HistoryWrite
        });
        uaVariable.setRolePermissions([{ roleId: WellKnownRoles.Engineer, permissions: PermissionType.InsertHistory }]);
        const _haConfiguration = addressSpace.getOwnNamespace().addObject({
            componentOf: uaVariable,
            browseName: "HA Configuration"
        });

        context.getCurrentUserRoles = () => makeRoles([WellKnownRoles.AuthenticatedUser, WellKnownRoles.Engineer]);
        (uaVariable as unknown as UAVariableWithHistoryPermissions).canUserInsertHistory(context).should.eql(true);
        (uaVariable as unknown as UAVariableWithHistoryPermissions).canUserModifyHistory(context).should.eql(false);
        (uaVariable as unknown as UAVariableWithHistoryPermissions).canUserDeleteHistory(context).should.eql(false);

        context.getCurrentUserRoles = () => makeRoles([WellKnownRoles.Anonymous]);
        (uaVariable as unknown as UAVariableWithHistoryPermissions).canUserInsertHistory(context).should.eql(false);
        (uaVariable as unknown as UAVariableWithHistoryPermissions).canUserModifyHistory(context).should.eql(false);
        (uaVariable as unknown as UAVariableWithHistoryPermissions).canUserDeleteHistory(context).should.eql(false);
    });

    it("checkPermission-ModifyHistory", async () => {
        const _namespace1 = addressSpace.getOwnNamespace();
        const context = new SessionContext();

        const uaVariable = addressSpace.getOwnNamespace().addVariable({
            browseName: "VariableForTestModifyHistory",
            dataType: "Double",
            historizing: true,
            accessLevel: AccessLevelFlag.HistoryRead | AccessLevelFlag.HistoryWrite
        });
        uaVariable.setRolePermissions([{ roleId: WellKnownRoles.Engineer, permissions: PermissionType.ModifyHistory }]);
        const _haConfiguration = addressSpace.getOwnNamespace().addObject({
            componentOf: uaVariable,
            browseName: "HA Configuration"
        });

        context.getCurrentUserRoles = () => makeRoles([WellKnownRoles.AuthenticatedUser, WellKnownRoles.Engineer]);
        (uaVariable as unknown as UAVariableWithHistoryPermissions).canUserReadHistory(context).should.eql(false);
        (uaVariable as unknown as UAVariableWithHistoryPermissions).canUserInsertHistory(context).should.eql(false);
        (uaVariable as unknown as UAVariableWithHistoryPermissions).canUserModifyHistory(context).should.eql(true);
        (uaVariable as unknown as UAVariableWithHistoryPermissions).canUserDeleteHistory(context).should.eql(false);

        context.getCurrentUserRoles = () => makeRoles([WellKnownRoles.Anonymous]);
        (uaVariable as unknown as UAVariableWithHistoryPermissions).canUserReadHistory(context).should.eql(false);
        (uaVariable as unknown as UAVariableWithHistoryPermissions).canUserInsertHistory(context).should.eql(false);
        (uaVariable as unknown as UAVariableWithHistoryPermissions).canUserModifyHistory(context).should.eql(false);
        (uaVariable as unknown as UAVariableWithHistoryPermissions).canUserDeleteHistory(context).should.eql(false);
    });
    it("checkPermission-DeleteHistory", async () => {
        const _namespace1 = addressSpace.getOwnNamespace();
        const context = new SessionContext();

        const uaVariable = addressSpace.getOwnNamespace().addVariable({
            browseName: "VariableForTestDeleteHistory",
            dataType: "Double",
            historizing: true,
            accessLevel: AccessLevelFlag.HistoryRead | AccessLevelFlag.HistoryWrite
        });
        uaVariable.setRolePermissions([{ roleId: WellKnownRoles.Engineer, permissions: PermissionType.DeleteHistory }]);
        const _haConfiguration = addressSpace.getOwnNamespace().addObject({
            componentOf: uaVariable,
            browseName: "HA Configuration"
        });

        context.getCurrentUserRoles = () => makeRoles([WellKnownRoles.AuthenticatedUser, WellKnownRoles.Engineer]);
        (uaVariable as unknown as UAVariableWithHistoryPermissions).canUserReadHistory(context).should.eql(false);
        (uaVariable as unknown as UAVariableWithHistoryPermissions).canUserInsertHistory(context).should.eql(false);
        (uaVariable as unknown as UAVariableWithHistoryPermissions).canUserModifyHistory(context).should.eql(false);
        (uaVariable as unknown as UAVariableWithHistoryPermissions).canUserDeleteHistory(context).should.eql(true);

        context.getCurrentUserRoles = () => makeRoles([WellKnownRoles.Anonymous]);
        (uaVariable as unknown as UAVariableWithHistoryPermissions).canUserReadHistory(context).should.eql(false);
        (uaVariable as unknown as UAVariableWithHistoryPermissions).canUserInsertHistory(context).should.eql(false);
        (uaVariable as unknown as UAVariableWithHistoryPermissions).canUserModifyHistory(context).should.eql(false);
        (uaVariable as unknown as UAVariableWithHistoryPermissions).canUserDeleteHistory(context).should.eql(false);
    });
});

describe("Namespace Permission", () => {
    let addressSpace: AddressSpace;
    before(async () => {
        addressSpace = await getMiniAddressSpace();
        const namespace1 = addressSpace.getOwnNamespace();
        console.log(namespace1.namespaceUri);
        setNamespaceMetaData(namespace1);
    });
    after(() => {
        addressSpace.dispose();
    });

    it("a variable without permissions should expose the default permission of its parent namespace", () => {
        const namespace1 = addressSpace.getOwnNamespace();

        const rolePermissions: RolePermissionTypeOptions[] = [
            {
                roleId: WellKnownRoles.Anonymous,
                permissions: PermissionType.None
            },
            {
                roleId: WellKnownRoles.AuthenticatedUser,
                permissions: PermissionType.Read | PermissionType.Write
            }
        ];
        namespace1.setDefaultRolePermissions(rolePermissions);

        const someObject = namespace1.addObject({
            browseName: "SomeName"
        });
        someObject.nodeId.namespace.should.eql(namespace1.index);

        should(someObject.getRolePermissions(false)).eql(null);
        should(someObject.getRolePermissions(true)?.map(({ roleId, permissions }) => ({ roleId: roleId.value, permissions }))).eql(
            rolePermissions
        );

        const contextAuthenticated = new SessionContext();
        contextAuthenticated.getCurrentUserRoles = () => makeRoles([WellKnownRoles.AuthenticatedUser, WellKnownRoles.Engineer]);

        contextAuthenticated.checkPermission(someObject, PermissionType.Call).should.eql(false);
        contextAuthenticated.checkPermission(someObject, PermissionType.Read).should.eql(true);
        contextAuthenticated.checkPermission(someObject, PermissionType.Write).should.eql(true);
        contextAuthenticated.checkPermission(someObject, PermissionType.Browse).should.eql(false);

        const contextAnonymous = new SessionContext();
        contextAnonymous.getCurrentUserRoles = () => makeRoles([WellKnownRoles.Anonymous]);

        contextAnonymous.checkPermission(someObject, PermissionType.Call).should.eql(false);
        contextAnonymous.checkPermission(someObject, PermissionType.Read).should.eql(false);
        contextAnonymous.checkPermission(someObject, PermissionType.Write).should.eql(false);
        contextAnonymous.checkPermission(someObject, PermissionType.Browse).should.eql(false);
    });
    it("a variable without permissions should expose the default AccessRestriction of its parent namespace", () => {
        // given a address space with 2 namespaces
        const namespace1 = addressSpace.getOwnNamespace();

        namespace1.setDefaultAccessRestrictions(AccessRestrictionsFlag.EncryptionRequired);

        const someObject = namespace1.addObject({
            browseName: "SomeName3"
        });

        someObject.getAccessRestrictions(true).should.eql(AccessRestrictionsFlag.EncryptionRequired);

        someObject.getAccessRestrictions(false).should.eql(AccessRestrictionsFlag.None);
    });
});

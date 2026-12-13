import { AccessRestrictionsFlag, makePermissionFlag } from "node-opcua-data-model";
import { describeWithLeakDetector as describe } from "node-opcua-leak-detector";
import { nodesets } from "node-opcua-nodesets";
import { PermissionType } from "node-opcua-types";
import should from "should";
import {
    AddressSpace,
    makeRoles,
    type Namespace,
    SessionContext,
    type UAMethod,
    type UAObject,
    type UAVariable,
    WellKnownRoles
} from "../dist/api/index.js";
import { generateAddressSpace } from "../nodeJS.js";
import { getMiniAddressSpace, mockSession } from "../testHelpers.js";

// OPC 10000-3 v1.05 6.4.2: the attribute values of an InstanceDeclaration are the initial values of the instance
describe("instantiate copies the RolePermissions and AccessRestrictions of the InstanceDeclarations", () => {
    let addressSpace: AddressSpace;
    let namespace: Namespace;

    const operatorOnly = [
        { roleId: WellKnownRoles.Operator, permissions: makePermissionFlag("Browse | Read | Call") },
        { roleId: WellKnownRoles.AuthenticatedUser, permissions: makePermissionFlag("Browse") }
    ];

    let declaredVariable: UAVariable;
    let declaredPlainVariable: UAVariable;
    let declaredMethod: UAMethod;
    let declaredObject: UAObject;
    let declaredNestedVariable: UAVariable;
    let declaredRestrictedVariable: UAVariable;
    let device: UAObject;

    before(async () => {
        addressSpace = await getMiniAddressSpace();
        namespace = addressSpace.getOwnNamespace();

        const deviceType = namespace.addObjectType({ browseName: "DeviceType" });
        declaredVariable = namespace.addVariable({
            componentOf: deviceType,
            browseName: "Setpoint",
            dataType: "Double",
            modellingRule: "Mandatory"
        });
        declaredPlainVariable = namespace.addVariable({
            componentOf: deviceType,
            browseName: "Plain",
            dataType: "Double",
            modellingRule: "Mandatory"
        });
        declaredRestrictedVariable = namespace.addVariable({
            componentOf: deviceType,
            browseName: "Encrypted",
            dataType: "Double",
            modellingRule: "Mandatory"
        });
        declaredMethod = namespace.addMethod(deviceType, { browseName: "Start", modellingRule: "Mandatory" });
        declaredObject = namespace.addObject({ componentOf: deviceType, browseName: "Sub", modellingRule: "Mandatory" });
        declaredNestedVariable = namespace.addVariable({
            componentOf: declaredObject,
            browseName: "Inner",
            dataType: "Double",
            modellingRule: "Mandatory"
        });

        declaredVariable.setRolePermissions(operatorOnly);
        declaredMethod.setRolePermissions(operatorOnly);
        declaredObject.setRolePermissions(operatorOnly);
        declaredNestedVariable.setRolePermissions(operatorOnly);
        declaredRestrictedVariable.setAccessRestrictions(AccessRestrictionsFlag.EncryptionRequired);

        device = deviceType.instantiate({ browseName: "Device1", organizedBy: addressSpace.rootFolder.objects });
    });
    after(() => {
        addressSpace.dispose();
    });

    function member<T>(parent: UAObject, name: string): T {
        const child = parent.getChildByName(name);
        should(child).not.eql(null);
        return child as T;
    }

    it("copies the RolePermissions of a Variable, as a separate array", () => {
        const instance = member<UAVariable>(device, "Setpoint");
        should(instance.rolePermissions).eql(declaredVariable.rolePermissions);
        should(instance.rolePermissions === declaredVariable.rolePermissions).eql(false);
        should(instance.rolePermissions?.length).eql(2);
    });

    it("copies the RolePermissions of a Method", () => {
        const instance = member<UAMethod>(device, "Start");
        should(instance.rolePermissions).eql(declaredMethod.rolePermissions);
        should(instance.rolePermissions === declaredMethod.rolePermissions).eql(false);
    });

    it("copies the RolePermissions of an Object member and of its nested members", () => {
        const instance = member<UAObject>(device, "Sub");
        should(instance.rolePermissions).eql(declaredObject.rolePermissions);
        const nested = member<UAVariable>(instance, "Inner");
        should(nested.rolePermissions).eql(declaredNestedVariable.rolePermissions);
        should(nested.rolePermissions === declaredNestedVariable.rolePermissions).eql(false);
    });

    it("copies the AccessRestrictions", () => {
        const instance = member<UAVariable>(device, "Encrypted");
        should(instance.accessRestrictions).eql(AccessRestrictionsFlag.EncryptionRequired);
        should(instance.rolePermissions).eql(undefined);
    });

    it("creates no table when the declaration has none", () => {
        const instance = member<UAVariable>(device, "Plain");
        should(declaredPlainVariable.rolePermissions).eql(undefined);
        should(instance.rolePermissions).eql(undefined);
        should(instance.accessRestrictions).eql(undefined);
        should(instance.getRolePermissions(false)).eql(null);
    });

    it("does not give the instance root the table of the type node (that table guards the type itself)", () => {
        should(device.rolePermissions).eql(undefined);
        const guardedType = namespace.addObjectType({ browseName: "GuardedRootType" });
        guardedType.setRolePermissions(operatorOnly);
        const root = guardedType.instantiate({ browseName: "GuardedRoot1", organizedBy: addressSpace.rootFolder.objects });
        should(root.rolePermissions).eql(undefined);
    });

    it("copies the table of a Property declaration of a VariableType", () => {
        const variableType = namespace.addVariableType({ browseName: "GuardedVariableType", dataType: "Double" });
        const declaredLimit = namespace.addVariable({
            propertyOf: variableType,
            browseName: "Limit",
            dataType: "Double",
            modellingRule: "Mandatory"
        });
        declaredLimit.setRolePermissions(operatorOnly);
        const variable = variableType.instantiate({ browseName: "GuardedVariable1", organizedBy: addressSpace.rootFolder.objects });
        const limit = variable.getPropertyByName("Limit");
        should(limit).not.eql(null);
        should(limit?.rolePermissions).eql(declaredLimit.rolePermissions);
    });

    it("copies the table of a member that comes from the type of a member", () => {
        const partType = namespace.addObjectType({ browseName: "GuardedPartType" });
        const declaredLevel = namespace.addVariable({
            componentOf: partType,
            browseName: "Level",
            dataType: "Double",
            modellingRule: "Mandatory"
        });
        declaredLevel.setRolePermissions(operatorOnly);
        const holderType = namespace.addObjectType({ browseName: "GuardedHolderType" });
        namespace.addObject({ componentOf: holderType, browseName: "Part", typeDefinition: partType, modellingRule: "Mandatory" });
        const holder = holderType.instantiate({ browseName: "GuardedHolder1", organizedBy: addressSpace.rootFolder.objects });
        const level = member<UAVariable>(member<UAObject>(holder, "Part"), "Level");
        should(level.rolePermissions).eql(declaredLevel.rolePermissions);
    });

    it("takes the table of the nearest declaration when a subtype declares a member again", () => {
        const baseType = namespace.addObjectType({ browseName: "GuardedBaseType" });
        for (const name of ["Redeclared", "Inherited"]) {
            namespace
                .addVariable({ componentOf: baseType, browseName: name, dataType: "Double", modellingRule: "Mandatory" })
                .setRolePermissions(operatorOnly);
        }
        const subType = namespace.addObjectType({ browseName: "GuardedSubType", subtypeOf: baseType });
        namespace.addVariable({ componentOf: subType, browseName: "Redeclared", dataType: "Float", modellingRule: "Mandatory" });
        const instance = subType.instantiate({ browseName: "GuardedSub1", organizedBy: addressSpace.rootFolder.objects });
        // the redeclaration replaces the base declaration, its attributes included
        should(member<UAVariable>(instance, "Redeclared").rolePermissions).eql(undefined);
        should(member<UAVariable>(instance, "Inherited").rolePermissions?.length).eql(2);
    });

    it("applies the copied RolePermissions to the instance member", () => {
        const instance = member<UAVariable>(device, "Setpoint");

        const anonymous = new SessionContext({ session: mockSession });
        anonymous.getCurrentUserRoles = () => makeRoles([WellKnownRoles.Anonymous]);
        const operator = new SessionContext({ session: mockSession });
        operator.getCurrentUserRoles = () => makeRoles([WellKnownRoles.AuthenticatedUser, WellKnownRoles.Operator]);

        should(anonymous.checkPermission(instance, PermissionType.Read)).eql(false);
        should(operator.checkPermission(instance, PermissionType.Read)).eql(true);
    });
});

// the mini nodeset has no BaseInterfaceType: the interface case loads the standard nodeset
describe("instantiate copies the RolePermissions of the members of an interface", function (this: Mocha.Suite) {
    this.timeout(60000);
    let space: AddressSpace;
    let ns: Namespace;
    const operatorOnly = [{ roleId: WellKnownRoles.Operator, permissions: makePermissionFlag("Browse | Read") }];
    before(async () => {
        space = AddressSpace.create();
        space.registerNamespace("urn:test:interface");
        await generateAddressSpace(space, [nodesets.standard]);
        ns = space.getOwnNamespace();
    });
    after(() => {
        space.dispose();
    });
    it("copies the table of a member of an interface", () => {
        const iface = ns.addObjectType({ browseName: "IGuardedType", subtypeOf: "BaseInterfaceType" });
        const declaredKnob = ns.addVariable({
            componentOf: iface,
            browseName: "Knob",
            dataType: "Double",
            modellingRule: "Mandatory"
        });
        declaredKnob.setRolePermissions(operatorOnly);
        const withInterface = ns.addObjectType({ browseName: "GuardedWithInterfaceType" });
        withInterface.addReference({ referenceType: "HasInterface", nodeId: iface.nodeId });
        const instance = withInterface.instantiate({ browseName: "GuardedWithInterface1", organizedBy: space.rootFolder.objects });
        const knob = instance.getChildByName("Knob") as UAVariable;
        should(knob.rolePermissions).eql(declaredKnob.rolePermissions);
    });
});

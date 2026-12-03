import { AddressSpace, makeRoles, PseudoSession, SessionContext, WellKnownRoles } from "node-opcua-address-space";
import { generateAddressSpace } from "node-opcua-address-space/nodeJS.js";
import type { ISessionBase } from "node-opcua-address-space-base";
import { MethodIds, ObjectIds } from "node-opcua-constants";
import { AttributeIds } from "node-opcua-data-model";
import { describeWithLeakDetector as describe } from "node-opcua-leak-detector";
import { resolveNodeId } from "node-opcua-nodeid";
import { nodesets } from "node-opcua-nodesets";
import { StatusCodes } from "node-opcua-status-code";
import { AnonymousIdentityToken, MessageSecurityMode, PermissionType, UserNameIdentityToken } from "node-opcua-types";
import { DataType, Variant, VariantArrayType } from "node-opcua-variant";
import should from "should";

import { installPubSubKeyService } from "../source/index.js";

// OPC 10000-14 v1.05 §8.3.2 (GetSecurityKeys), §8.4.1 (SecurityGroupType)
const policy = "http://opcfoundation.org/UA/SecurityPolicy#PubSub-Aes256-CTR";
const L = 10000;

describe("installPubSubKeyService and the Method GetSecurityKeys", () => {
    let addressSpace: AddressSpace;
    let now = 1000000;
    let counter = 0;
    const makeKey = () => {
        counter++;
        return Buffer.alloc(32, counter & 0xff);
    };

    function makeSession(userName: string | null, securityMode: MessageSecurityMode = MessageSecurityMode.SignAndEncrypt) {
        const session = {
            userIdentityToken:
                userName === null
                    ? new AnonymousIdentityToken({ policyId: "anonymous" })
                    : new UserNameIdentityToken({ policyId: "username", userName }),
            channel: {
                securityMode,
                securityPolicy: "http://opcfoundation.org/UA/SecurityPolicy#Basic256Sha256",
                clientCertificate: null,
                getTransportSettings: () => ({ maxMessageSize: 0 })
            },
            getSessionId: () => resolveNodeId("ns=1;i=1")
        } as unknown as ISessionBase;
        const context = new SessionContext({
            session,
            server: {
                userManager: {
                    getUserRoles: (user: string) =>
                        user === "member"
                            ? makeRoles(WellKnownRoles.Operator)
                            : user === "observer"
                              ? makeRoles(WellKnownRoles.Observer)
                              : []
                }
            }
        });
        return new PseudoSession(addressSpace, context);
    }

    function call(session: PseudoSession, inputArguments: Variant[]) {
        return session.call({
            objectId: ObjectIds.PublishSubscribe,
            methodId: MethodIds.PublishSubscribe_GetSecurityKeys,
            inputArguments
        });
    }
    const args = (groupId: string, startingTokenId: number, requestedKeyCount: number) => [
        new Variant({ dataType: DataType.String, value: groupId }),
        new Variant({ dataType: DataType.UInt32, value: startingTokenId }),
        new Variant({ dataType: DataType.UInt32, value: requestedKeyCount })
    ];

    before(async () => {
        addressSpace = AddressSpace.create();
        addressSpace.registerNamespace("urn:test:pubsub-key-service");
        await generateAddressSpace(addressSpace, nodesets.standard);
        // before the installation: the Method has no body
        const session = makeSession("member");
        const before = await call(session, args("g1", 0, 0));
        should(before.statusCode.isGood()).eql(false);
        installPubSubKeyService(addressSpace, {
            clock: () => now,
            makeKey,
            securityGroups: [
                {
                    securityGroupId: "g1",
                    securityPolicyUri: policy,
                    keyLifetime: L,
                    maxFutureKeyCount: 3,
                    maxPastKeyCount: 2,
                    rolePermissions: [{ roleId: WellKnownRoles.Operator, permissions: PermissionType.Call | PermissionType.Browse }]
                },
                { securityGroupId: "closed", securityPolicyUri: policy, keyLifetime: L, maxFutureKeyCount: 1, maxPastKeyCount: 1 }
            ]
        });
    });
    after(() => {
        addressSpace.dispose();
    });

    it("gives keys to a user whose Role has Call", async () => {
        const r = await call(makeSession("member"), args("g1", 1, 2));
        should(r.statusCode).eql(StatusCodes.Good);
        const out = r.outputArguments ?? [];
        should(out[0].value).eql(policy);
        should(out[1].value).eql(1);
        should(out[2].arrayType).eql(VariantArrayType.Array);
        should((out[2].value as Buffer[]).length).eql(3);
        should(out[3].value).eql(L);
        should(out[4].value).eql(L);
    });

    it("StartingTokenId 0 starts at the current key", async () => {
        const member = makeSession("member");
        const first = await call(member, args("g1", 0, 0));
        should(first.outputArguments?.[1].value).eql(1);
        now += 2 * L;
        const later = await call(member, args("g1", 0, 0));
        should(later.outputArguments?.[1].value).eql(3);
        now -= 2 * L; // the ring never goes back
        const again = await call(member, args("g1", 0, 0));
        should(again.outputArguments?.[1].value).eql(3);
    });

    it("caps the future keys at MaxFutureKeyCount", async () => {
        const r = await call(makeSession("member"), args("g1", 0, 1000));
        should(((r.outputArguments ?? [])[2].value as Buffer[]).length).eql(4);
    });

    it("answers BadNotFound for an unknown group", async () => {
        const r = await call(makeSession("member"), args("nope", 0, 0));
        should(r.statusCode).eql(StatusCodes.BadNotFound);
    });

    it("the Method call path refuses a missing or a wrong argument", async () => {
        const member = makeSession("member");
        const wrong = await call(member, [
            new Variant({ dataType: DataType.UInt32, value: 1 }),
            new Variant({ dataType: DataType.UInt32, value: 0 }),
            new Variant({ dataType: DataType.UInt32, value: 0 })
        ]);
        should(wrong.statusCode.isGood()).eql(false);
        const missing = await call(member, []);
        should(missing.statusCode).eql(StatusCodes.BadArgumentsMissing);
    });

    it("answers BadUserAccessDenied to a Role without Call, and to an anonymous user", async () => {
        const observer = await call(makeSession("observer"), args("g1", 0, 0));
        should(observer.statusCode).eql(StatusCodes.BadUserAccessDenied);
        const anonymous = await call(makeSession(null), args("g1", 0, 0));
        should(anonymous.statusCode).eql(StatusCodes.BadUserAccessDenied);
        const unknownUser = await call(makeSession("stranger"), args("g1", 0, 0));
        should(unknownUser.statusCode).eql(StatusCodes.BadUserAccessDenied);
    });

    it("a group with the default rolePermissions denies everyone", async () => {
        for (const user of ["member", "observer", null]) {
            const r = await call(makeSession(user), args("closed", 0, 0));
            should(r.statusCode).eql(StatusCodes.BadUserAccessDenied);
        }
    });

    it("answers BadSecurityModeInsufficient without encryption", async () => {
        for (const mode of [MessageSecurityMode.Sign, MessageSecurityMode.None]) {
            const r = await call(makeSession("member", mode), args("g1", 0, 0));
            should(r.statusCode).eql(StatusCodes.BadSecurityModeInsufficient);
        }
        const inProcess = await call(new PseudoSession(addressSpace), args("g1", 0, 0));
        should(inProcess.statusCode).eql(StatusCodes.BadSecurityModeInsufficient);
    });

    it("sets the Properties of the SecurityGroup", () => {
        const folder = addressSpace.findNode(resolveNodeId(ObjectIds.PublishSubscribe_SecurityGroups));
        const node = folder?.getChildByName("g1", addressSpace.getOwnNamespace().index);
        should(node?.browseName.name).eql("g1");
        const read = (name: string) => node?.getChildByName(name)?.readAttribute(null, AttributeIds.Value).value.value;
        should(read("SecurityGroupId")).eql("g1");
        should(read("KeyLifetime")).eql(L);
        should(read("SecurityPolicyUri")).eql(policy);
        should(read("MaxFutureKeyCount")).eql(3);
        should(read("MaxPastKeyCount")).eql(2);
        should(node?.rolePermissions?.length).eql(1);
        const closed = folder?.getChildByName("closed", addressSpace.getOwnNamespace().index);
        should(closed?.rolePermissions?.length).eql(0);
    });

    it("returns the same service, and refuses other values for a group", () => {
        const service = installPubSubKeyService(addressSpace);
        const same = service.addSecurityGroup({
            securityGroupId: "g1",
            securityPolicyUri: policy,
            keyLifetime: L,
            maxFutureKeyCount: 3,
            maxPastKeyCount: 2,
            rolePermissions: [{ roleId: WellKnownRoles.Operator, permissions: PermissionType.Call | PermissionType.Browse }]
        });
        should(same.browseName.name).eql("g1");
        should(installPubSubKeyService(addressSpace)).equal(service);
        should(() =>
            service.addSecurityGroup({
                securityGroupId: "g1",
                securityPolicyUri: policy,
                keyLifetime: 2 * L,
                maxFutureKeyCount: 3,
                maxPastKeyCount: 2
            })
        ).throw(/other values/);
    });

    it("refuses other rolePermissions for an existing group, and keeps the ones on the node", () => {
        const service = installPubSubKeyService(addressSpace);
        const g1 = { securityGroupId: "g1", securityPolicyUri: policy, keyLifetime: L, maxFutureKeyCount: 3, maxPastKeyCount: 2 };
        const node = service.addSecurityGroup({
            ...g1,
            rolePermissions: [{ roleId: WellKnownRoles.Operator, permissions: PermissionType.Browse | PermissionType.Call }]
        });
        should(node.browseName.name).eql("g1");
        should(() => service.addSecurityGroup({ ...g1, rolePermissions: [] })).throw(/other values/);
        should(() => service.addSecurityGroup(g1)).throw(/other values/);
        should(() =>
            service.addSecurityGroup({
                ...g1,
                rolePermissions: [
                    { roleId: WellKnownRoles.Operator, permissions: PermissionType.Browse | PermissionType.Call },
                    { roleId: WellKnownRoles.Observer, permissions: PermissionType.Call }
                ]
            })
        ).throw(/other values/);
        should(node.rolePermissions?.length).eql(1);
        should(node.rolePermissions?.[0].permissions).eql(PermissionType.Browse | PermissionType.Call);
    });

    it("takes an absent rolePermissions as the empty list of an existing group", () => {
        const service = installPubSubKeyService(addressSpace);
        const closed = {
            securityGroupId: "closed",
            securityPolicyUri: policy,
            keyLifetime: L,
            maxFutureKeyCount: 1,
            maxPastKeyCount: 1
        };
        const node = service.addSecurityGroup(closed);
        should(service.addSecurityGroup({ ...closed, rolePermissions: [] })).equal(node);
        should(node.rolePermissions?.length).eql(0);
    });

    it("does not make keys again for a repeated call", () => {
        const service = installPubSubKeyService(addressSpace);
        const before = counter;
        service.addSecurityGroup({
            securityGroupId: "closed",
            securityPolicyUri: policy,
            keyLifetime: L,
            maxFutureKeyCount: 1,
            maxPastKeyCount: 1
        });
        should(counter).eql(before);
    });

    describe("firstTokenId", () => {
        const wrap = {
            securityGroupId: "wrap",
            securityPolicyUri: policy,
            keyLifetime: L,
            maxFutureKeyCount: 3,
            maxPastKeyCount: 2,
            rolePermissions: [{ roleId: WellKnownRoles.Operator, permissions: PermissionType.Call }],
            firstTokenId: 0xfffffffe
        };
        const outOf = (result: { outputArguments?: Variant[] | null }): Variant[] => result.outputArguments ?? [];
        before(() => {
            installPubSubKeyService(addressSpace).addSecurityGroup(wrap);
        });

        it("restarts the SecurityTokenId at 1 after 0xFFFFFFFF, through GetSecurityKeys", async () => {
            const session = makeSession("member");
            const first = await call(session, args("wrap", 0, 3));
            should(first.statusCode).eql(StatusCodes.Good);
            should(outOf(first)[1].value).eql(0xfffffffe);
            should((outOf(first)[2].value as Buffer[]).length).eql(4);

            // StartingTokenId 1 before the wrap is a future key, after the wrap
            const future = await call(session, args("wrap", 1, 0));
            should(future.statusCode).eql(StatusCodes.Good);
            should(outOf(future)[1].value).eql(1);
            should((outOf(future)[2].value as Buffer[])[0]).eql((outOf(first)[2].value as Buffer[])[2]);

            now += 2 * L;
            const after = await call(session, args("wrap", 0, 0));
            should(after.statusCode).eql(StatusCodes.Good);
            should(outOf(after)[1].value).eql(1);
            should((outOf(after)[2].value as Buffer[]).length).eql(1);
            should((outOf(after)[2].value as Buffer[])[0]).eql((outOf(first)[2].value as Buffer[])[2]);
        });

        it("is one of the values that a second call compares", () => {
            const service = installPubSubKeyService(addressSpace);
            const node = service.addSecurityGroup(wrap);
            should(() => service.addSecurityGroup({ ...wrap, firstTokenId: 5 })).throw(/other values/);
            should(() => service.addSecurityGroup({ ...wrap, firstTokenId: undefined })).throw(/other values/);
            const closed = {
                securityGroupId: "closed",
                securityPolicyUri: policy,
                keyLifetime: L,
                maxFutureKeyCount: 1,
                maxPastKeyCount: 1
            };
            const closedNode = service.addSecurityGroup(closed);
            should(service.addSecurityGroup({ ...closed, firstTokenId: 1 })).equal(closedNode);
            should(() => service.addSecurityGroup({ ...closed, firstTokenId: 2 })).throw(/other values/);
            should(node.browseName.name).eql("wrap");
        });

        it("refuses firstTokenId 0 and makes no node", () => {
            const service = installPubSubKeyService(addressSpace);
            should(() => service.addSecurityGroup({ ...wrap, securityGroupId: "zero", firstTokenId: 0 })).throw(RangeError);
            const folder = addressSpace.findNode(resolveNodeId(ObjectIds.PublishSubscribe_SecurityGroups));
            should(folder?.getChildByName("zero", addressSpace.getOwnNamespace().index)).eql(null);
        });
    });

    it("a bad policy throws and makes no node", () => {
        const service = installPubSubKeyService(addressSpace);
        should(() =>
            service.addSecurityGroup({
                securityGroupId: "bad",
                securityPolicyUri: "http://opcfoundation.org/UA/SecurityPolicy#Basic256Sha256",
                keyLifetime: L,
                maxFutureKeyCount: 1,
                maxPastKeyCount: 1
            })
        ).throw();
        const folder = addressSpace.findNode(resolveNodeId(ObjectIds.PublishSubscribe_SecurityGroups));
        should(folder?.getChildByName("bad", addressSpace.getOwnNamespace().index)).eql(null);
    });

    it("a server that never installs the service does not give keys", async () => {
        const other = AddressSpace.create();
        other.registerNamespace("urn:test:other");
        await generateAddressSpace(other, nodesets.standard);
        const context = new SessionContext({
            session: {
                userIdentityToken: new UserNameIdentityToken({ policyId: "username", userName: "member" }),
                channel: {
                    securityMode: MessageSecurityMode.SignAndEncrypt,
                    securityPolicy: "x",
                    clientCertificate: null,
                    getTransportSettings: () => ({ maxMessageSize: 0 })
                },
                getSessionId: () => resolveNodeId("ns=1;i=1")
            } as unknown as ISessionBase
        });
        const r = await call(new PseudoSession(other, context), args("g1", 0, 0));
        should(r.statusCode.isGood()).eql(false);
        other.dispose();
    });
});

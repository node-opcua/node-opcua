import { AddressSpace, makeRoles, PseudoSession, SessionContext, WellKnownRoles } from "node-opcua-address-space";
import { generateAddressSpace } from "node-opcua-address-space/nodeJS.js";
import type { ISessionBase } from "node-opcua-address-space-base";
import type { KeyRingStateRejection, SecurityGroupKeyRingState } from "node-opcua-common";
import { MethodIds, ObjectIds } from "node-opcua-constants";
import { getPubSubSecurityPolicy } from "node-opcua-crypto";
import { AttributeIds } from "node-opcua-data-model";
import { describeWithLeakDetector as describe } from "node-opcua-leak-detector";
import { resolveNodeId } from "node-opcua-nodeid";
import { nodesets } from "node-opcua-nodesets";
import { StatusCodes } from "node-opcua-status-code";
import { AnonymousIdentityToken, MessageSecurityMode, PermissionType, UserNameIdentityToken } from "node-opcua-types";
import { DataType, Variant, VariantArrayType } from "node-opcua-variant";
import should from "should";
import { installPubSubKeyService, type SecurityGroupKeyStore } from "../source/index.js";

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

describe("installPubSubKeyService with a keyStore", () => {
    const policy128 = "http://opcfoundation.org/UA/SecurityPolicy#PubSub-Aes128-CTR";
    let now = 1000000;
    let counter = 0;
    const makeKey = (uri: string) => {
        counter++;
        return Buffer.alloc(getPubSubSecurityPolicy(uri).keyDataLength, counter & 0xff);
    };
    const rolePermissions = [{ roleId: WellKnownRoles.Operator, permissions: PermissionType.Call | PermissionType.Browse }];
    const group = (extra: Record<string, unknown> = {}) => ({
        securityGroupId: "g1",
        securityPolicyUri: policy,
        keyLifetime: L,
        maxFutureKeyCount: 3,
        maxPastKeyCount: 2,
        rolePermissions,
        ...extra
    });

    interface PendingSave {
        state: SecurityGroupKeyRingState;
        resolve: () => void;
        reject: (err: Error) => void;
    }
    /** A store in memory. With `hold`, each save waits until the test settles it. */
    class MemoryStore implements SecurityGroupKeyStore {
        public states = new Map<string, SecurityGroupKeyRingState>();
        public saves: SecurityGroupKeyRingState[] = [];
        public loads = 0;
        public hold = false;
        public throwOnSave: Error | undefined;
        public rejectOnSave: Error | undefined;
        public pending: PendingSave[] = [];
        load(securityGroupId: string) {
            this.loads++;
            return this.states.get(securityGroupId);
        }
        save(securityGroupId: string, state: SecurityGroupKeyRingState): Promise<void> | void {
            this.saves.push(state);
            if (this.throwOnSave) {
                throw this.throwOnSave;
            }
            if (this.rejectOnSave) {
                return Promise.reject(this.rejectOnSave);
            }
            if (this.hold) {
                return new Promise<void>((resolve, reject) => {
                    this.pending.push({
                        state,
                        resolve: () => {
                            this.states.set(securityGroupId, state);
                            resolve();
                        },
                        reject
                    });
                });
            }
            this.states.set(securityGroupId, state);
        }
    }

    const spaces: AddressSpace[] = [];
    async function newAddressSpace(): Promise<AddressSpace> {
        const space = AddressSpace.create();
        space.registerNamespace("urn:test:pubsub-key-store");
        await generateAddressSpace(space, nodesets.standard);
        spaces.push(space);
        return space;
    }
    function makeSession(space: AddressSpace, userName: string | null, securityMode = MessageSecurityMode.SignAndEncrypt) {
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
                    getUserRoles: (user: string) => (user === "member" ? makeRoles(WellKnownRoles.Operator) : [])
                }
            }
        });
        return new PseudoSession(space, context);
    }
    const args = (groupId: string, startingTokenId: number, requestedKeyCount: number) => [
        new Variant({ dataType: DataType.String, value: groupId }),
        new Variant({ dataType: DataType.UInt32, value: startingTokenId }),
        new Variant({ dataType: DataType.UInt32, value: requestedKeyCount })
    ];
    const getKeys = (session: PseudoSession, groupId = "g1", startingTokenId = 0, requestedKeyCount = 0) =>
        session.call({
            objectId: ObjectIds.PublishSubscribe,
            methodId: MethodIds.PublishSubscribe_GetSecurityKeys,
            inputArguments: args(groupId, startingTokenId, requestedKeyCount)
        });
    const keysOf = (r: { outputArguments?: Variant[] | null }) => (r.outputArguments?.[2].value ?? []) as Buffer[];
    const firstTokenOf = (r: { outputArguments?: Variant[] | null }) => r.outputArguments?.[1].value as number;
    const hex = (keys: Buffer[]) => keys.map((k) => k.toString("hex"));
    const tick = () => new Promise<void>((resolve) => setImmediate(resolve));
    async function until(condition: () => boolean) {
        for (let i = 0; i < 100 && !condition(); i++) {
            await tick();
        }
        should(condition()).eql(true);
    }
    /** Tells if a promise is settled, without waiting for it. */
    function watch<T>(promise: Promise<T>) {
        const watched = { settled: false };
        promise.then(
            () => {
                watched.settled = true;
            },
            () => {
                watched.settled = true;
            }
        );
        return watched;
    }

    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
        unhandled.push(reason);
    };
    before(() => {
        process.on("unhandledRejection", onUnhandled);
    });
    after(() => {
        process.off("unhandledRejection", onUnhandled);
    });
    beforeEach(() => {
        now = 1000000;
        counter = 0;
        unhandled.length = 0;
    });
    afterEach(() => {
        for (const space of spaces.splice(0)) {
            space.dispose();
        }
    });
    afterEach(async () => {
        await tick();
        should(unhandled.length).eql(0);
    });

    async function install(store: SecurityGroupKeyStore | undefined, groups = [group()], extra: Record<string, unknown> = {}) {
        const space = await newAddressSpace();
        const service = installPubSubKeyService(space, {
            clock: () => now,
            makeKey,
            keyStore: store,
            securityGroups: groups,
            ...extra
        });
        return { space, service, member: makeSession(space, "member") };
    }

    it("the answer waits for the save", async () => {
        const store = new MemoryStore();
        store.hold = true;
        const { member } = await install(store);
        const answer = getKeys(member, "g1", 0, 3);
        const watched = watch(answer);
        await until(() => store.pending.length === 1);
        await tick();
        await tick();
        should(watched.settled).eql(false);
        should(store.pending[0].state.keys.length).eql(4);
        store.pending[0].resolve();
        const r = await answer;
        should(r.statusCode).eql(StatusCodes.Good);
        should(hex(keysOf(r))).eql(hex(store.pending[0].state.keys.slice(0, 4)));
        should(store.saves.length).eql(1);
    });

    it("a repeated call with no new key does not save", async () => {
        const store = new MemoryStore();
        const { member } = await install(store);
        await getKeys(member);
        should(store.saves.length).eql(1);
        await getKeys(member, "g1", 0, 3);
        now += L / 2;
        await getKeys(member);
        should(store.saves.length).eql(1);
        now += L;
        await getKeys(member);
        should(store.saves.length).eql(2);
    });

    it("a denied caller, an unknown group and a channel without encryption do not save", async () => {
        const store = new MemoryStore();
        const { space, member } = await install(store);
        const observer = await getKeys(makeSession(space, "stranger"));
        should(observer.statusCode).eql(StatusCodes.BadUserAccessDenied);
        const anonymous = await getKeys(makeSession(space, null));
        should(anonymous.statusCode).eql(StatusCodes.BadUserAccessDenied);
        const unknown = await getKeys(member, "nope");
        should(unknown.statusCode).eql(StatusCodes.BadNotFound);
        const sign = await getKeys(makeSession(space, "member", MessageSecurityMode.Sign));
        should(sign.statusCode).eql(StatusCodes.BadSecurityModeInsufficient);
        should(store.saves.length).eql(0);
        const good = await getKeys(member);
        should(good.statusCode).eql(StatusCodes.Good);
        should(store.saves.length).eql(1);
    });

    it("two concurrent calls cause one save", async () => {
        const store = new MemoryStore();
        store.hold = true;
        const { member } = await install(store);
        const first = getKeys(member, "g1", 0, 2);
        const second = getKeys(member, "g1", 0, 2);
        await until(() => store.pending.length === 1);
        await tick();
        should(store.pending.length).eql(1);
        store.pending[0].resolve();
        const [a, b] = await Promise.all([first, second]);
        should(a.statusCode).eql(StatusCodes.Good);
        should(b.statusCode).eql(StatusCodes.Good);
        should(hex(keysOf(a))).eql(hex(keysOf(b)));
        should(store.saves.length).eql(1);
    });

    it("a call that needs a newer revision waits for a second save", async () => {
        const store = new MemoryStore();
        store.hold = true;
        const { member } = await install(store);
        const first = getKeys(member);
        await until(() => store.pending.length === 1);
        now += L;
        const second = getKeys(member);
        const watchedFirst = watch(first);
        const watchedSecond = watch(second);
        await tick();
        await tick();
        // one save at a time: the second save does not start while the first runs
        should(store.pending.length).eql(1);
        store.pending[0].resolve();
        const r1 = await first;
        should(r1.statusCode).eql(StatusCodes.Good);
        should(firstTokenOf(r1)).eql(1);
        await until(() => store.pending.length === 2);
        should(watchedSecond.settled).eql(false);
        should(watchedFirst.settled).eql(true);
        should(store.pending[1].state.currentTokenId).eql(2);
        store.pending[1].resolve();
        const r2 = await second;
        should(firstTokenOf(r2)).eql(2);
        should(store.saves.length).eql(2);
    });

    it("a save that rejects gives BadInternalError to every caller that waits, and the next call tries again", async () => {
        const store = new MemoryStore();
        store.hold = true;
        const { member } = await install(store);
        const first = getKeys(member);
        const second = getKeys(member);
        await until(() => store.pending.length === 1);
        store.pending[0].reject(new Error("disk full"));
        const [a, b] = await Promise.all([first, second]);
        for (const r of [a, b]) {
            should(r.statusCode).eql(StatusCodes.BadInternalError);
            should((r.outputArguments ?? []).length).eql(0);
        }
        store.hold = false;
        const again = await getKeys(member);
        should(again.statusCode).eql(StatusCodes.Good);
        should(keysOf(again).length).eql(1);
        should(store.saves.length).eql(2);
    });

    it("a save that throws gives BadInternalError, and the next call tries again", async () => {
        const store = new MemoryStore();
        store.throwOnSave = new Error("no access");
        const { member } = await install(store);
        const r = await getKeys(member);
        should(r.statusCode).eql(StatusCodes.BadInternalError);
        should((r.outputArguments ?? []).length).eql(0);
        store.throwOnSave = undefined;
        store.rejectOnSave = new Error("later");
        const r2 = await getKeys(member);
        should(r2.statusCode).eql(StatusCodes.BadInternalError);
        store.rejectOnSave = undefined;
        const r3 = await getKeys(member);
        should(r3.statusCode).eql(StatusCodes.Good);
        should(store.saves.length).eql(3);
    });

    it("a restart with the same store gives the same bytes for the same token", async () => {
        const store = new MemoryStore();
        const one = await install(store);
        const before = await getKeys(one.member, "g1", 0, 3); // tokens 1 to 4
        now += 2 * L + 10;
        const middle = await getKeys(one.member, "g1", 0, 3); // tokens 3 to 6
        const savesBefore = store.saves.length;
        should(savesBefore).eql(2);
        one.space.dispose();
        spaces.splice(spaces.indexOf(one.space), 1);

        now += L; // the server was stopped for a while
        const two = await install(store);
        should(store.loads).eql(2);
        const after = await getKeys(two.member, "g1", 3, 3); // current is token 4
        should(firstTokenOf(after)).eql(3);
        should(hex(keysOf(after).slice(0, 4))).eql(hex(keysOf(middle).slice(0, 4)));
        should(hex(keysOf(before)).slice(2, 4)).eql(hex(keysOf(middle)).slice(0, 2));
        // token 7 was made after the restart: it is saved before it leaves
        should(store.saves.length).eql(savesBefore + 1);
    });

    it("a restart that finds all keys of the window does not save", async () => {
        const store = new MemoryStore();
        const one = await install(store);
        const before = await getKeys(one.member, "g1", 0, 3);
        one.space.dispose();
        spaces.splice(spaces.indexOf(one.space), 1);
        const two = await install(store);
        const after = await getKeys(two.member, "g1", 0, 3);
        should(hex(keysOf(after))).eql(hex(keysOf(before)));
        should(store.saves.length).eql(1);
    });

    for (const [name, other, reason] of [
        ["a changed policy", { securityPolicyUri: policy128 }, "security-policy-changed"],
        ["a changed lifetime", { keyLifetime: 2 * L }, "key-lifetime-changed"]
    ] as [string, Record<string, unknown>, KeyRingStateRejection][]) {
        it(`${name} gives the callback and new keys above the old numbers`, async () => {
            const store = new MemoryStore();
            const one = await install(store);
            const old = await getKeys(one.member, "g1", 0, 3); // tokens 1 to 4
            should(store.saves.length).eql(1);
            const rejected: [string, string][] = [];
            const two = await install(store, [group(other)], {
                onKeyStateRejected: (id: string, why: string) => rejected.push([id, why])
            });
            should(rejected).eql([["g1", reason]]);
            const r = await getKeys(two.member, "g1", 0, 3);
            should(r.statusCode).eql(StatusCodes.Good);
            should(firstTokenOf(r)).eql(5);
            for (const key of keysOf(r)) {
                should(hex(keysOf(old)).includes(key.toString("hex"))).eql(false);
            }
            should(store.saves.length).eql(2);
        });
    }

    it("a malformed state gives new keys from firstTokenId", async () => {
        const store = new MemoryStore();
        store.states.set("g1", { junk: true } as unknown as SecurityGroupKeyRingState);
        const rejected: string[] = [];
        const { member } = await install(store, [group({ firstTokenId: 7 })], {
            onKeyStateRejected: (_id: string, why: string) => rejected.push(why)
        });
        should(rejected).eql(["invalid"]);
        should(firstTokenOf(await getKeys(member))).eql(7);
    });

    it("a state with a bad key but valid token numbers gives new keys above the last token", async () => {
        const store = new MemoryStore();
        const one = await install(store);
        await getKeys(one.member);
        const state = store.states.get("g1") as SecurityGroupKeyRingState;
        state.keys[0] = Buffer.alloc(3);
        const rejected: string[] = [];
        const two = await install(store, [group({ firstTokenId: 2 })], {
            onKeyStateRejected: (_id: string, why: string) => rejected.push(why)
        });
        should(rejected).eql(["invalid"]);
        should(firstTokenOf(await getKeys(two.member))).eql(5);
    });

    it("the token after 0xFFFFFFFF is 1", async () => {
        const store = new MemoryStore();
        const one = await install(store, [group({ firstTokenId: 0xfffffffe })]);
        await getKeys(one.member); // tokens 0xFFFFFFFE, 0xFFFFFFFF, 1, 2
        const two = await install(store, [group({ securityPolicyUri: policy128 })]);
        should(firstTokenOf(await getKeys(two.member))).eql(3);
    });

    it("with no state, firstTokenId gives the first token; with a usable state it is not used", async () => {
        const store = new MemoryStore();
        const one = await install(store, [group({ firstTokenId: 11 })]);
        should(firstTokenOf(await getKeys(one.member))).eql(11);
        const two = await install(store, [group({ firstTokenId: 500 })]);
        should(firstTokenOf(await getKeys(two.member))).eql(11);
    });

    it("an error of load stops the creation of the group, and no node is made", async () => {
        const store = new MemoryStore();
        store.load = () => {
            throw new Error("cannot read");
        };
        const space = await newAddressSpace();
        should(() => installPubSubKeyService(space, { keyStore: store, securityGroups: [group()] })).throw(/cannot read/);
        const folder = space.findNode(resolveNodeId(ObjectIds.PublishSubscribe_SecurityGroups));
        should(folder?.getChildByName("g1", space.getOwnNamespace().index)).eql(null);
    });

    it("load is called one time for a group, and not for a repeated call", async () => {
        const store = new MemoryStore();
        const { space, service } = await install(store);
        service.addSecurityGroup(group());
        installPubSubKeyService(space, { keyStore: store, securityGroups: [group()] });
        should(store.loads).eql(1);
    });

    it("a second install with another store throws, and the same store or none is accepted", async () => {
        const store = new MemoryStore();
        const { space, service } = await install(store);
        should(installPubSubKeyService(space, { keyStore: store })).equal(service);
        should(installPubSubKeyService(space)).equal(service);
        should(() => installPubSubKeyService(space, { keyStore: new MemoryStore() })).throw(/another keyStore/);
    });

    it("with no store, the answer does not wait", async () => {
        const { member } = await install(undefined);
        const r = await getKeys(member, "g1", 0, 3);
        should(r.statusCode).eql(StatusCodes.Good);
        should(keysOf(r).length).eql(4);
    });
});

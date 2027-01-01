/**
 * Tests for the Rust-backed address space adapter.
 *
 * Run from the node-opcua workspace root:
 *   cd packages/node-opcua-address-space-rust
 *   pnpm build && pnpm test
 *
 * Requires the NAPI addon to be built:
 *   cd /Users/etienne/sterfive/rust-opcua/address-space-napi
 *   npx napi build --platform
 */
import * as assert from "node:assert";
import { resolveNodeId } from "node-opcua-nodeid";
import { StatusCodes } from "node-opcua-status-code";
import {
    MessageSecurityMode,
    RustAddressSpace,
    SessionContext,
} from "../source/index.js";

// Well-known role NodeIds (OPC 10000-5)
const ANALYMOUS_ROLE = resolveNodeId("ns=0;i=15644");
const OPERATOR_ROLE = resolveNodeId("ns=0;i=15680");
const SECURITY_ADMIN_ROLE = resolveNodeId("ns=0;i=15704");

// PermissionType bits
const PERM_BROWSE = 1;
const PERM_READ = 32;
const PERM_WRITE = 64;

describe("RustAddressSpace", () => {
    let space: RustAddressSpace;
    let ns: number;

    beforeEach(() => {
        space = new RustAddressSpace();
        ns = space.registerNamespace("urn:test:adapter");
        space.setDefaultNamespace(ns);
    });

    // ─── Namespaces ───

    describe("namespaces", () => {
        it("registers a namespace and returns its index", () => {
            assert.strictEqual(typeof ns, "number");
            assert.strictEqual(space.getNamespaceUri(ns), "urn:test:adapter");
        });

        it("registers multiple namespaces", () => {
            const ns2 = space.registerNamespace("urn:test:second");
            assert.notStrictEqual(ns, ns2);
            assert.strictEqual(space.getNamespaceUri(ns2), "urn:test:second");
        });
    });

    // ─── Node creation ───

    describe("addVariable — NodeId patterns", () => {
        it("auto-generates a numeric NodeId when omitted", () => {
            const h = space.addVariable({ browseName: "Auto", value: 1.0 });
            assert.strictEqual(typeof h.index, "number");
            assert.strictEqual(typeof h.generation, "number");
            assert.strictEqual(space.readValue(h), 1.0);
        });

        it("accepts shorthand numeric NodeId (i=234)", () => {
            const h = space.addVariable({ nodeId: "i=234", browseName: "Short", value: 2.0 });
            assert.strictEqual(space.readValue(h), 2.0);
        });

        it("accepts shorthand string NodeId (s=MyVar)", () => {
            const h = space.addVariable({ nodeId: "s=MyVar", browseName: "ShortStr", value: 3.0 });
            assert.strictEqual(space.readValue(h), 3.0);
        });

        it("accepts full NodeId (ns=X;i=N)", () => {
            const h = space.addVariable({
                nodeId: `ns=${ns};i=1001`,
                browseName: "Full",
                value: 4.0,
            });
            assert.strictEqual(space.readValue(h), 4.0);
        });
    });

    describe("addVariable — access control columns", () => {
        it("accepts accessLevel and userAccessLevel", () => {
            const h = space.addVariable({
                browseName: "AC",
                value: 1.0,
                accessLevel: 0x03, // CurrentRead | CurrentWrite
                userAccessLevel: 0x01, // CurrentRead only
            });
            assert.strictEqual(space.readValue(h), 1.0);
        });

        it("accepts accessRestrictions", () => {
            const h = space.addVariable({
                browseName: "AR",
                value: 1.0,
                accessRestrictions: 0x01, // SigningRequired
            });
            assert.strictEqual(space.readValue(h), 1.0);
        });

        it("accepts rolePermissions", () => {
            const h = space.addVariable({
                browseName: "RP",
                value: 1.0,
                rolePermissions: [
                    { roleId: OPERATOR_ROLE, permissions: PERM_BROWSE | PERM_READ },
                ],
            });
            assert.strictEqual(space.readValue(h), 1.0);
        });
    });

    // ─── Reads ───

    describe("readValue", () => {
        it("reads back the written value", () => {
            const h = space.addVariable({ browseName: "Temp", value: 42.5 });
            assert.strictEqual(space.readValue(h), 42.5);
        });

        it("reads 100 nodes correctly", () => {
            const handles = [];
            for (let i = 0; i < 100; i++) {
                handles.push(space.addVariable({ browseName: `V${i}`, value: i * 1.5 }));
            }
            for (let i = 0; i < 100; i++) {
                assert.strictEqual(space.readValue(handles[i]), i * 1.5);
            }
        });
    });

    describe("readValuesBatch", () => {
        it("reads multiple values in one call", () => {
            const handles = [];
            for (let i = 0; i < 10; i++) {
                handles.push(space.addVariable({ browseName: `B${i}`, value: i * 2.0 }));
            }
            const values = space.readValuesBatch(handles);
            assert.strictEqual(values.length, 10);
            for (let i = 0; i < 10; i++) {
                assert.strictEqual(values[i], i * 2.0);
            }
        });
    });

    describe("readValuesEncodedBatch", () => {
        it("returns concatenated bytes with offsets", () => {
            const handles = [];
            for (let i = 0; i < 5; i++) {
                handles.push(space.addVariable({ browseName: `E${i}`, value: i * 3.0 }));
            }
            const result = space.readValuesEncodedBatch(handles);
            assert.ok(Buffer.isBuffer(result.data));
            assert.strictEqual(result.offsets.length, 6);
            assert.strictEqual(result.offsets[0], 0);
        });
    });

    // ─── Authorization: in-process caller ───

    describe("authorization — in-process caller (no session)", () => {
        const inProcess: SessionContext = {};

        it("grants read on a readable node", () => {
            const h = space.addVariable({ browseName: "R", value: 1.0 });
            assert.strictEqual(space.checkRead(inProcess, h).value, StatusCodes.Good.value);
        });

        it("grants write on a writable node", () => {
            const h = space.addVariable({
                browseName: "W",
                value: 1.0,
                accessLevel: 0x03,
                userAccessLevel: 0x03,
            });
            assert.strictEqual(space.checkWrite(inProcess, h).value, StatusCodes.Good.value);
        });

        it("denies write on a read-only node", () => {
            const h = space.addVariable({
                browseName: "RO",
                value: 1.0,
                accessLevel: 0x03,
                userAccessLevel: 0x01, // read-only
            });
            assert.strictEqual(
                space.checkWrite(inProcess, h).value,
                StatusCodes.BadNotWritable.value,
            );
        });

        it("allows browse", () => {
            const h = space.addVariable({ browseName: "B", value: 1.0 });
            assert.strictEqual(space.canBrowse(inProcess, h), true);
        });

        it("is never access-restricted", () => {
            const h = space.addVariable({
                browseName: "Restricted",
                value: 1.0,
                accessRestrictions: 0x03, // Signing|Encryption required
            });
            assert.strictEqual(space.isAccessRestricted(inProcess, h), false);
        });

        it("gets all permissions", () => {
            const h = space.addVariable({ browseName: "P", value: 1.0 });
            const perms = space.getPermissions(inProcess, h);
            assert.strictEqual(perms, 0x1ffff); // ALL_PERMISSIONS
        });
    });

    // ─── Authorization: session with roles ───

    describe("authorization — session with roles", () => {
        it("operator with Sign mode can read a signing-required node", () => {
            const h = space.addVariable({
                browseName: "SignReq",
                value: 1.0,
                accessRestrictions: 0x01, // SigningRequired
                rolePermissions: [
                    { roleId: OPERATOR_ROLE, permissions: PERM_BROWSE | PERM_READ },
                ],
            });
            const ctx: SessionContext = {
                session: {
                    roles: [OPERATOR_ROLE],
                    securityMode: MessageSecurityMode.Sign,
                },
            };
            assert.strictEqual(space.checkRead(ctx, h).value, StatusCodes.Good.value);
            assert.strictEqual(space.isAccessRestricted(ctx, h), false);
        });

        it("operator with None mode is denied on a signing-required node", () => {
            const h = space.addVariable({
                browseName: "SignReq2",
                value: 1.0,
                accessRestrictions: 0x01, // SigningRequired
            });
            const ctx: SessionContext = {
                session: {
                    roles: [OPERATOR_ROLE],
                    securityMode: MessageSecurityMode.None,
                },
            };
            assert.strictEqual(
                space.checkRead(ctx, h).value,
                StatusCodes.BadSecurityModeInsufficient.value,
            );
            assert.strictEqual(space.isAccessRestricted(ctx, h), true);
        });

        it("operator without Write permission is denied write", () => {
            const h = space.addVariable({
                browseName: "NoWrite",
                value: 1.0,
                accessLevel: 0x03,
                userAccessLevel: 0x03,
                rolePermissions: [
                    { roleId: OPERATOR_ROLE, permissions: PERM_BROWSE | PERM_READ }, // no WRITE
                ],
            });
            const ctx: SessionContext = {
                session: {
                    roles: [OPERATOR_ROLE],
                    securityMode: MessageSecurityMode.SignAndEncrypt,
                },
            };
            assert.strictEqual(
                space.checkWrite(ctx, h).value,
                StatusCodes.BadUserAccessDenied.value,
            );
        });

        it("getPermissions returns the role's permission bits", () => {
            const h = space.addVariable({
                browseName: "Perms",
                value: 1.0,
                rolePermissions: [
                    { roleId: OPERATOR_ROLE, permissions: PERM_BROWSE | PERM_READ },
                ],
            });
            const ctx: SessionContext = {
                session: {
                    roles: [OPERATOR_ROLE],
                    securityMode: MessageSecurityMode.Sign,
                },
            };
            const perms = space.getPermissions(ctx, h);
            assert.strictEqual(perms, PERM_BROWSE | PERM_READ); // 33
        });

        it("getUserAccessLevel derives from role permissions", () => {
            const h = space.addVariable({
                browseName: "UAL",
                value: 1.0,
                accessLevel: 0x03, // Read|Write
                userAccessLevel: 0x03,
                rolePermissions: [
                    { roleId: OPERATOR_ROLE, permissions: PERM_BROWSE | PERM_READ }, // no WRITE
                ],
            });
            const ctx: SessionContext = {
                session: {
                    roles: [OPERATOR_ROLE],
                    securityMode: MessageSecurityMode.Sign,
                },
            };
            const ual = space.getUserAccessLevel(ctx, h);
            // CurrentWrite bit should be masked (operator lacks Write permission)
            assert.strictEqual(ual & 0x02, 0); // CurrentWrite masked
            assert.strictEqual(ual & 0x01, 0x01); // CurrentRead kept
        });
    });

    // ─── Authorization: unresolved policy ───

    describe("authorization — unresolved permission policy", () => {
        it("Allow policy grants access when no roles and no policy", () => {
            space.setUnresolvedPermissionPolicy("allow");
            const h = space.addVariable({ browseName: "Allow", value: 1.0 });
            const ctx: SessionContext = {
                session: { roles: [], securityMode: MessageSecurityMode.SignAndEncrypt },
            };
            assert.strictEqual(space.checkRead(ctx, h).value, StatusCodes.Good.value);
        });

        it("Deny policy denies access when no roles and no policy", () => {
            space.setUnresolvedPermissionPolicy("deny");
            const h = space.addVariable({ browseName: "Deny", value: 1.0 });
            const ctx: SessionContext = {
                session: { roles: [], securityMode: MessageSecurityMode.SignAndEncrypt },
            };
            assert.strictEqual(
                space.checkRead(ctx, h).value,
                StatusCodes.BadUserAccessDenied.value,
            );
            assert.strictEqual(space.getPermissions(ctx, h), 0);
        });
    });

    // ─── Authorization: namespace defaults ───

    describe("authorization — namespace defaults", () => {
        it("applies namespace-level role permissions", () => {
            space.setNamespaceDefaults(ns, {
                accessRestrictions: 0,
                rolePermissions: [
                    { roleId: OPERATOR_ROLE, permissions: 0xffffffff }, // all
                ],
            });
            // Node with no node-level role permissions
            const h = space.addVariable({ browseName: "NSDefault", value: 1.0 });
            const ctx: SessionContext = {
                session: {
                    roles: [OPERATOR_ROLE],
                    securityMode: MessageSecurityMode.Sign,
                },
            };
            const perms = space.getPermissions(ctx, h);
            assert.strictEqual(perms, 0xffffffff);
        });
    });
});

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
import { RustAddressSpace } from "../source/index.js";

describe("RustAddressSpace", () => {
    let space: RustAddressSpace;
    let ns: number;

    beforeEach(() => {
        space = new RustAddressSpace();
        ns = space.registerNamespace("urn:test:adapter");
        space.setDefaultNamespace(ns);
    });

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
            const h = space.addVariable({ nodeId: `ns=${ns};i=1001`, browseName: "Full", value: 4.0 });
            assert.strictEqual(space.readValue(h), 4.0);
        });
    });

    describe("readValue", () => {
        it("reads back the written value", () => {
            const h = space.addVariable({ browseName: "Temp", value: 42.5 });
            assert.strictEqual(space.readValue(h), 42.5);
        });

        it("reads are consistent across calls", () => {
            const h = space.addVariable({ browseName: "Stable", value: 3.14 });
            assert.strictEqual(space.readValue(h), space.readValue(h));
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

    describe("readDataValue", () => {
        it("returns a node-opcua DataValue", () => {
            const h = space.addVariable({ browseName: "DV", value: 42.0 });
            const dv = space.readDataValue(h);
            assert.strictEqual(dv.statusCode.value, 0); // Good
            assert.strictEqual(dv.value.value, 42.0);
        });
    });

    describe("readValueEncoded", () => {
        it("returns a Buffer with encoded bytes", () => {
            const h = space.addVariable({ browseName: "Enc", value: 42.5 });
            const buf = space.readValueEncoded(h);
            assert.ok(Buffer.isBuffer(buf));
            assert.ok(buf.length > 0);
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
            assert.strictEqual(result.offsets.length, 6); // N+1 offsets
            assert.strictEqual(result.offsets[0], 0);
            // Each offset should be >= the previous
            for (let i = 1; i < result.offsets.length; i++) {
                assert.ok(result.offsets[i] >= result.offsets[i - 1]);
            }
        });
    });

    describe("checkRead — authorization", () => {
        it("returns Good (0) with no roles and Allow policy", () => {
            const h = space.addVariable({ browseName: "Auth", value: 1.0 });
            const status = space.checkRead(h, [], 1); // mode=None
            assert.strictEqual(status, 0);
        });

        it("returns Good with anonymous role", () => {
            const h = space.addVariable({ browseName: "AuthAnon", value: 1.0 });
            const status = space.checkRead(h, ["ns=0;i=15644"], 1);
            assert.strictEqual(status, 0);
        });

        it("returns Good with operator + SignAndEncrypt", () => {
            const h = space.addVariable({ browseName: "AuthOp", value: 1.0 });
            const status = space.checkRead(h, ["ns=0;i=15680"], 3);
            assert.strictEqual(status, 0);
        });
    });
});

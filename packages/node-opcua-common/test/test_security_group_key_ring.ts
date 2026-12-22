import { inspect } from "node:util";
import { getPubSubSecurityPolicy } from "node-opcua-crypto";
import should from "should";
import {
    checkKeyRingState,
    SecurityGroupKeyRing,
    type SecurityGroupKeyRingOptions,
    type SecurityGroupKeyRingState
} from "../source/index.js";

const policy = "http://opcfoundation.org/UA/SecurityPolicy#PubSub-Aes256-CTR";
const L = 1000;

describe("SecurityGroupKeyRing", () => {
    let now = 0;
    let counter = 0;
    const makeKey = () => {
        counter++;
        return Buffer.alloc(16, 0)
            .fill(counter & 0xff, 0, 8)
            .fill((counter >> 8) & 0xff, 8);
    };
    function makeRing(extra: Partial<SecurityGroupKeyRingOptions> = {}) {
        return new SecurityGroupKeyRing({
            securityPolicyUri: policy,
            keyLifetime: L,
            maxFutureKeyCount: 3,
            maxPastKeyCount: 2,
            clock: () => now,
            makeKey,
            ...extra
        });
    }
    beforeEach(() => {
        now = 100000;
        counter = 0;
    });

    it("starts at token 1 with a full lifetime to wait", () => {
        const ring = makeRing();
        const r = ring.getSecurityKeys(0, 0);
        should(r.firstTokenId).eql(1);
        should(r.timeToNextKey).eql(L);
        should(r.keyLifetime).eql(L);
        should(r.securityPolicyUri).eql(policy);
        should(ring.currentTokenId).eql(1);
    });

    it("advances without a timer", () => {
        const cases: [number, number, number][] = [
            [0.5, 1, 0.5 * L],
            [1, 2, L],
            [2.5, 3, 0.5 * L],
            [10, 11, L]
        ];
        for (const [lifetimes, tokenId, timeToNext] of cases) {
            now = 100000;
            const ring = makeRing();
            now = 100000 + lifetimes * L;
            should(ring.currentTokenId).eql(tokenId);
            should(ring.getSecurityKeys(0, 0).timeToNextKey).eql(timeToNext);
        }
    });

    it("gives the same bytes for the same token to callers at different times", () => {
        const ring = makeRing();
        const early = ring.getSecurityKeys(0, 2); // tokens 1, 2, 3
        now += L;
        const late = ring.getSecurityKeys(0, 0); // token 2
        should(late.firstTokenId).eql(2);
        should(late.keys[0].equals(early.keys[1])).eql(true);
    });

    it("caps the future keys", () => {
        const ring = makeRing();
        should(ring.getSecurityKeys(0, 1000).keys.length).eql(4);
        should(ring.getSecurityKeys(0, 0).keys.length).eql(1);
        should(ring.getSecurityKeys(0, 2).keys.length).eql(3);
    });

    it("keeps past keys, then forgets them", () => {
        const ring = makeRing({ maxPastKeyCount: 2 });
        const first = ring.getSecurityKeys(0, 0);
        should(first.firstTokenId).eql(1);
        now += 2 * L; // current 3
        const again = ring.getSecurityKeys(1, 0);
        should(again.firstTokenId).eql(1);
        should(again.keys[0].equals(first.keys[0])).eql(true);
        now += 3 * L; // current 6, oldest held is 4
        const gone = ring.getSecurityKeys(1, 0);
        should(gone.firstTokenId).eql(4);
        should(gone.keys.length).eql(3); // tokens 4, 5, 6
    });

    it("returns the oldest key for an unknown token", () => {
        const ring = makeRing();
        now += 5 * L; // current 6, window 4..9
        const r = ring.getSecurityKeys(1000, 0);
        should(r.firstTokenId).eql(4);
        should(ring.getSecurityKeys(10, 0).firstTokenId).eql(4);
    });

    it("does not go back when the clock goes back", () => {
        const ring = makeRing();
        now += 3 * L;
        should(ring.currentTokenId).eql(4);
        now -= 2 * L;
        should(ring.currentTokenId).eql(4);
    });

    it("survives a huge clock jump", () => {
        const ring = makeRing();
        now += 1e12 * L;
        should(ring.getSecurityKeys(0, 1000).keys.length).eql(4);
    });

    it("restarts the SecurityTokenId at 1 after 0xFFFFFFFF", () => {
        const ring = makeRing({ firstTokenId: 0xfffffffe });
        const ids: number[] = [];
        for (let i = 0; i < 4; i++) {
            ids.push(ring.currentTokenId);
            now += L;
        }
        should(ids).eql([0xfffffffe, 0xffffffff, 1, 2]);
        now = 100000;
        const r = makeRing({ firstTokenId: 0xfffffffe }).getSecurityKeys(0, 3);
        should(r.firstTokenId).eql(0xfffffffe);
        should(r.keys.length).eql(4);
        const wrapped = makeRing({ firstTokenId: 0xfffffffe }).getSecurityKeys(1, 0);
        should(wrapped.firstTokenId).eql(1);
        should(wrapped.keys.length).eql(1);
    });

    it("returns copies", () => {
        const ring = makeRing();
        const r = ring.getSecurityKeys(0, 0);
        r.keys[0].fill(0xaa);
        should(ring.getSecurityKeys(0, 0).keys[0].equals(r.keys[0])).eql(false);
    });

    it("refuses a policy that is not a PubSub one, and bad numbers", () => {
        should(() => makeRing({ securityPolicyUri: "http://opcfoundation.org/UA/SecurityPolicy#Basic256Sha256" })).throw(Error);
        should(() => makeRing({ keyLifetime: 0 })).throw(RangeError);
        should(() => makeRing({ keyLifetime: -1 })).throw(RangeError);
        should(() => makeRing({ keyLifetime: Number.POSITIVE_INFINITY })).throw(RangeError);
        should(() => makeRing({ keyLifetime: Number.NaN })).throw(RangeError);
        should(() => makeRing({ maxFutureKeyCount: -1 })).throw(RangeError);
        should(() => makeRing({ maxFutureKeyCount: 1.5 })).throw(RangeError);
        should(() => makeRing({ maxPastKeyCount: 0x100000000 })).throw(RangeError);
        should(() => makeRing({ firstTokenId: 0 })).throw(RangeError);
        const ring = makeRing();
        should(() => ring.getSecurityKeys(-1, 0)).throw(RangeError);
        should(() => ring.getSecurityKeys(0, 1.5)).throw(RangeError);
        should(() => ring.getSecurityKeys(0x100000000, 0)).throw(RangeError);
    });

    it("never shows a key", () => {
        const ring = makeRing();
        const r = ring.getSecurityKeys(0, 3);
        const texts = [inspect(ring), String(ring), JSON.stringify(ring)];
        try {
            ring.getSecurityKeys(-1, 0);
        } catch (err) {
            texts.push((err as Error).message);
        }
        try {
            ring.getSecurityKeys(0, 1.5);
        } catch (err) {
            texts.push((err as Error).message);
        }
        for (const k of r.keys) {
            for (const text of texts) {
                should(text.includes(k.toString("hex"))).eql(false);
                should(text.includes(k.toString("base64"))).eql(false);
            }
        }
        should(texts[2]).match(/currentTokenId/);
    });
});

describe("SecurityGroupKeyRing: save and load of the keys", () => {
    const keyLength = getPubSubSecurityPolicy(policy).keyDataLength;
    const M = 0xffffffff;
    let now = 0;
    let counter = 0;
    // a fake key of the right length: each key has its own number
    const makeKey = () => {
        counter++;
        return Buffer.alloc(keyLength, counter & 0xff);
    };
    function make(extra: Partial<SecurityGroupKeyRingOptions> = {}) {
        return new SecurityGroupKeyRing({
            securityPolicyUri: policy,
            keyLifetime: L,
            maxFutureKeyCount: 3,
            maxPastKeyCount: 2,
            clock: () => now,
            makeKey,
            ...extra
        });
    }
    const check = (state: unknown, at = now) => checkKeyRingState(state, { securityPolicyUri: policy, keyLifetime: L, now: at });
    const goodState = (): SecurityGroupKeyRingState => {
        now = 50000;
        const ring = make();
        now += 2 * L;
        ring.getSecurityKeys(0, 0);
        return ring.getState();
    };
    beforeEach(() => {
        now = 100000;
        counter = 0;
    });

    it("a state makes the same bytes and token ids after a round trip", () => {
        const ring = make();
        const state = ring.getState();
        should(state.firstTokenId).eql(1);
        should(state.currentTokenId).eql(1);
        should(state.currentKeyStartTime).eql(100000);
        should(state.keys.length).eql(4);
        const loaded = make({ state });
        should(loaded.revision).eql(0);
        const a = ring.getSecurityKeys(0, 3);
        const b = loaded.getSecurityKeys(0, 3);
        should(b.firstTokenId).eql(a.firstTokenId);
        should(b.keys.map((k) => k.toString("hex"))).eql(a.keys.map((k) => k.toString("hex")));
        should(counter).eql(4);
    });

    it("a stop of less than one lifetime changes nothing", () => {
        const state = make().getState();
        now += L - 1;
        const loaded = make({ state });
        should(loaded.currentTokenId).eql(1);
        should(loaded.revision).eql(0);
        should(loaded.getSecurityKeys(0, 0).timeToNextKey).eql(1);
    });

    it("a stop of some lifetimes moves the current token, and the old keys keep their bytes", () => {
        const ring = make();
        const before = ring.getSecurityKeys(0, 3); // tokens 1 to 4
        const state = ring.getState();
        now += 2 * L + 100;
        const loaded = make({ state });
        should(loaded.currentTokenId).eql(3);
        const r = loaded.getSecurityKeys(0, 3); // tokens 3 to 6
        should(r.firstTokenId).eql(3);
        should(r.keys[0].equals(before.keys[2])).eql(true);
        should(r.keys[1].equals(before.keys[3])).eql(true);
        should(r.keys.length).eql(4);
        should(loaded.revision).eql(1);
        const past = loaded.getSecurityKeys(1, 0);
        should(past.firstTokenId).eql(1);
        should(past.keys[0].equals(before.keys[0])).eql(true);
        should(r.timeToNextKey).eql(L - 100);
    });

    it("a stop of more than the whole window makes all keys again, above the old numbers", () => {
        const ring = make();
        const before = ring.getSecurityKeys(0, 3);
        const state = ring.getState();
        now += 100 * L;
        const loaded = make({ state });
        should(loaded.currentTokenId).eql(101);
        const r = loaded.getSecurityKeys(0, 3);
        should(r.firstTokenId).eql(101);
        for (const key of r.keys) {
            for (const old of before.keys) {
                should(key.equals(old)).eql(false);
            }
        }
        should(loaded.getSecurityKeys(1, 0).firstTokenId).eql(99);
    });

    it("the wrap at 0xFFFFFFFF inside the saved keys", () => {
        const ring = make({ firstTokenId: M - 1 });
        now += L;
        const before = ring.getSecurityKeys(0, 3); // current M, keys M-1 to 2
        const state = ring.getState();
        should(state.firstTokenId).eql(M - 1);
        should(state.currentTokenId).eql(M);
        should(check(state)).eql(undefined);
        now += L;
        const loaded = make({ state });
        should(loaded.currentTokenId).eql(1);
        const r = loaded.getSecurityKeys(0, 1);
        should(r.firstTokenId).eql(1);
        should(r.keys[0].equals(before.keys[1])).eql(true);
        should(r.keys[1].equals(before.keys[2])).eql(true);
    });

    it("a state loads with larger counts of future and past keys", () => {
        const ring = make();
        now += 3 * L;
        const before = ring.getSecurityKeys(0, 3);
        const state = ring.getState();
        const loaded = make({ state, maxFutureKeyCount: 5, maxPastKeyCount: 6 });
        should(loaded.revision).eql(1);
        const r = loaded.getSecurityKeys(0, 100);
        should(r.firstTokenId).eql(4);
        should(r.keys.length).eql(6);
        should(r.keys[0].equals(before.keys[0])).eql(true);
        // no key before the first key of the state
        const oldest = loaded.getSecurityKeys(1, 0);
        should(oldest.firstTokenId).eql(2);
    });

    it("a state loads with smaller counts of future and past keys, and keeps the bytes", () => {
        const ring = make({ maxFutureKeyCount: 5, maxPastKeyCount: 5 });
        now += 3 * L;
        const before = ring.getSecurityKeys(0, 5); // tokens 4 to 9
        const state = ring.getState();
        const loaded = make({ state, maxFutureKeyCount: 1, maxPastKeyCount: 1 });
        const r = loaded.getSecurityKeys(0, 100);
        should(r.firstTokenId).eql(4);
        should(r.keys.length).eql(2);
        should(r.keys[1].equals(before.keys[1])).eql(true);
        should(loaded.getSecurityKeys(1, 0).firstTokenId).eql(3);
        // the keys that are no more in the window come back with the same bytes
        now += L;
        const again = loaded.getSecurityKeys(0, 1);
        should(again.keys[1].equals(before.keys[2])).eql(true);
    });

    it("getState gives copies", () => {
        const ring = make();
        const state = ring.getState();
        state.keys[0].fill(0xee);
        state.keys.pop();
        const again = ring.getState();
        should(again.keys.length).eql(4);
        should(again.keys[0].equals(Buffer.alloc(keyLength, 0xee))).eql(false);
        const loaded = make({ state: again });
        again.keys[1].fill(0xdd);
        should(loaded.getSecurityKeys(0, 3).keys[1].equals(Buffer.alloc(keyLength, 0xdd))).eql(false);
    });

    it("getState does not read the clock and does not move the ring", () => {
        const ring = make();
        const revision = ring.revision;
        now += 5 * L;
        const state = ring.getState();
        should(state.currentTokenId).eql(1);
        should(ring.revision).eql(revision);
        should(ring.currentTokenId).eql(6);
    });

    it("revision goes up when keys are made, and only then", () => {
        const ring = make();
        should(ring.revision).eql(1);
        ring.getSecurityKeys(0, 3);
        should(ring.revision).eql(1);
        now += L / 2;
        ring.getSecurityKeys(0, 0);
        should(ring.revision).eql(1);
        now += L;
        ring.getSecurityKeys(0, 0);
        should(ring.revision).eql(2);
        ring.getState();
        should(ring.revision).eql(2);
        now += 10 * L;
        ring.getSecurityKeys(0, 0);
        should(ring.revision).eql(3);
    });

    it("a clock that goes back by less than one lifetime is accepted", () => {
        const state = make().getState();
        now -= L / 2;
        should(check(state)).eql(undefined);
        const loaded = make({ state });
        should(loaded.currentTokenId).eql(1);
        should(loaded.revision).eql(0);
        now -= L / 2; // exactly one lifetime before the start time
        should(check(state)).eql(undefined);
    });

    it("a clock that goes back by more than one lifetime is refused", () => {
        const state = make().getState();
        now -= L + 1;
        should(check(state)).eql("start-time-in-future");
        should(() => make({ state })).throw(/start-time-in-future/);
    });

    it("reports a changed policy and a changed lifetime", () => {
        const state = make().getState();
        const other = "http://opcfoundation.org/UA/SecurityPolicy#PubSub-Aes128-CTR";
        should(checkKeyRingState(state, { securityPolicyUri: other, keyLifetime: L, now })).eql("security-policy-changed");
        should(checkKeyRingState(state, { securityPolicyUri: policy, keyLifetime: 2 * L, now })).eql("key-lifetime-changed");
        // a changed policy is not reported as a wrong key length
        const wrongLength = { ...state, keys: state.keys.map((k) => k.subarray(0, 10)) };
        should(checkKeyRingState(wrongLength, { securityPolicyUri: other, keyLifetime: L, now })).eql("security-policy-changed");
        should(check(wrongLength)).eql("invalid");
    });

    describe("invalid states", () => {
        const cases: [string, (s: SecurityGroupKeyRingState) => unknown][] = [
            ["undefined", () => undefined],
            ["null", () => null],
            ["a number", () => 42],
            ["a string", () => "state"],
            ["an array", () => []],
            ["an empty object", () => ({})],
            ["policy is a number", (s) => ({ ...s, securityPolicyUri: 3 })],
            ["lifetime is a string", (s) => ({ ...s, keyLifetime: "1000" })],
            ["lifetime is NaN", (s) => ({ ...s, keyLifetime: Number.NaN })],
            ["lifetime is 0", (s) => ({ ...s, keyLifetime: 0 })],
            ["firstTokenId is 0", (s) => ({ ...s, firstTokenId: 0 })],
            ["firstTokenId is too large", (s) => ({ ...s, firstTokenId: M + 1 })],
            ["firstTokenId is not an integer", (s) => ({ ...s, firstTokenId: 1.5 })],
            ["firstTokenId is a string", (s) => ({ ...s, firstTokenId: "1" })],
            ["currentTokenId is 0", (s) => ({ ...s, currentTokenId: 0 })],
            ["currentTokenId is negative", (s) => ({ ...s, currentTokenId: -1 })],
            ["currentTokenId is below the keys", (s) => ({ ...s, firstTokenId: 10, currentTokenId: 5 })],
            ["currentTokenId is above the keys", (s) => ({ ...s, currentTokenId: s.firstTokenId + s.keys.length })],
            ["currentKeyStartTime is NaN", (s) => ({ ...s, currentKeyStartTime: Number.NaN })],
            ["currentKeyStartTime is Infinity", (s) => ({ ...s, currentKeyStartTime: Number.POSITIVE_INFINITY })],
            ["currentKeyStartTime is too far in the past to count", (s) => ({ ...s, currentKeyStartTime: -1e300 })],
            ["currentKeyStartTime is a string", (s) => ({ ...s, currentKeyStartTime: "1" })],
            ["keys is missing", (s) => ({ ...s, keys: undefined })],
            ["keys is not an array", (s) => ({ ...s, keys: "abc" })],
            ["keys is empty", (s) => ({ ...s, keys: [] })],
            ["a key is a string", (s) => ({ ...s, keys: [...s.keys.slice(1), "abc"] })],
            ["a key is a Uint8Array", (s) => ({ ...s, keys: [new Uint8Array(keyLength), ...s.keys.slice(1)] })],
            ["a key is null", (s) => ({ ...s, keys: [null, ...s.keys.slice(1)] })],
            ["a key is too short", (s) => ({ ...s, keys: [Buffer.alloc(keyLength - 1), ...s.keys.slice(1)] })],
            ["a key is too long", (s) => ({ ...s, keys: [...s.keys.slice(1), Buffer.alloc(keyLength + 1)] })]
        ];
        for (const [name, change] of cases) {
            it(`${name} is invalid and does not throw`, () => {
                const state = goodState();
                const bad = change(state);
                should(check(bad)).eql("invalid");
                if (bad !== undefined) {
                    should(() => make({ state: bad as SecurityGroupKeyRingState })).throw(/invalid/);
                }
            });
        }
        it("a good state is accepted", () => {
            should(check(goodState())).eql(undefined);
        });
        it("an object with a throwing getter is invalid", () => {
            const bad = {
                get securityPolicyUri(): string {
                    throw new Error("boom");
                }
            };
            should(check(bad)).eql("invalid");
        });
    });

    it("the constructor error has the reason and no key", () => {
        const state = make().getState();
        state.keys[1] = Buffer.alloc(keyLength - 1, 0xab);
        let message = "";
        try {
            make({ state });
        } catch (err) {
            message = (err as Error).message;
        }
        should(message).match(/invalid/);
        for (const k of state.keys) {
            should(message.includes(k.toString("hex"))).eql(false);
            should(message.includes(k.toString("base64"))).eql(false);
        }
    });

    it("toString, toJSON and inspect of a loaded ring show no key", () => {
        const ring = make({ state: make().getState() });
        const texts = [inspect(ring), String(ring), JSON.stringify(ring)];
        for (const k of ring.getState().keys) {
            for (const text of texts) {
                should(text.includes(k.toString("hex"))).eql(false);
                should(text.includes(k.toString("base64"))).eql(false);
            }
        }
        should(texts[2]).match(/currentTokenId/);
    });
});

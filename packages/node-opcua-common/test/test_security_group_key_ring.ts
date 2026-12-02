import { inspect } from "node:util";
import should from "should";
import { SecurityGroupKeyRing, type SecurityGroupKeyRingOptions } from "../source/index.js";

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

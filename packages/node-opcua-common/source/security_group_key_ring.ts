/*!
 * The MIT License (MIT)
 * Copyright (c) 2022-2025  Sterfive SAS - 833264583 RCS ORLEANS - France  (https://www.sterfive.com)
 * Copyright (c) 2014-2022 Etienne Rossignon
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy of
 * this software and associated documentation files (the "Software"), to deal in
 * the Software without restriction, including without limitation the rights to
 * use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of
 * the Software, and to permit persons to whom the Software is furnished to do so,
 * subject to the following conditions:
 *
 *   The above copyright notice and this permission notice shall be included in all
 *   copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS
 * FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR
 * COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER
 * IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN
 * CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
 */
/**
 * @module node-opcua-common
 */
import { inspect } from "node:util";
import { getPubSubSecurityPolicy, makePubSubKeyData } from "node-opcua-crypto";

/** The largest value of a UInt32, and the number of SecurityTokenId values (1 to 0xFFFFFFFF). */
const MAX_UINT32 = 0xffffffff;

/**
 * The options of a {@link SecurityGroupKeyRing}.
 *
 * @unstable The shape of this interface can change in any release. See `EXPERIMENTAL.md`.
 */
export interface SecurityGroupKeyRingOptions {
    /** The SecurityPolicy of the group. It must be a PubSub SecurityPolicy. */
    securityPolicyUri: string;
    /** The time, in milliseconds, for which one key is the current key. Finite and greater than 0. */
    keyLifetime: number;
    /** The number of keys after the current key that the ring makes ahead of time. An integer from 0 to 0xFFFFFFFF. */
    maxFutureKeyCount: number;
    /** The number of keys before the current key that the ring keeps. An integer from 0 to 0xFFFFFFFF. */
    maxPastKeyCount: number;
    /** The clock, in milliseconds. The default is `Date.now`. */
    clock?: () => number;
    /** The source of a new key. The default is `makePubSubKeyData` of `node-opcua-crypto`. */
    makeKey?: (securityPolicyUri: string) => Buffer;
    /**
     * The SecurityTokenId of the first key: 1 by default. An integer from 1 to 0xFFFFFFFF.
     * Use it to test the restart at 1 after 0xFFFFFFFF, or for a server that continues after a
     * SecurityTokenId that it kept.
     */
    firstTokenId?: number;
}

/**
 * The answer of {@link SecurityGroupKeyRing.getSecurityKeys}. It has the output arguments of the
 * Method `GetSecurityKeys` (OPC 10000-14 v1.05 §8.3.2).
 *
 * @unstable The shape of this interface can change in any release. See `EXPERIMENTAL.md`.
 */
export interface SecurityKeys {
    securityPolicyUri: string;
    /** The SecurityTokenId of `keys[0]`. */
    firstTokenId: number;
    /** The keys, in order of SecurityTokenId. These are copies: the caller owns them. */
    keys: Buffer[];
    /** The time, in milliseconds, until the current key stops to be the current key. */
    timeToNextKey: number;
    /** The lifetime of a key, in milliseconds. */
    keyLifetime: number;
}

function checkUInt32(name: string, value: number, min: number): void {
    if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > MAX_UINT32) {
        throw new RangeError(`${name} must be an integer from ${min} to ${MAX_UINT32}`);
    }
}

/**
 * The keys of one PubSub SecurityGroup, as a Security Key Service holds them.
 *
 * The ring has no timer. It reads the clock each time that a caller uses it, and it moves the
 * current key forward by the number of key lifetimes that went by. A key is made once, so two
 * callers that ask at different times get the same bytes for the same SecurityTokenId.
 *
 * The SecurityTokenId of the first key is 1. It goes up by 1 each time a key lifetime ends, also
 * when nobody asks for keys. After 0xFFFFFFFF it restarts at 1 (OPC 10000-14 v1.05 §8.3.2,
 * FirstTokenId).
 *
 * The ring never writes a key to a string, a log or a JSON text.
 *
 * @unstable The shape of this class can change in any release. See `EXPERIMENTAL.md`.
 */
export class SecurityGroupKeyRing {
    public readonly securityPolicyUri: string;
    public readonly keyLifetime: number;
    public readonly maxFutureKeyCount: number;
    public readonly maxPastKeyCount: number;

    readonly #clock: () => number;
    readonly #makeKey: (securityPolicyUri: string) => Buffer;
    readonly #firstTokenId: number;
    readonly #t0: number;
    /** The keys, by sequence number. A sequence number starts at 0 and has no wrap. */
    readonly #keys = new Map<number, Buffer>();
    #current = 0;

    constructor(options: SecurityGroupKeyRingOptions) {
        // throws for a SecurityPolicy that is not a PubSub one
        getPubSubSecurityPolicy(options.securityPolicyUri);
        if (typeof options.keyLifetime !== "number" || !Number.isFinite(options.keyLifetime) || options.keyLifetime <= 0) {
            throw new RangeError("keyLifetime must be a finite number greater than 0");
        }
        checkUInt32("maxFutureKeyCount", options.maxFutureKeyCount, 0);
        checkUInt32("maxPastKeyCount", options.maxPastKeyCount, 0);
        const firstTokenId = options.firstTokenId ?? 1;
        checkUInt32("firstTokenId", firstTokenId, 1);

        this.securityPolicyUri = options.securityPolicyUri;
        this.keyLifetime = options.keyLifetime;
        this.maxFutureKeyCount = options.maxFutureKeyCount;
        this.maxPastKeyCount = options.maxPastKeyCount;
        this.#clock = options.clock ?? Date.now;
        this.#makeKey = options.makeKey ?? makePubSubKeyData;
        this.#firstTokenId = firstTokenId;
        this.#t0 = this.#clock();
        this.#fill();
    }

    /** The SecurityTokenId of the current key. */
    get currentTokenId(): number {
        this.#advance();
        return this.#tokenIdOf(this.#current);
    }

    /**
     * The keys of the group, as the Method `GetSecurityKeys` returns them (OPC 10000-14 v1.05 §8.3.2).
     *
     * - `startingTokenId` 0 asks for the current key.
     * - A `startingTokenId` that the ring does not hold gives the oldest key that it holds.
     * - The count of future keys is at most `maxFutureKeyCount` (§8.4.1). A `requestedKeyCount` of 0
     *   gives no future key.
     *
     * @param startingTokenId an integer from 0 to 0xFFFFFFFF
     * @param requestedKeyCount an integer from 0 to 0xFFFFFFFF
     */
    getSecurityKeys(startingTokenId: number, requestedKeyCount: number): SecurityKeys {
        checkUInt32("startingTokenId", startingTokenId, 0);
        checkUInt32("requestedKeyCount", requestedKeyCount, 0);
        const now = this.#advance();
        const cur = this.#current;
        const lo = this.#low();
        const hi = cur + this.maxFutureKeyCount;

        let start: number;
        if (startingTokenId === 0) {
            start = cur;
        } else {
            const m = MAX_UINT32;
            const found = lo + ((((startingTokenId - this.#tokenIdOf(lo)) % m) + m) % m);
            start = found <= hi ? found : lo;
        }
        const last = Math.max(start, cur + Math.min(requestedKeyCount, this.maxFutureKeyCount));
        const keys: Buffer[] = [];
        for (let s = start; s <= last; s++) {
            keys.push(Buffer.from(this.#keys.get(s) as Buffer));
        }
        return {
            securityPolicyUri: this.securityPolicyUri,
            firstTokenId: this.#tokenIdOf(start),
            keys,
            timeToNextKey: this.#t0 + (cur + 1) * this.keyLifetime - now,
            keyLifetime: this.keyLifetime
        };
    }

    /** A summary of the ring. It has no key. */
    toString(): string {
        return `SecurityGroupKeyRing(${this.#summaryText()})`;
    }

    /** A summary of the ring. It has no key. */
    toJSON(): object {
        return {
            securityPolicyUri: this.securityPolicyUri,
            keyLifetime: this.keyLifetime,
            maxFutureKeyCount: this.maxFutureKeyCount,
            maxPastKeyCount: this.maxPastKeyCount,
            currentTokenId: this.currentTokenId
        };
    }

    [inspect.custom](): string {
        return this.toString();
    }

    #summaryText(): string {
        return (
            `${this.securityPolicyUri}, keyLifetime=${this.keyLifetime}, maxFutureKeyCount=${this.maxFutureKeyCount}, ` +
            `maxPastKeyCount=${this.maxPastKeyCount}, currentTokenId=${this.currentTokenId}`
        );
    }

    #tokenIdOf(s: number): number {
        return ((this.#firstTokenId - 1 + s) % MAX_UINT32) + 1;
    }

    #low(): number {
        return Math.max(0, this.#current - this.maxPastKeyCount);
    }

    /** Moves the current key forward. It never goes back. Returns the clock reading that it used. */
    #advance(): number {
        const now = this.#clock();
        const n = Math.floor((now - this.#t0) / this.keyLifetime);
        if (n > this.#current) {
            this.#current = n;
        }
        this.#fill();
        return now;
    }

    /** Forgets the keys before the window and makes the keys that the window lacks. */
    #fill(): void {
        const lo = this.#low();
        const hi = this.#current + this.maxFutureKeyCount;
        for (const s of [...this.#keys.keys()]) {
            if (s < lo) {
                this.#keys.delete(s);
            }
        }
        // Only the window is visited: a long gap of skipped lifetimes costs nothing.
        for (let s = lo; s <= hi; s++) {
            if (!this.#keys.has(s)) {
                this.#keys.set(s, this.#makeKey(this.securityPolicyUri));
            }
        }
    }
}

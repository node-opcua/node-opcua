/**
 * @module node-opcua-secure-channel
 */

/**
 * SequenceNumberGenerator manages a monotonically increasing sequence number.
 * @class SequenceNumberGenerator
 *
 * @see OPC Unified Architecture, Part 6 -  $6.4.2 page 36 -
 *
 * The SequenceNumber shall also monotonically increase for all messages and shall not wrap
 * around until it is greater than 4294966271 (UInt32.MaxValue – 1024).
 *
 * The first number after the wrap around shall be less than 1024.
 *
 * Note that this requirement means that SequenceNumbers do not reset when a new TokenId is issued.
 *
 * The SequenceNumber shall be incremented by exactly one for each MessageChunk sent unless
 * the communication channel was interrupted and re-established.
 *
 * Gaps are permitted between the SequenceNumber for the last MessageChunk received before the
 * interruption and the SequenceNumber for first MessageChunk received after communication
 * was re-established.
 */
export class SequenceNumberGenerator {
    /**
     * **spec Part 3 says**:
     *
     * The same sequence number shall not be reused on a Subscription until over
     * four billion NotificationMessages have been sent.
     * At a continuous rate of one thousand NotificationMessages per second on a given
     * Subscription, it would take roughly fifty days for the same sequence number to be reused.
     * This allows Clients to safely treat sequence numbers as unique.
     */
    public static MAXVALUE = 4294966271;

    #_counter: number;
    #legacy = true;
    #taken = false;

    constructor() {
        this.#_counter = 0;
        this._set(1);
    }

    /**
     * Chooses the rule of the SecurityPolicy (OPC 10000-6, 6.7.2.4).
     *
     * With the earlier rule, `legacy` true, the numbers start at 1 and go back to 1 after
     * UInt32.MaxValue - 1024. With `legacy` false they start at 0 and go back to 0 after
     * UInt32.MaxValue. Call it before the first number is taken: it starts the numbers again, and
     * it throws when a number was taken with the other rule.
     */
    public useLegacyRule(legacy: boolean): void {
        if (this.#legacy === legacy) {
            return;
        }
        if (this.#taken) {
            throw new Error("SequenceNumberGenerator: the rule cannot change after a sequence number was taken");
        }
        this.#legacy = legacy;
        this._set(legacy ? 1 : 0);
    }

    public next(): number {
        this.#taken = true;
        const current = this.#_counter;
        this.#_counter += 1;
        if (this.#_counter > (this.#legacy ? SequenceNumberGenerator.MAXVALUE : 0xffffffff)) {
            this._set(this.#legacy ? 1 : 0);
        }
        return current;
    }

    public future(): number {
        return this.#_counter;
    }

    /**
     *
     * @param value forced the sequence number to a new value
     * @private
     */
    public _set(value: number) {
        this.#_counter = value;
    }
}

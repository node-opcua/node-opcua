/**
 * @module node-opcua-address-space-store
 *
 * The second half of a read under a sequence word: load the word, read the fields, load the word again.
 *
 * Atomics.load keeps the reads after it behind it, but not the reads before it in front of it: on ARM64
 * a plain field read may complete after the second load, and see a write that this load did not see.
 * An Atomics.store waits for the reads before it, and an Atomics.load after it does not overtake it.
 */

// each thread that loads this module has its own word, so the threads do not compete for it. It is
// in the middle of 256 bytes, away from other data on a cache line of 128 bytes
// Without the global SharedArrayBuffer there is no shared store: the module loads, and the word is not used
const ownWord = new Int32Array(
    typeof SharedArrayBuffer === "undefined" ? new ArrayBuffer(256) : new SharedArrayBuffer(256),
    128,
    1
);

/** load the sequence word `i` again, after every plain read made before this call */
export function reloadSequence(words: Int32Array | Uint32Array, i: number): number {
    Atomics.store(ownWord, 0, 0);
    return Atomics.load(words, i);
}

/**
 * @module node-opcua-address-space-store
 *
 * The values a reader in another thread cannot find in the typed columns (strings, arrays, and
 * the other non-scalar values) as bytes in one shared buffer: each node has a slot of its own,
 * at an offset, of a capacity, holding a length of bytes (the value's binary encoding).
 *
 * A node's slot is written under the node's claim (see ValueStore), by the owner or by a thread
 * writing a value in place (see SharedStoreReader.writeBytes): a value that fits its slot is
 * written in place, a larger one takes a new slot at the top, taken by compare-exchange so that
 * writers in several threads never take the same bytes, the old one left as garbage. When the
 * buffer is full the owner copies the live slots into new buffers, the per-node columns too, and
 * the layout moves: a reader still holding the old buffers reads a consistent old state until it
 * takes the new ones, and a writer of another thread leaves the value to the owner.
 *
 * Each slot also has its own sequence word, odd while the slot is being written: a reader copies
 * the bytes only between two equal even values of it, so that a half-written slot is never read,
 * even by a reader for which the node's version word did not move (a writer whose claim was taken
 * over while it was descheduled). The length is the slot's commit point, moved by
 * compare-exchange, so a slot released meanwhile cannot be resurrected by that writer.
 *
 * The new buffer holds the live bytes and a quarter more, in steps of 64 KB: the room the next
 * moved slots and new values take before the next compaction, which copies the live bytes once
 * more. A larger reserve would compact less often, at the cost of memory that stays empty.
 */
import { bufferOf, type ColumnSpace } from "./columns.js";
import { reloadSequence } from "./sequence_word.js";

const MIN_HEAP = 4096;
const ALIGN = 8;
const STEP = 65536;
// the room a compaction leaves, as a fraction of the live bytes
const RESERVE = 0.25;
/** how many times a reader retries a slot whose sequence word is odd or moved before giving up */
const MAX_SLOT_READ_ATTEMPTS = 1024;

/** the heap's counters, shared: the first free byte, and the bytes of the slots left behind */
const TOP = 0;
const GARBAGE = 1;

/** the capacity of a new slot for `length` bytes */
export function slotFor(length: number): number {
    // some room to grow in place: a string that gets a little longer keeps its slot
    const wanted = Math.max(ALIGN, length + (length >> 3));
    return (wanted + ALIGN - 1) & ~(ALIGN - 1);
}

/** `capacity` bytes taken at the top of `bytes`, by compare-exchange: their offset, or -1 when they do not fit */
export function takeSlot(state: Int32Array, bytes: Uint8Array, capacity: number): number {
    for (;;) {
        const top = Atomics.load(state, TOP);
        if (top + capacity > bytes.length) return -1;
        if (Atomics.compareExchange(state, TOP, top, top + capacity) === top) return top;
    }
}

/** the slot of `capacity` bytes a node left for a new one is garbage, for the next compaction */
export function leaveSlot(state: Int32Array, capacity: number): void {
    if (capacity > 0) Atomics.add(state, GARBAGE, capacity);
}

/**
 * the length of a slot with no bytes because it was released: the next write, from any thread, may fill it.
 * A length of 0 says that the owner keeps the value itself: only the owner writes that one
 */
export const RELEASED = -1;

/**
 * the sequence word of slot `i` moves to the next odd value: the slot is being written. Returns that value,
 * for endSlotWrite. An odd value found here was left by a writer whose claim was taken over
 */
export function beginSlotWrite(seq: Int32Array, i: number): number {
    for (;;) {
        const s = Atomics.load(seq, i);
        const writing = (s & 1) === 0 ? s + 1 : s + 2;
        if (Atomics.compareExchange(seq, i, s, writing) === s) return writing;
    }
}

/**
 * the sequence word of slot `i` moves back to even: the slot is whole again. Only from the value that
 * beginSlotWrite returned: a writer whose claim was taken over meanwhile changes nothing
 */
export function endSlotWrite(seq: Int32Array, i: number, writing: number): void {
    Atomics.compareExchange(seq, i, writing, writing + 1);
}

export class SharedHeap {
    readonly #space: ColumnSpace;
    #bytes: Uint8Array;
    #offset: Int32Array;
    #length: Int32Array;
    #capacity: Int32Array;
    /** the sequence word of each slot, odd while it is written: the slot's own seqlock */
    #seq: Int32Array;
    /** the counters of the current #bytes: new ones with each new buffer, a late writer counts on its own */
    #state: Int32Array;
    /**
     * called before a compaction, with the node the owner is writing: the writers of other threads
     * are to be done with the current buffers (see ValueStore)
     */
    public beforeCompact: ((writing: number) => void) | null = null;

    constructor(space: ColumnSpace, nodes: number) {
        this.#space = space;
        this.#bytes = space.allocate(Uint8Array, MIN_HEAP);
        this.#offset = space.allocate(Int32Array, nodes);
        this.#length = space.allocate(Int32Array, nodes);
        this.#capacity = space.allocate(Int32Array, nodes);
        this.#seq = space.allocate(Int32Array, nodes);
        this.#state = space.allocate(Int32Array, 2);
    }

    /** the bytes of node `i`, written by the owner under the node's claim */
    public write(i: number, bytes: Uint8Array): void {
        const seq = this.#seq;
        const writing = beginSlotWrite(seq, i);
        const length = bytes.length;
        if (length > this.#capacity[i]) {
            const capacity = slotFor(length);
            leaveSlot(this.#state, this.#capacity[i]);
            this.#capacity[i] = 0; // check-proto-pollution: ok - typed array, node index
            let offset = takeSlot(this.#state, this.#bytes, capacity);
            if (offset < 0) {
                this.#compact(capacity, i);
                offset = takeSlot(this.#state, this.#bytes, capacity);
            }
            this.#offset[i] = offset; // check-proto-pollution: ok - typed array, node index
            this.#capacity[i] = capacity; // check-proto-pollution: ok - typed array, node index
        }
        this.#bytes.set(bytes, this.#offset[i]);
        this.#length[i] = length; // check-proto-pollution: ok - typed array, node index
        endSlotWrite(seq, i, writing);
    }

    /** node `i` has no bytes (its slot is kept, for the next value) */
    public clear(i: number): void {
        const writing = beginSlotWrite(this.#seq, i);
        this.#length[i] = 0; // check-proto-pollution: ok - typed array, node index
        endSlotWrite(this.#seq, i, writing);
    }

    /**
     * node `i` is gone, or its claim was taken over while its holder was descheduled mid-write: its
     * slot is garbage, never read again and never copied by a compaction. The length goes first, so
     * that a reader never sees no capacity with a live length, and a writer resuming
     * afterwards cannot resurrect the slot: its length is the commit point, moved by
     * compare-exchange (see writeBytes)
     */
    public release(i: number): void {
        leaveSlot(this.#state, this.#capacity[i]);
        this.#length[i] = RELEASED; // check-proto-pollution: ok - typed array, node index
        this.#capacity[i] = 0; // check-proto-pollution: ok - typed array, node index
        // leave the sequence word even: a holder resuming mid-write no longer moves it (see endSlotWrite)
        const s = Atomics.load(this.#seq, i);
        if ((s & 1) !== 0) Atomics.compareExchange(this.#seq, i, s, s + 1);
    }

    public length(i: number): number {
        return Math.max(0, this.#length[i]);
    }

    /** a copy of the bytes of node `i`, for the owner: what it decodes the value from */
    public copy(i: number): Uint8Array {
        const offset = this.#offset[i];
        return this.#bytes.slice(offset, offset + this.length(i));
    }

    /**
     * a copy of the bytes of node `i`, or null when the slot is not live (no value, or released).
     * The copy is taken between two equal even values of the slot's sequence word, so it is whole:
     * a slot being written is retried, never returned half written
     */
    public copyIfLive(i: number): Uint8Array | null {
        const seq = this.#seq;
        for (let attempt = 0; attempt < MAX_SLOT_READ_ATTEMPTS; attempt++) {
            const s1 = Atomics.load(seq, i);
            if ((s1 & 1) !== 0) continue; // the slot is being written
            if (this.#capacity[i] === 0 || this.#length[i] <= 0) return null;
            const offset = this.#offset[i];
            const length = this.#length[i];
            const out = this.#bytes.slice(offset, offset + length);
            if (reloadSequence(seq, i) === s1) return out;
        }
        return null;
    }

    /** room for node indexes below `nodes` */
    public resize(nodes: number): void {
        const space = this.#space;
        // a writer whose claim was taken over may still move its slot. It moves the length, the offset, then the
        // capacity: copied in the reverse order, a new capacity never stands over an old offset
        this.#seq = space.resized(this.#seq, nodes, Int32Array);
        this.#capacity = space.resized(this.#capacity, nodes, Int32Array);
        this.#offset = space.resized(this.#offset, nodes, Int32Array);
        this.#length = space.resized(this.#length, nodes, Int32Array);
        const seq = this.#seq;
        for (let i = 0; i < nodes; i++) {
            const odd = (seq[i] & 1) !== 0;
            if (!odd && this.#length[i] <= this.#capacity[i]) continue;
            // the bytes may be half written, or the length is not the one of this slot. As in #compact, the slot is
            // left out: the next write takes a new one. A length of 0 stays: the owner keeps that value itself
            leaveSlot(this.#state, this.#capacity[i]);
            this.#capacity[i] = 0; // check-proto-pollution: ok - typed array, node index
            if (this.#length[i] > 0) this.#length[i] = RELEASED; // check-proto-pollution: ok - typed array, node index
            // even: that writer moves the word of the former column only, and no reader waits on this one
            if (odd) seq[i] += 1;
        }
    }

    /** the bytes in use, garbage included */
    public get used(): number {
        return Atomics.load(this.#state, TOP);
    }

    /** the bytes of the slots left behind, until the next compaction */
    public get garbage(): number {
        return Atomics.load(this.#state, GARBAGE);
    }

    public exportShared(): SharedHeapBuffers {
        return {
            bytes: bufferOf(this.#bytes),
            offset: bufferOf(this.#offset),
            length: bufferOf(this.#length),
            capacity: bufferOf(this.#capacity),
            seq: bufferOf(this.#seq),
            state: bufferOf(this.#state)
        };
    }

    /** the live slots into new buffers, with room for `need` more bytes; the layout moves */
    #compact(need: number, writing: number): void {
        this.beforeCompact?.(writing);
        const space = this.#space;
        const nodes = this.#offset.length;
        // what the slots may take in the new buffer: of their capacity, which a length that a late writer moves
        // meanwhile never exceeds. The slot being written is left out, here and below: its value comes next
        let live = 0;
        for (let i = 0; i < nodes; i++) if (i !== writing && this.#capacity[i] !== 0) live += slotFor(this.#capacity[i]);
        const wanted = Math.ceil((live + need) * (1 + RESERVE));
        const size = Math.max(MIN_HEAP, Math.ceil(wanted / STEP) * STEP);
        const bytes = space.allocate(Uint8Array, size);
        const offset = space.allocate(Int32Array, nodes);
        const length = space.allocate(Int32Array, nodes);
        const capacity = space.allocate(Int32Array, nodes);
        const seq = space.allocate(Int32Array, nodes);
        seq.set(this.#seq);
        // a writer whose claim was taken over may have left its sequence word odd on the old
        // buffers: even here, so that a reader of the new ones never waits on it
        for (let i = 0; i < nodes; i++) if ((seq[i] & 1) !== 0) seq[i] += 1;
        let top = 0;
        for (let i = 0; i < nodes; i++) {
            if (i === writing || this.#capacity[i] === 0) {
                // no bytes to copy: written next, released, or kept by the owner
                length[i] = this.#length[i]; // check-proto-pollution: ok - typed array, node index
                continue;
            }
            // copied between two equal even values of the slot's sequence word: a slot a writer of
            // another thread is halfway through is retried, never copied torn
            let n = -1;
            let off = -1;
            for (let attempt = 0; attempt < MAX_SLOT_READ_ATTEMPTS; attempt++) {
                const s1 = Atomics.load(this.#seq, i);
                if ((s1 & 1) !== 0) continue;
                n = this.#length[i];
                if (n < 0) break; // released
                off = this.#offset[i];
                bytes.set(this.#bytes.subarray(off, off + n), top);
                if (reloadSequence(this.#seq, i) === s1) break;
                n = -1;
            }
            if (n < 0) {
                // released, or still being written: left out, the next write fills it
                length[i] = RELEASED; // check-proto-pollution: ok - typed array, node index
                continue;
            }
            const slot = slotFor(n);
            offset[i] = top; // check-proto-pollution: ok - typed array, node index
            length[i] = n; // check-proto-pollution: ok - typed array, node index
            capacity[i] = slot; // check-proto-pollution: ok - typed array, node index
            top += slot;
        }
        this.#bytes = bytes;
        this.#offset = offset;
        this.#length = length;
        this.#capacity = capacity;
        this.#seq = seq;
        this.#state = space.allocate(Int32Array, 2);
        Atomics.store(this.#state, TOP, top);
        space.relayout();
    }
}

/** what a reader in another thread needs of the heap */
export interface SharedHeapBuffers {
    bytes: SharedArrayBuffer;
    offset: SharedArrayBuffer;
    length: SharedArrayBuffer;
    /** the bytes of each node's slot: what a value written in place may take without a new slot */
    capacity: SharedArrayBuffer;
    /** the sequence word of each slot, odd while the slot is written (see copyIfLive) */
    seq: SharedArrayBuffer;
    /** the first free byte and the garbage (see takeSlot, leaveSlot) */
    state: SharedArrayBuffer;
}

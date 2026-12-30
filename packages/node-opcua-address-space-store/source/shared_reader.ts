/**
 * @module node-opcua-address-space-store
 *
 * A store seen from another thread: the NodeId index, the node classes, access levels and
 * values of a shared CompactStore, read in place. The thread that owns the store is the only
 * writer; this side never writes.
 *
 * A value is read under its seqlock: the version word is even and unchanged across the reads
 * of the fields, else the read is retried. The first version read is an Atomics.load, which keeps
 * the field reads after it; the second one is reloadSequence, which keeps them before it.
 *
 * A value kept as an object (a string, an array) is read as the bytes of its binary encoding,
 * copied out of the shared heap under the same seqlock: the caller decodes them.
 *
 * What is not in shared columns is answered NotShared, and the caller asks the owner: structures,
 * Variables bound to a getter, and every NodeId a reader cannot place after the owner reallocated
 * a column (see isCurrent). So is a value whose write does not end (see READ_PATIENCE_MS): the owner
 * releases one that a thread left held.
 */
import { NodeClass } from "node-opcua-data-model";
import { type NodeId, NodeIdType } from "node-opcua-nodeid";
import { DataType } from "node-opcua-variant";
import {
    NAMESPACE_DEFAULT_RESTRICTIONS,
    NAMESPACE_DEFAULT_ROLE_PERMISSIONS,
    NAMESPACE_UNRESOLVED_DENY,
    type SharedStoreDescriptor
} from "./compact_store.js";
import { ACCEPTED_TYPES_KNOWN } from "./data_type_resolver.js";
import { NO_NODE, NodeIdIndex } from "./node_id_index.js";
import { BOUND, HISTORIZING, INHERITED_ACCESS_RESTRICTIONS, OWN_ROLE_PERMISSIONS, WATCHED } from "./node_store.js";
import { reloadSequence } from "./sequence_word.js";
import { beginSlotWrite, endSlotWrite, leaveSlot, RELEASED, slotFor, takeSlot } from "./shared_heap.js";
import { claimValue, releaseClaim, type ScalarColumns, ValueKind, writeScalarFields, writeValueFields } from "./value_store.js";

const FREE = 0;
const EMPTY = -1;
const DELETED = 4;
const CURRENT_READ = 1;
const CURRENT_WRITE = 2;

/**
 * how long a read waits for one write to end, in ms, before it leaves the value to the owner. A write holds a
 * value for well under a microsecond, a compaction of the heap for some milliseconds
 */
const READ_PATIENCE_MS = 10;
/** how long after it gave up on a write a reader has no patience for another one, in ms */
const HASTE_MS = 100;

/** what a read of a value from another thread ends with */
export enum SharedReadStatus {
    /** the fields of `out` hold the value */
    Good = 0,
    /** no such node, or a deleted one */
    NotFound = 1,
    /** not a Variable, or its access level does not let it be read */
    NotReadable = 2,
    /** a value this side cannot read (an object, nothing yet, a binding, a write that does not end): ask the owner */
    NotShared = 3
}

/** the fields of a value read in place */
export interface SharedValue {
    dataType: number;
    /** a number, or a boolean as 0 or 1 (see `kind`) */
    value: number;
    kind: ValueKind;
    statusCode: number;
    sourceTimestamp: number;
    sourcePicoseconds: number;
    serverTimestamp: number;
    serverPicoseconds: number;
    /** the version word the value was read under: what orders it against the changes the owner reports */
    version: number;
    /** for an object (kind Object): a copy of its binary encoding, a Variant; null otherwise */
    encoded: Uint8Array | null;
}

export class SharedStoreReader {
    readonly #layout: Int32Array;
    readonly #layoutSeen: number;
    // nodes
    readonly #nodeClass: Uint8Array;
    readonly #accessLevel: Uint8Array;
    readonly #userAccessLevel: Uint8Array;
    readonly #flags: Uint8Array;
    readonly #namespace: Uint16Array;
    readonly #accessRestrictions: Uint8Array;
    readonly #namespacePolicy: Uint8Array;
    readonly #minimumSamplingInterval: Float32Array;
    readonly #generation: Uint16Array;
    readonly #nodeDataType: Int32Array;
    readonly #acceptedTypes: Uint32Array;
    // the NodeId index
    readonly #ns: Uint16Array;
    readonly #kind: Uint8Array;
    readonly #word: Uint32Array;
    readonly #index: Int32Array;
    readonly #mask: number;
    // the string arena, for string identifiers
    readonly #bytes: Uint8Array;
    readonly #starts: Int32Array;
    readonly #lengths: Int32Array;
    readonly #slots: Int32Array;
    readonly #slotMask: number;
    // values
    readonly #valueKind: Uint8Array;
    readonly #dataType: Uint8Array;
    readonly #number: Float64Array;
    readonly #statusCode: Uint32Array;
    readonly #sourceTimestamp: Float64Array;
    readonly #serverTimestamp: Float64Array;
    readonly #sourcePicoseconds: Uint16Array;
    readonly #serverPicoseconds: Uint16Array;
    readonly #version: Uint32Array;
    readonly #scalar: ScalarColumns;
    // the shared heap: the objects as their binary encoding
    readonly #heapBytes: Uint8Array;
    readonly #heapOffset: Int32Array;
    readonly #heapLength: Int32Array;
    readonly #heapCapacity: Int32Array;
    readonly #heapSeq: Int32Array;
    readonly #watches: Int32Array;
    readonly #heapState: Int32Array;

    constructor(descriptor: SharedStoreDescriptor) {
        this.#layout = new Int32Array(descriptor.layout);
        this.#layoutSeen = descriptor.layoutSeen;
        const n = descriptor.nodes;
        this.#nodeClass = new Uint8Array(n.nodeClass);
        this.#accessLevel = new Uint8Array(n.accessLevel);
        this.#userAccessLevel = new Uint8Array(n.userAccessLevel);
        this.#flags = new Uint8Array(n.flags);
        this.#namespace = new Uint16Array(n.namespace);
        this.#accessRestrictions = new Uint8Array(n.accessRestrictions);
        this.#namespacePolicy = new Uint8Array(descriptor.namespacePolicy);
        this.#minimumSamplingInterval = new Float32Array(n.minimumSamplingInterval);
        this.#generation = new Uint16Array(n.generation);
        this.#nodeDataType = new Int32Array(n.dataType);
        this.#acceptedTypes = new Uint32Array(n.acceptedTypes);
        this.#ns = new Uint16Array(n.index.ns);
        this.#kind = new Uint8Array(n.index.kind);
        this.#word = new Uint32Array(n.index.word);
        this.#index = new Int32Array(n.index.value);
        this.#mask = n.index.mask;
        this.#bytes = new Uint8Array(n.strings.bytes);
        this.#starts = new Int32Array(n.strings.starts);
        this.#lengths = new Int32Array(n.strings.lengths);
        this.#slots = new Int32Array(n.strings.slots);
        this.#slotMask = n.strings.mask;
        const v = descriptor.values;
        this.#valueKind = new Uint8Array(v.kind);
        this.#dataType = new Uint8Array(v.dataType);
        this.#number = new Float64Array(v.number);
        this.#statusCode = new Uint32Array(v.statusCode);
        this.#sourceTimestamp = new Float64Array(v.sourceTimestamp);
        this.#serverTimestamp = new Float64Array(v.serverTimestamp);
        this.#sourcePicoseconds = new Uint16Array(v.sourcePicoseconds);
        this.#serverPicoseconds = new Uint16Array(v.serverPicoseconds);
        this.#version = new Uint32Array(v.version);
        this.#scalar = {
            kind: this.#valueKind,
            dataType: this.#dataType,
            number: this.#number,
            statusCode: this.#statusCode,
            sourceTimestamp: this.#sourceTimestamp,
            sourcePicoseconds: this.#sourcePicoseconds,
            serverTimestamp: this.#serverTimestamp,
            serverPicoseconds: this.#serverPicoseconds
        };
        this.#heapBytes = new Uint8Array(v.heap.bytes);
        this.#heapOffset = new Int32Array(v.heap.offset);
        this.#heapLength = new Int32Array(v.heap.length);
        this.#heapCapacity = new Int32Array(v.heap.capacity);
        this.#heapSeq = new Int32Array(v.heap.seq);
        this.#watches = new Int32Array(descriptor.watches);
        this.#heapState = new Int32Array(v.heap.state);
    }

    /**
     * false once the owner reallocated a column: the buffers held here are no longer the ones
     * written to. Checked before a batch; a stale reader asks the owner for a new descriptor.
     */
    public isCurrent(): boolean {
        return Atomics.load(this.#layout, 0) === this.#layoutSeen;
    }

    /** the node index of a NodeId, or NO_NODE (numeric and string identifiers; the others: NO_NODE) */
    public find(nodeId: NodeId): number {
        switch (nodeId.identifierType) {
            case NodeIdType.NUMERIC:
                return this.#find(nodeId.namespace, NodeIdType.NUMERIC, (nodeId.value as number) >>> 0);
            case NodeIdType.STRING: {
                const word = this.#stringId(nodeId.value as string);
                return word === EMPTY ? NO_NODE : this.#find(nodeId.namespace, NodeIdType.STRING, word);
            }
            default:
                return NO_NODE;
        }
    }

    /** the NodeClass of node `i`, as a number; 0 (Unspecified) for NO_NODE */
    public nodeClass(i: number): number {
        return i === NO_NODE ? 0 : this.#nodeClass[i];
    }

    /** true when node `i` was deleted (and its index not given to another node yet) */
    public isDeleted(i: number): boolean {
        return i === NO_NODE || (this.#flags[i] & DELETED) !== 0;
    }

    /** the generation of index `i`: moves when the node is deleted, so a node held by index can be told from the next one */
    public generation(i: number): number {
        return this.#generation[i];
    }

    public minimumSamplingInterval(i: number): number {
        return this.#minimumSamplingInterval[i];
    }

    /**
     * true when no permission rule applies to node `i` beyond its access levels: no access
     * restrictions of its own or of its namespace, no role permissions of its own or of its
     * namespace, no getter. Such a value may be served to any session in place; the others
     * are the owner's to answer, with the session's roles and channel.
     */
    public isOpen(i: number): boolean {
        return (this.#flags[i] & BOUND) === 0 && this.#permitsAll(i);
    }

    /** no permission rule applies to node `i` beyond its access levels; a getter is no permission rule */
    #permitsAll(i: number): boolean {
        const flags = this.#flags[i];
        if ((flags & (OWN_ROLE_PERMISSIONS | DELETED)) !== 0) return false;
        const policy = this.#namespacePolicy[this.#namespace[i]];
        // a namespace default decides, or no RolePermissions apply and the unresolved policy denies
        if ((policy & (NAMESPACE_DEFAULT_ROLE_PERMISSIONS | NAMESPACE_UNRESOLVED_DENY)) !== 0) return false;
        const own = this.#accessRestrictions[i];
        if (own === INHERITED_ACCESS_RESTRICTIONS) return (policy & NAMESPACE_DEFAULT_RESTRICTIONS) === 0;
        return own === 0;
    }

    /**
     * true when a Read of the Value of node `i` would be Good and may be answered here, for any
     * session: a readable Variable holding a scalar, under no permission rule (see isOpen)
     */
    public canServe(i: number): boolean {
        // a getter computes the value: the owner answers it
        if (!this.isReadableByAll(i) || (this.#flags[i] & BOUND) !== 0) return false;
        const kind = this.#valueKind[i];
        return kind === ValueKind.Number || kind === ValueKind.Boolean || (kind === ValueKind.Object && this.#heapLength[i] > 0);
    }

    /**
     * true when every session may read the Value of node `i`, whatever it holds and wherever it
     * comes from (a getter included): a readable Variable under no permission rule
     */
    public isReadableByAll(i: number): boolean {
        if (i === NO_NODE || this.#nodeClass[i] !== NodeClass.Variable) return false;
        if ((this.#accessLevel[i] & CURRENT_READ) === 0 || (this.#userAccessLevel[i] & CURRENT_READ) === 0) return false;
        return this.#permitsAll(i);
    }

    /**
     * true when a Variant of built-in type `variantType` may be written to Variable `i`, as the owner's
     * DataType check would answer; false when this thread cannot tell (the owner has not worked it out)
     */
    public acceptsForWrite(i: number, variantType: number): boolean {
        const dataType = this.#nodeDataType[i];
        if (dataType < 0 || variantType <= 0 || variantType > 25) return false;
        const mask = Atomics.load(this.#acceptedTypes, dataType);
        return (mask & ACCEPTED_TYPES_KNOWN) !== 0 && (mask & (1 << variantType)) !== 0;
    }

    /** true when Variable `i` is historized: its values also go to its historian, on the owner */
    public isHistorized(i: number): boolean {
        return (this.#flags[i] & HISTORIZING) !== 0;
    }

    /**
     * true when a value written here into Variable `i` is to be told to the owner: something on the owner
     * listens to its changes, or a watch begun in a thread is not registered yet (see beginWatch)
     */
    public isWatched(i: number): boolean {
        return (this.#flags[i] & WATCHED) !== 0 || Atomics.load(this.#watches, 0) > 0;
    }

    /**
     * this thread starts watching a value for a monitored item, before its client has the item: see
     * CompactStore.beginWatch. The owner ends it when it registers the watch
     */
    public beginWatch(): void {
        Atomics.add(this.#watches, 0, 1);
    }

    /**
     * true when this thread may write the Value of node `i` as bytes (see writeBytes), for any session: a
     * Variable every session may write, no setter, not historized, holding a value the store keeps as bytes
     * only (in the heap, not an ExtensionObject: the owner keeps that one decoded too)
     */
    public writableAsBytes(i: number): boolean {
        if (!this.#writableByAll(i)) return false;
        return this.#valueKind[i] === ValueKind.Object && this.#heapLength[i] > 0 && this.#dataType[i] !== DataType.ExtensionObject;
    }

    /** a Variable every session may write: CurrentWrite in its access levels, no permission rule, no setter, not historized */
    #writableByAll(i: number): boolean {
        if (i === NO_NODE || this.#nodeClass[i] !== NodeClass.Variable) return false;
        if ((this.#flags[i] & (BOUND | HISTORIZING)) !== 0) return false;
        if ((this.#accessLevel[i] & CURRENT_WRITE) === 0 || (this.#userAccessLevel[i] & CURRENT_WRITE) === 0) return false;
        return this.#permitsAll(i);
    }

    /**
     * write a value given as its binary encoding (a Variant, as the heap keeps it) into node `i`, from this
     * thread, as the owner's setObject does: claim the value, write its bytes into its slot (or a new one,
     * taken at the top of the heap, when they do not fit), its fields, release it. `generation` is the one
     * seen when the node was found. Returns the version written; -1 when nothing was written (the columns
     * moved, the heap is full, the node changed or holds something else): the owner must write it
     */
    public writeBytes(
        i: number,
        generation: number,
        dataType: number,
        bytes: Uint8Array,
        statusCode: number,
        sourceTimestamp: number,
        serverTimestamp: number
    ): number {
        if (!this.isCurrent()) return -1;
        const version = this.#version;
        const claimed = claimValue(version, i);
        // held: the owner may have moved the columns or the heap, reused the index or stored something else.
        // No bytes: the owner keeps the value itself, unless the slot was released, which is written again below
        if (
            !this.isCurrent() ||
            this.#generation[i] !== generation ||
            (this.#flags[i] & DELETED) !== 0 ||
            this.#valueKind[i] !== ValueKind.Object ||
            (this.#heapLength[i] <= 0 && this.#heapLength[i] !== RELEASED) ||
            this.#dataType[i] === DataType.ExtensionObject
        ) {
            releaseClaim(version, i, claimed);
            return -1;
        }
        const heapSeq = this.#heapSeq;
        // the slot's own seqlock, odd from here to the commit below: a reader copies the bytes only
        // between two equal even values of it, so nothing half written is ever read, even by a
        // reader for which the node's version word did not move (this claim was taken over)
        const writing = beginSlotWrite(heapSeq, i);
        const length = bytes.length;
        const capacity = this.#heapCapacity[i];
        const oldOffset = this.#heapOffset[i];
        let oldLength = this.#heapLength[i];
        if (length > capacity) {
            if (Atomics.load(version, i) !== claimed) {
                // taken over already: the value stays as the new holder leaves it
                endSlotWrite(heapSeq, i, writing);
                return -1;
            }
            const wanted = slotFor(length);
            const offset = takeSlot(this.#heapState, this.#heapBytes, wanted);
            if (offset < 0) {
                // the heap is full: the owner compacts it, writing this value
                endSlotWrite(heapSeq, i, writing);
                releaseClaim(version, i, claimed);
                return -1;
            }
            // the slot has no bytes from here to the commit below: the length of the former bytes never
            // stands over the new slot, still empty. The claim may have been taken over while this thread
            // was descheduled, releasing the slot: the compare-exchanges then fail, and nothing is written
            // into the released slot
            if (
                Atomics.compareExchange(this.#heapLength, i, oldLength, RELEASED) !== oldLength ||
                Atomics.compareExchange(this.#heapOffset, i, oldOffset, offset) !== oldOffset ||
                Atomics.compareExchange(this.#heapCapacity, i, capacity, wanted) !== capacity
            ) {
                // the slot just taken is the one nobody uses; the former one was counted by its release
                leaveSlot(this.#heapState, wanted);
                endSlotWrite(heapSeq, i, writing);
                releaseClaim(version, i, claimed);
                return -1;
            }
            leaveSlot(this.#heapState, capacity);
            oldLength = RELEASED;
        }
        // still the holder: a claim taken over leaves the version even, and bytes written meanwhile would
        // not be bracketed by a version change, so they go in only now. The layout may have moved since the
        // claim: the owner then waits for this claim before it copies the heap, so the write is finished
        // here. Stopping now would leave the value in its new slot with no bytes
        if (Atomics.load(version, i) !== claimed) {
            endSlotWrite(heapSeq, i, writing);
            releaseClaim(version, i, claimed);
            return -1;
        }
        this.#heapBytes.set(bytes, this.#heapOffset[i]);
        // the length is the commit point of the slot, moved by compare-exchange: a slot released meanwhile
        // stays released, and the bytes written above land in a slot nobody reads or copies
        if (Atomics.compareExchange(this.#heapLength, i, oldLength, length) !== oldLength) {
            endSlotWrite(heapSeq, i, writing);
            releaseClaim(version, i, claimed);
            return -1;
        }
        endSlotWrite(heapSeq, i, writing);
        writeValueFields(this.#scalar, i, ValueKind.Object, dataType, 0, statusCode, sourceTimestamp, serverTimestamp, 0, 0);
        // taken over (this thread held it too long): another writer owns the value now
        return releaseClaim(version, i, claimed) ? claimed + 1 : -1;
    }

    /**
     * true when this thread may write the Value of node `i` itself, for any session: a Variable every session
     * may write (CurrentWrite in its access levels, no permission rule, see isOpen), no setter, not historized,
     * holding a number or a boolean. Anything else is the owner's to write.
     */
    public writableInPlace(i: number): boolean {
        if (!this.#writableByAll(i)) return false;
        const kind = this.#valueKind[i];
        return kind === ValueKind.Number || kind === ValueKind.Boolean;
    }

    /**
     * write a number or a boolean into node `i`, from this thread, as the owner's setScalar does: claim the
     * value (see ValueStore), write its fields, release it. `generation` is the one seen when the node was
     * found. Returns the version written, for the owner to tell its listeners; -1 when nothing was written
     * (the columns moved, the node changed or holds something else): the owner must write it
     */
    public writeScalar(
        i: number,
        generation: number,
        dataType: number,
        value: number | boolean,
        statusCode: number,
        sourceTimestamp: number,
        serverTimestamp: number
    ): number {
        if (!this.isCurrent()) return -1;
        const version = this.#version;
        const claimed = claimValue(version, i);
        // held: the owner may have moved the columns, reused the index or stored an object meanwhile
        const kind = this.#valueKind[i];
        if (
            !this.isCurrent() ||
            this.#generation[i] !== generation ||
            (this.#flags[i] & DELETED) !== 0 ||
            (kind !== ValueKind.Number && kind !== ValueKind.Boolean)
        ) {
            releaseClaim(version, i, claimed);
            return -1;
        }
        // still the holder: a claim taken over while this thread was descheduled leaves the version even,
        // and fields written meanwhile would not be bracketed by a version change
        if (Atomics.load(version, i) !== claimed) {
            releaseClaim(version, i, claimed);
            return -1;
        }
        writeScalarFields(this.#scalar, i, dataType, value, statusCode, sourceTimestamp, serverTimestamp, 0, 0);
        // taken over (this thread held it too long): another writer owns the value now
        return releaseClaim(version, i, claimed) ? claimed + 1 : -1;
    }

    // when a read last gave up on a write. For a while the next ones do so after some microseconds: a Read of
    // many held values, or of one many times, holds this thread for READ_PATIENCE_MS in all
    #gaveUpAt = Number.NEGATIVE_INFINITY;

    /** true once the word of value `i` in `sequence`, found at `odd`, stays there for longer than a write takes */
    #isHeld(sequence: Int32Array | Uint32Array, i: number, odd: number): boolean {
        let since = 0;
        for (let spins = 1; Atomics.load(sequence, i) === odd; spins++) {
            // the clock is read now and then only: most writes end before the first time
            if ((spins & 1023) !== 0) continue;
            const now = performance.now();
            if (since === 0) since = now;
            if (now - since > READ_PATIENCE_MS || now - this.#gaveUpAt < HASTE_MS) {
                this.#gaveUpAt = now;
                return true;
            }
        }
        return false;
    }

    /** the Value of node `i` into `out`, under the node's seqlock; NotShared when a write of it does not end */
    public readValue(i: number, out: SharedValue): SharedReadStatus {
        if (i === NO_NODE || (this.#flags[i] & DELETED) !== 0) {
            return SharedReadStatus.NotFound;
        }
        if (this.#nodeClass[i] !== NodeClass.Variable || (this.#accessLevel[i] & CURRENT_READ) === 0) {
            return SharedReadStatus.NotReadable;
        }
        if ((this.#userAccessLevel[i] & CURRENT_READ) === 0) {
            return SharedReadStatus.NotReadable;
        }
        const version = this.#version;
        for (;;) {
            const before = Atomics.load(version, i);
            if ((before & 1) !== 0) {
                // a write is in progress
                if (this.#isHeld(version, i, before)) return SharedReadStatus.NotShared;
                continue;
            }
            const kind = this.#valueKind[i] as ValueKind;
            if (kind === ValueKind.Object) {
                const s1 = Atomics.load(this.#heapSeq, i);
                if ((s1 & 1) !== 0) {
                    // the slot is being written; on stale buffers (the owner compacted) it may stay
                    // odd forever on this view: ask the owner instead of waiting
                    if (!this.isCurrent() || this.#isHeld(this.#heapSeq, i, s1)) return SharedReadStatus.NotShared;
                    continue;
                }
                const length = this.#heapLength[i];
                if (length <= 0 || this.#heapCapacity[i] === 0) {
                    return SharedReadStatus.NotShared;
                }
                const offset = this.#heapOffset[i];
                // a copy: the slot may be written again once the version is checked
                out.encoded = this.#heapBytes.slice(offset, offset + length);
                if (reloadSequence(this.#heapSeq, i) !== s1) continue; // written meanwhile: read again
            } else if (kind === ValueKind.Number || kind === ValueKind.Boolean) {
                out.encoded = null;
            } else {
                return SharedReadStatus.NotShared;
            }
            out.kind = kind;
            out.dataType = this.#dataType[i];
            out.value = this.#number[i];
            out.statusCode = this.#statusCode[i];
            out.sourceTimestamp = this.#sourceTimestamp[i];
            out.sourcePicoseconds = this.#sourcePicoseconds[i];
            out.serverTimestamp = this.#serverTimestamp[i];
            out.serverPicoseconds = this.#serverPicoseconds[i];
            // bytes copied from a heap the owner has since compacted are an older value than the
            // columns read with them: the owner writes the new buffers only after the layout moved
            if (out.encoded !== null && Atomics.load(this.#layout, 0) !== this.#layoutSeen) {
                return SharedReadStatus.NotShared;
            }
            if (reloadSequence(version, i) === before) {
                out.version = before;
                return SharedReadStatus.Good;
            }
        }
    }

    #find(ns: number, kind: number, word: number): number {
        let slot = NodeIdIndex.hash(ns, kind, word, this.#mask);
        for (;;) {
            const k = this.#kind[slot];
            if (k === FREE) return NO_NODE;
            if (k === kind && this.#ns[slot] === ns && this.#word[slot] === word) return this.#index[slot];
            slot = (slot + 1) & this.#mask;
        }
    }

    /** the arena id of an ASCII string, or EMPTY; a non-ASCII string is not looked up here */
    #stringId(s: string): number {
        let h = 0x811c9dc5;
        for (let i = 0; i < s.length; i++) {
            const c = s.charCodeAt(i);
            if (c > 0x7f) return EMPTY;
            h = Math.imul(h ^ c, 0x01000193);
        }
        let slot = (h >>> 0) & this.#slotMask;
        const length = s.length;
        for (;;) {
            const id = this.#slots[slot];
            if (id === EMPTY) return EMPTY;
            if (this.#lengths[id] === length) {
                const at = this.#starts[id];
                let i = 0;
                while (i < length && this.#bytes[at + i] === s.charCodeAt(i)) i++;
                if (i === length) return id;
            }
            slot = (slot + 1) & this.#slotMask;
        }
    }
}

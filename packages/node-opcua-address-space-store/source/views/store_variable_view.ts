/**
 * @module node-opcua-address-space-store
 *
 * A Variable over a node index: its value read from the value columns, or from the getter the
 * application bound to it; its writes into the columns, with a version bump the samplers see.
 */

import type { EventEmitter } from "node:events";
import {
    getHistoryStore,
    type IApplicationVariable,
    type ISessionContext,
    projectToBasicDataType
} from "node-opcua-address-space-base";
import { AttributeIds, isValidDataEncoding, type QualifiedNameLike } from "node-opcua-data-model";
import { DataValue, extractRange } from "node-opcua-data-value";
import { getCurrentClockMilliseconds, type PreciseClock } from "node-opcua-date-time";
import { NodeId } from "node-opcua-nodeid";
import type { NumericRange } from "node-opcua-numeric-range";
import { coerceStatusCode, getStatusCodeFromCode, type StatusCode, StatusCodes } from "node-opcua-status-code";
import { DataType, encodedVariant, sameVariant, Variant, VariantArrayType, type VariantLike } from "node-opcua-variant";
import { ResolvedType } from "../data_type_resolver.js";
import { NO_NODE } from "../node_id_index.js";
import { ValueKind } from "../value_store.js";
import type { StoreAddressSpace } from "./store_address_space.js";
import { deniedDataValue, valueDataValue } from "./store_data_value.js";
import { StoreNodeView, type VariableBinding } from "./store_node_view.js";

/** a listener as EventEmitter takes it */
type Listener = Parameters<EventEmitter["addListener"]>[1];

/** how many reads may wait on one refresh of one Variable: a binding that never answers must not grow the heap */
export const MAX_JOINED_READS = 1000;

/**
 * how long a refresh of one Variable may be in flight before the next read of that Variable gives
 * up on it. A refreshFunc that never calls back used to keep its Variable waiting for the life of
 * the process: the reads joined until there were MAX_JOINED_READS of them, and every read after
 * that was answered BadTooManyOperations, for ever. It is deliberately far longer than any device
 * read, so that a binding which is merely slow is never cut off, and it is read off the clock the
 * read carries, so a read of a Variable with no refresh in flight does not look at the clock at all.
 */
export const MAX_REFRESH_WAIT = 30_000;

export class StoreVariableView extends StoreNodeView implements IApplicationVariable {
    // the DataValue built for the value's version: handed out again until the value moves
    #dataValue: DataValue | undefined;
    #dataValueVersion = -1;
    // the version of the last value told to the listeners: an older one written elsewhere comes too late
    #toldVersion = -1;
    // the reads waiting for a refresh in progress: the one that started it, and those that joined it
    #waitingCallback: ((err: Error | null, dataValue?: DataValue) => void) | undefined;
    #moreWaitingCallbacks: Array<(err: Error | null, dataValue?: DataValue) => void> | undefined;
    // what releases the waiting reads, made once for this Variable (see readValueAsync)
    #satisfy: ((err: Error | null, dataValue?: DataValue) => void) | undefined;
    // the clock of the read that called the binding, and whether that call is still running: a binding
    // that answers before it returns (an "at once" answer) is stamped with that clock, a late one reads
    // its own. In fields because #satisfy is made once and has no closure per read.
    #readClock: PreciseClock | undefined;
    #bindingRunning = false;
    // when the refresh in flight was started, in milliseconds, and which refresh it is: a refresh
    // given up on takes the epoch with it, so the answer its binding may still give does nothing
    #refreshStartedAt = 0;
    #epoch = 0;

    constructor(space: StoreAddressSpace, index: number) {
        super(space, index);
    }

    public get dataType(): NodeId {
        const t = this.space.store.nodes.dataType(this.index);
        return t === NO_NODE ? NodeId.nullNodeId : this.space.store.nodes.nodeId(t);
    }
    public get valueRank(): number {
        return this.space.store.nodes.valueRank(this.index);
    }
    public get accessLevel(): number {
        return this.space.store.nodes.accessLevel(this.index);
    }
    public get userAccessLevel(): number {
        return this.space.store.nodes.userAccessLevel(this.index);
    }
    public get minimumSamplingInterval(): number {
        return this.space.store.nodes.minimumSamplingInterval(this.index);
    }
    public get historizing(): boolean {
        return this.space.store.nodes.historizing(this.index);
    }

    /** the version word of the value: moves on every write, what a sampler compares */
    public get valueVersion(): number {
        return this.space.store.values.version(this.index);
    }

    public bindVariable(binding: VariableBinding, overwrite?: boolean): void {
        if (this.isDisposed()) {
            // a held view of a deleted node — or of an index a new node has reused — must not
            // bind the replacement: the same refusal as a second binding. The nodeId is not
            // resolved here: read lazily, it may already name the replacement.
            throw new Error(`StoreVariableView: this view's Variable was deleted (index ${this.index})`);
        }
        if (!overwrite && this.space.bindings.get(this.index)) {
            // the same refusal as the node objects': a second binding would silently replace the first
            throw new Error(`StoreVariableView: Variable ${this.nodeId.toString()} is already bound`);
        }
        this.space.bindings.set(this.index, binding);
        if (binding.refreshFunc || binding.timestampedGet || binding.timestamped_get) {
            // the Read of this space now waits for a function: see StoreAddressSpace#hasAsyncBindings
            this.space.noteAsyncBinding();
        }
        // a reader in another thread cannot call the getter: it asks the owner
        this.space.store.nodes.setBound(
            this.index,
            !!(binding.get || binding.timestampedGet || binding.timestamped_get || binding.refreshFunc)
        );
    }

    public override readAttribute(
        context: ISessionContext | null,
        attributeId: AttributeIds,
        indexRange?: NumericRange | null,
        dataEncoding?: QualifiedNameLike | null
    ): DataValue {
        // the Value goes through the getter and the permission gates; the rest is the columns
        return attributeId === AttributeIds.Value
            ? this.readValue(context, indexRange, dataEncoding)
            : super.readAttribute(context, attributeId, indexRange, dataEncoding);
    }

    /**
     * the status a Read of the Value gets from `context`, without reading the value: Good, or the
     * status readValue returns in its place. The store answers, as for every Read of this node: the
     * same contract as UAVariable.readValueStatus, which the subscriptions ask of any Variable.
     */
    public readValueStatus(context?: ISessionContext | null): StatusCode {
        // a held view of a deleted node answers BadNodeIdUnknown, as its Read does
        if (this.isDisposed()) {
            return StatusCodes.BadNodeIdUnknown;
        }
        return getStatusCodeFromCode(this.space.permissions.readValueStatus(context, this.index));
    }

    /**
     * the current value: from the getter when one is bound, else from the columns. The gates
     * come first, the same ones as the node objects apply: the access level for every caller,
     * the access restrictions and the role permissions for a session. What is denied comes
     * back as a status stamped with the time of the denial, the value behind it undisclosed.
     */
    public readValue(
        context?: ISessionContext | null,
        indexRange?: NumericRange | null,
        dataEncoding?: QualifiedNameLike | null
    ): DataValue {
        // a held view of a deleted node — or of an index a new node has reused — answers
        // BadNodeIdUnknown, never the row of the node that replaced it
        if (this.isDisposed()) {
            return new DataValue({ statusCode: StatusCodes.BadNodeIdUnknown });
        }
        const status = this.space.permissions.readValueStatus(context, this.index);
        if (status !== 0) {
            return deniedDataValue(status);
        }
        if (!isValidDataEncoding(dataEncoding)) {
            // Table 51: no encoding can be applied to a non-Structure value
            return deniedDataValue(StatusCodes.BadDataEncodingInvalid.value);
        }
        const binding = this.space.bindings.get(this.index);
        if (binding?.get) {
            const variant = binding.get();
            // the getter's value is also what the columns hold, so a sampler or another
            // thread reading the columns sees it; unchanged, it is not written again
            if (!this.#sameAsStored(variant)) {
                const now = getCurrentClockMilliseconds();
                this.#storeVariant(variant, StatusCodes.Good.value, now, now);
            }
        }
        // a copy: the services stamp timestamps on what they are given, the cached one stays as built;
        // extractRange makes that copy when a range is asked for
        const dataValue = this.#dataValueFromColumns();
        // an invalid range is not "defined" but must still be refused: anything but an empty one goes through
        return indexRange && !indexRange.isEmpty() && dataValue.statusCode.isGoodish()
            ? extractRange(dataValue, indexRange)
            : dataValue.clone();
    }

    /**
     * the application sets the value, as today: the timestamps are now unless given, and a
     * value the DataType does not accept is an error (a Null clears the value)
     */
    public setValueFromSource(variant: VariantLike, statusCode: StatusCode = StatusCodes.Good, sourceTimestamp?: Date): void {
        if (this.isDisposed()) {
            // a late timer still holding the view must not write the replacement's row; the
            // nodeId is not resolved here: read lazily, it may already name the replacement
            throw new Error(`StoreVariableView#setValueFromSource: this view's Variable was deleted (index ${this.index})`);
        }
        const v = variant instanceof Variant ? variant : new Variant(variant);
        if (!this.#accepts(v, true)) {
            throw new Error(
                `StoreVariableView#setValueFromSource ${this.browseName.toString()} ${this.nodeId.toString()}: ` +
                    `a ${DataType[v.dataType]} value does not fit DataType ${this.dataType.toString()}`
            );
        }
        // the columns keep milliseconds, so the clock is read as a number: getCurrentClock would
        // allocate a Date per value written, and this runs once per write
        const now = getCurrentClockMilliseconds();
        const source = sourceTimestamp ? sourceTimestamp.getTime() : now;
        this.#storeVariant(v, statusCode.value, source, now);
    }

    /**
     * a Write from a client: the gates first when a context is given (the same as the node
     * objects apply), the DataType, then the setter when one is bound, else the columns
     */
    public writeValue(
        dataValue: DataValue,
        context?: ISessionContext | null,
        indexRange?: NumericRange | null,
        now: number = getCurrentClockMilliseconds()
    ): number {
        if (this.isDisposed()) {
            // a held view of a deleted node must not write the replacement's row
            return StatusCodes.BadNodeIdUnknown.value;
        }
        if (context) {
            const status = this.space.permissions.writeValueStatus(context, this.index);
            if (status !== 0) {
                return status;
            }
        }
        if (!this.#accepts(dataValue.value, false)) {
            return StatusCodes.BadTypeMismatch.value;
        }
        if (indexRange && !indexRange.isEmpty()) {
            // the new elements land in the array the columns hold; what is stored is the whole array
            const merged = this.#mergeRange(dataValue.value, indexRange);
            if (typeof merged === "number") {
                return merged;
            }
            dataValue = new DataValue({
                value: merged,
                statusCode: dataValue.statusCode,
                sourceTimestamp: dataValue.sourceTimestamp,
                sourcePicoseconds: dataValue.sourcePicoseconds
            });
        }
        const binding = this.space.bindings.get(this.index);
        if (binding?.set) {
            // a setter answers with a StatusCode, its number, or nothing for Good
            const answer = binding.set(dataValue.value);
            const status = typeof answer === "number" ? answer : answer ? (answer as StatusCode).value : 0;
            if (status !== StatusCodes.Good.value) {
                return status;
            }
        }
        this.#storeVariant(
            dataValue.value,
            dataValue.statusCode.value,
            dataValue.sourceTimestamp ? dataValue.sourceTimestamp.getTime() : now,
            now
        );
        return StatusCodes.Good.value;
    }

    /** the stored array or matrix with `variant` written over `indexRange`, or the status that refuses it */
    #mergeRange(variant: Variant, indexRange: NumericRange): Variant | number {
        if (!indexRange.isValid()) {
            return StatusCodes.BadIndexRangeInvalid.value;
        }
        const values = this.space.store.values;
        if (values.kind(this.index) !== ValueKind.Object) {
            // a scalar, or nothing yet: there is no array to write into
            return StatusCodes.BadTypeMismatch.value;
        }
        const stored = values.get(this.index).value as
            | {
                  dataType: DataType;
                  arrayType?: VariantArrayType;
                  dimensions?: number[] | null;
                  value: unknown;
              }
            | undefined;
        // lost with the thread that wrote it: there is no array to write into until the next whole write
        if (!stored) return StatusCodes.BadResourceUnavailable.value;
        const storedArrayType = stored.arrayType ?? VariantArrayType.Scalar;
        if (variant.arrayType === VariantArrayType.Array && storedArrayType === VariantArrayType.Array) {
            const result = indexRange.set_values(stored.value as never, variant.value as never);
            if (!result.statusCode.isGood()) {
                return result.statusCode.value;
            }
            return new Variant({ dataType: stored.dataType, arrayType: VariantArrayType.Array, value: result.array });
        }
        if (variant.arrayType === VariantArrayType.Matrix && storedArrayType === VariantArrayType.Matrix && stored.dimensions) {
            const result = indexRange.set_values_matrix(
                { matrix: stored.value as never, dimensions: stored.dimensions },
                variant.value as never
            );
            if (!result.statusCode.isGood()) {
                return result.statusCode.value;
            }
            return new Variant({
                dataType: stored.dataType,
                arrayType: VariantArrayType.Matrix,
                dimensions: stored.dimensions,
                value: result.matrix
            });
        }
        return StatusCodes.BadTypeMismatch.value;
    }

    /** true when the Variable's DataType takes a value of the variant's built-in type */
    #accepts(variant: Variant, allowNull: boolean): boolean {
        return this.space.dataTypes.accepts(this.space.store.nodes.dataType(this.index), variant.dataType, allowNull);
    }

    #storeVariant(variant: Variant, statusCode: number, sourceTimestamp: number, serverTimestamp: number): void {
        const values = this.space.store.values;
        const scalar = variant.arrayType === VariantArrayType.Scalar;
        const v = variant.value;
        if (scalar && (typeof v === "number" || typeof v === "boolean")) {
            values.setScalar(this.index, variant.dataType, v, statusCode, sourceTimestamp, serverTimestamp);
        } else {
            const written = { dataType: variant.dataType, arrayType: variant.arrayType, dimensions: variant.dimensions, value: v };
            values.setObject(this.index, variant.dataType, written, statusCode, sourceTimestamp, serverTimestamp);
            if (values.encodedLength(this.index) > 0) {
                // a shared store keeps only the bytes: the value just written spares the notifications
                // and the next reads a decode
                this.#dataValue = valueDataValue(values, this.index, written);
                this.#dataValueVersion = values.version(this.index);
            }
        }
        this.#stored();
    }

    // the store knows whether the value is listened to: a thread writing it in place then tells this view
    public override addListener(event: string | symbol, listener: Listener): this {
        super.addListener(event, listener);
        this.listenersChanged();
        return this;
    }
    public override on(event: string | symbol, listener: Listener): this {
        return this.addListener(event, listener);
    }
    public override prependListener(event: string | symbol, listener: Listener): this {
        super.prependListener(event, listener);
        this.listenersChanged();
        return this;
    }
    protected override listenersChanged(): void {
        // a held view of a deleted node must not touch the WATCHED flag of the row a new
        // node has reused; the flag of a deleted row is reset when the index is reused
        if (this.isDisposed()) return;
        const nodes = this.space.store.nodes;
        const watched = this.listenerCount("value_changed") > 0;
        if (nodes.isWatched(this.index) !== watched) nodes.setWatched(this.index, watched);
    }

    /**
     * a number or a boolean another thread wrote into the store (see SharedStoreReader.writeScalar), at
     * `version`: its listeners are told that value, as after a write here, even when it was written again
     * since; not when a newer value was told already (the change comes too late, it would go back in time)
     */
    public changedElsewhere(
        version: number,
        dataType: DataType,
        value: number,
        statusCode: number,
        sourceTimestamp: number,
        serverTimestamp: number,
        encoding: Uint8Array | null = null
    ): void {
        if (version <= this.#toldVersion) return;
        this.#tell(version, () => {
            const dataValue = new DataValue({
                // a value written as bytes goes as its encoding, decoded only if a listener reads it
                value: encoding
                    ? encodedVariant(encoding)
                    : new Variant({ dataType, value: dataType === DataType.Boolean ? value !== 0 : value }),
                sourceTimestamp: new Date(sourceTimestamp),
                serverTimestamp: new Date(serverTimestamp)
            });
            dataValue.statusCode = statusCode === 0 ? StatusCodes.Good : coerceStatusCode(statusCode);
            return dataValue;
        });
    }

    #stored(): void {
        this.#tell(this.space.store.values.version(this.index), () => this.#changedDataValue());
    }

    #tell(version: number, changed: () => DataValue): void {
        this.#toldVersion = version;
        // a watch begun in another thread and not registered yet replays it (see CompactStore.beginWatch)
        if (this.space.store.watchesPending) {
            this.space.noteChange(this.index, version, changed());
        }
        // what a monitored item delivered on change listens to, as on the node objects; a view
        // with listeners is the one every writer of this node reaches (see ViewCache). The version
        // goes along: the value may be older than the store's, for a change written elsewhere
        if (this.hasListeners()) {
            this.emit("value_changed", changed(), version);
        }
        // a historized Variable: the value goes to its history store when one is installed
        // on the address space, else to its in-memory historian, as on the node objects
        const store = getHistoryStore(this.space);
        if (store) {
            const view = this.space.viewOf(this.index);
            store.insert(view.nodeId, changed()).catch(() => undefined);
        } else {
            const historian = this.space.historians.get(this.index);
            if (historian) {
                historian.push(changed()).catch(() => undefined);
            }
        }
    }

    /**
     * what the listeners of a change get: a copy of the value. A structure kept in the shared heap goes as
     * its bytes (an EncodedVariant, decoded only if read), not as a deep copy of the object made at each write
     */
    #changedDataValue(): DataValue {
        const values = this.space.store.values;
        const encoded = values.dataType(this.index) === DataType.ExtensionObject ? values.encodedCopy(this.index) : null;
        if (!encoded) return this.#dataValueFromColumns().clone();
        const dataValue = valueDataValue(values, this.index, { dataType: DataType.Null, value: null });
        dataValue.value = encodedVariant(encoded);
        return dataValue;
    }

    /** true when the Variable is bound with a refreshFunc or a timestampedGet: a read has to wait for them */
    public hasAsyncBinding(): boolean {
        const binding = this.space.bindings.get(this.index);
        return !!(binding && (binding.refreshFunc || binding.timestampedGet || binding.timestamped_get));
    }

    /**
     * the value through a callback, as the node objects offer it to the samplers. A Variable bound with a
     * refreshFunc or a timestampedGet is refreshed first, the value is stored in the columns (what the
     * samplers and the other threads read), and the callbacks get it. A refresh in progress answers every
     * read that comes meanwhile, each after its own access check.
     *
     * @param clock the time this read is made at, as the node objects' readValueAsync take it. When the
     *        binding answers before the call to it returns, the refreshed value is stamped with this clock
     *        instead of a clock read of its own, so that a whole Read, or a whole sampling pass, has one
     *        ServerTimestamp and one clock read instead of one per Variable. A late answer reads the clock
     *        itself, since the time of this read is then in the past.
     * @param notBefore the oldest ServerTimestamp this read accepts, which is what a client asks for with
     *        maxAge. A Good value stored at or after it is given as it is, and the binding is NOT called:
     *        this keeps two clients reading one point in the same second from making two device reads.
     *        Left out, every read calls the binding.
     */
    public readValueAsync(
        context: ISessionContext | null,
        callback: (err: Error | null, dataValue?: DataValue) => void,
        clock?: PreciseClock,
        notBefore?: PreciseClock
    ): void {
        if (this.isDisposed()) {
            // the node is gone and its index may already be another node's: nothing of this read may
            // reach the columns, and the reader is told what a read of a node that is gone gets
            callback(null, deniedDataValue(StatusCodes.BadNodeIdUnknown.value));
            return;
        }
        if (this.#waitingCallback) {
            // joins the refresh in progress, once this read's own access checks have passed
            const joinerDenied = this.space.permissions.readValueStatus(context, this.index);
            if (joinerDenied !== 0) {
                callback(null, deniedDataValue(joinerDenied));
                return;
            }
            const now = clock?.timestamp.getTime() ?? Date.now();
            if (now - this.#refreshStartedAt < MAX_REFRESH_WAIT) {
                this.#moreWaitingCallbacks ??= [];
                if (this.#moreWaitingCallbacks.length >= MAX_JOINED_READS) {
                    // a binding that is not answering: the reader gets a status, rather than the
                    // server growing by one callback for every read that comes while it hangs
                    callback(null, deniedDataValue(StatusCodes.BadTooManyOperations.value));
                    return;
                }
                this.#moreWaitingCallbacks.push(callback);
                return;
            }
            // the binding has not answered for MAX_REFRESH_WAIT: it is given up on, the reads that
            // waited for it are told, and this read goes on to call the binding itself. What brings
            // the Variable back is the age of the refresh, not how many reads have come meanwhile.
            this.#abandonRefresh();
        }
        const binding = this.space.bindings.get(this.index);
        if (!binding || !(binding.refreshFunc || binding.timestampedGet || binding.timestamped_get)) {
            callback(null, this.readValue(context));
            return;
        }
        const status = this.space.permissions.readValueStatus(context, this.index);
        if (status !== 0) {
            callback(null, deniedDataValue(status));
            return;
        }
        if (notBefore !== undefined) {
            const values = this.space.store.values;
            const i = this.index;
            const notBeforeMs = notBefore.timestamp.getTime();
            // compared to the picosecond, as the node objects do (clockNotAfter). A refresh stores no
            // picoseconds (#storeVariant has no parameter for them, so the column holds 0), so a value
            // stored in the very millisecond of notBefore rounds toward refreshing, not toward being
            // handed out. Only a Good value counts: unlike the node objects, a stored Bad status is not
            // handed out again, it is fetched anew.
            if (
                values.statusCode(i) === 0 &&
                (values.serverTimestamp(i) > notBeforeMs ||
                    (values.serverTimestamp(i) === notBeforeMs && values.serverPicoseconds(i) >= notBefore.picoseconds))
            ) {
                // the value held is recent enough for this read (see notBefore)
                callback(null, this.#dataValueFromColumns().clone());
                return;
            }
        }
        this.#waitingCallback = callback;
        // the clock of this read when it has one, so that starting a refresh reads no clock of its own
        this.#refreshStartedAt = clock?.timestamp.getTime() ?? Date.now();
        // made once for this Variable, not once per read: this runs on every sample of every monitored
        // item, and the node objects memoise the same function for the same reason (UAVariableImpl,
        // __satisfy_waiting_callbacks). The state of the refresh is in the fields, not in a closure -
        // the one thing it holds is the epoch of the refresh it was made for, so that it is made anew
        // only when a refresh is given up on (see #abandonRefresh).
        this.#satisfy ??= this.#makeSatisfy(this.#epoch);
        const satisfy = this.#satisfy;
        this.#readClock = clock;
        this.#bindingRunning = true;
        try {
            const timestampedGet = binding.timestampedGet ?? binding.timestamped_get;
            if (binding.refreshFunc) {
                binding.refreshFunc(satisfy);
            } else if (timestampedGet) {
                const result = timestampedGet();
                if (typeof (result as Promise<DataValue>)?.then === "function") {
                    (result as Promise<DataValue>).then(
                        (dataValue) => satisfy(null, dataValue),
                        (e) => satisfy(e instanceof Error ? e : new Error(String(e)))
                    );
                } else {
                    satisfy(null, result as DataValue);
                }
            }
            this.#bindingRunning = false;
        } catch (e) {
            this.#bindingRunning = false;
            satisfy(e instanceof Error ? e : new Error(String(e)));
        } finally {
            // a stale clock is never reused by a later refresh
            this.#readClock = undefined;
        }
    }

    /**
     * what releases the reads waiting for a refresh of this Variable, made once per refresh epoch
     * (see readValueAsync). `epoch` is the refresh it was made for: once that refresh has been
     * given up on, its binding may still answer, and this does nothing with that answer - the reads
     * that waited have been told, and another refresh may already be in flight.
     */
    #makeSatisfy(epoch: number): (err: Error | null, dataValue?: DataValue) => void {
        return (err: Error | null, dataValue?: DataValue) => {
            if (epoch !== this.#epoch) return;
            const first = this.#waitingCallback;
            if (first === undefined) {
                // a binding that answered twice: nothing waits for the second answer, and it is not
                // stored, because the Variable may already be in the middle of the next refresh
                return;
            }
            // the clock of the read only stamps an answer given before the binding returned
            const atOnce = this.#bindingRunning;
            const more = this.#moreWaitingCallbacks;
            this.#waitingCallback = undefined;
            this.#moreWaitingCallbacks = undefined;
            let error = err;
            if (this.isDisposed()) {
                // deleted while the binding was working: storing now would write this value into
                // whatever node has taken the index since
                const gone = deniedDataValue(StatusCodes.BadNodeIdUnknown.value);
                first(error, error ? undefined : gone);
                if (more) {
                    for (const other of more) {
                        other(error, error ? undefined : gone);
                    }
                }
                return;
            }
            // a refresh that reports no value at all is a device that had none to give: a status,
            // not a fault of the server, and the node objects store BadNoDataAvailable for it too.
            // It is stored on the error path as well, so that the next plain read does not hand out
            // the previous value with its Good status.
            try {
                this.#storeRefreshed(
                    dataValue ?? new DataValue({ statusCode: StatusCodes.BadNoDataAvailable }),
                    atOnce ? this.#readClock : undefined
                );
            } catch (e) {
                error = error ?? (e as Error);
            }
            // one DataValue for every reader of this refresh, as the node objects hand out one
            const answer = error ? undefined : this.#dataValueFromColumns().clone();
            first(error, answer);
            if (more) {
                for (const other of more) {
                    other(error, answer);
                }
            }
        };
    }

    /**
     * the refresh in flight has not answered within MAX_REFRESH_WAIT: the reads waiting for it are
     * told BadTimeout, and the epoch moves, so the answer the binding may still give is dropped and
     * the next read makes a satisfy of its own. Nothing is stored: what the columns hold is what the
     * last refresh that did answer put there.
     */
    #abandonRefresh(): void {
        const first = this.#waitingCallback;
        const more = this.#moreWaitingCallbacks;
        this.#waitingCallback = undefined;
        this.#moreWaitingCallbacks = undefined;
        this.#satisfy = undefined;
        this.#epoch += 1;
        const timedOut = deniedDataValue(StatusCodes.BadTimeout.value);
        first?.(null, timedOut);
        if (more) {
            for (const other of more) {
                other(null, timedOut);
            }
        }
    }

    /**
     * what a refresh fetched goes to the columns, as the value of a getter does. The same value again
     * is not written again - its listeners have nothing to hear - but its timestamps move, because the
     * server did obtain that value now (OPC 10000-4) and `notBefore` is decided on them.
     */
    #storeRefreshed(dataValue: DataValue, clock?: PreciseClock): void {
        let now = clock ? clock.timestamp.getTime() : getCurrentClockMilliseconds();
        const source = dataValue.sourceTimestamp ? dataValue.sourceTimestamp.getTime() : now;
        if (clock && source > now) {
            // the binding stamped its value after the clock of this read was taken, so that clock
            // would put the ServerTimestamp before the SourceTimestamp by as much as the read took:
            // this one answer reads the clock itself, which is what a refresh of a Variable of the
            // node objects does on a Read. A SourceTimestamp still ahead of that is the device's own
            // clock, not ours to correct, and a binding that stamps with `new Date()` can be about a
            // millisecond ahead of this reading, since getCurrentClock() counts from hrtime: the node
            // objects stamp a refresh from the same clock and have that millisecond too.
            now = getCurrentClockMilliseconds();
        }
        if (dataValue.statusCode.isGood() && this.#sameAsStored(dataValue.value)) {
            const values = this.space.store.values;
            // a value another thread wrote meanwhile is still to be told
            if (values.touch(this.index, source, now)) this.#toldVersion = values.version(this.index);
            return;
        }
        this.#storeVariant(dataValue.value, dataValue.statusCode.value, source, now);
    }

    /** the built-in type of the Variable's DataType, as UAVariable#getBasicDataType answers it */
    public getBasicDataType(): DataType {
        const dataType = this.space.store.nodes.dataType(this.index);
        // the Variable's own method answers Null when its dataType NodeId is absent
        if (dataType === NO_NODE) return DataType.Null;
        const projected = projectToBasicDataType(this.space.dataTypes.resolve(dataType));
        // a deliberate choice, not parity: the node-object walk has no answer for an unknown DataType (it
        // refuses), and Null is what the Variable's own method returns when it cannot answer
        return projected === undefined ? DataType.Null : projected;
    }

    /** true when the DataType takes numbers: what a deadband filter needs */
    public isNumberDataType(): boolean {
        const resolved = this.space.dataTypes.resolve(this.space.store.nodes.dataType(this.index));
        return resolved === ResolvedType.AbstractNumber || (resolved >= DataType.SByte && resolved <= DataType.Double);
    }

    /** true when the columns already hold this value with a Good status */
    #sameAsStored(variant: Variant): boolean {
        const values = this.space.store.values;
        const i = this.index;
        const v = variant.value;
        if (variant.arrayType !== VariantArrayType.Scalar || (typeof v !== "number" && typeof v !== "boolean")) {
            // a string, an array, a structure: compared with the Variant built from the columns
            return (
                values.kind(i) === ValueKind.Object &&
                values.statusCode(i) === 0 &&
                sameVariant(this.#dataValueFromColumns().value, variant)
            );
        }
        const kind = values.kind(i);
        if (kind !== (typeof v === "boolean" ? ValueKind.Boolean : ValueKind.Number)) {
            return false;
        }
        return (
            values.statusCode(i) === 0 &&
            values.dataType(i) === variant.dataType &&
            values.number(i) === (typeof v === "boolean" ? (v ? 1 : 0) : v)
        );
    }

    #dataValueFromColumns(): DataValue {
        const values = this.space.store.values;
        const i = this.index;
        const version = values.version(i);
        if (this.#dataValue !== undefined && this.#dataValueVersion === version) {
            return this.#dataValue;
        }
        const dataValue = this.#buildDataValue();
        this.#dataValue = dataValue;
        this.#dataValueVersion = version;
        return dataValue;
    }

    #buildDataValue(): DataValue {
        return valueDataValue(this.space.store.values, this.index);
    }
}
export { DataType };

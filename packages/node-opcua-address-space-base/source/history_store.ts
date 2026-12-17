/**
 * @module node-opcua-address-space-base
 *
 * Ports for historical data storage (hexagonal architecture).
 *
 * The address space core never talks to a storage engine directly. It talks to these
 * interfaces; an adapter (in-memory, embedded SQLite, PostgreSQL, a time-series
 * database, ...) implements them. The core keeps every OPC UA semantic (time-domain
 * rules, bounding values, continuation points, permissions); an adapter only executes
 * storage semantics: insert values, scan a time range in a given order, page with a
 * cursor.
 *
 * @example
 * Implement a HistoryStore and install it on the address space; every variable made
 * historizing afterwards reads and writes its history through it:
 *
 * ```ts
 * import { installHistoryStore, InMemoryHistoryStore } from "node-opcua-address-space";
 *
 * const addressSpace = AddressSpace.create();
 * // replace with a SQLite / PostgreSQL / time-series adapter:
 * installHistoryStore(addressSpace, new InMemoryHistoryStore());
 *
 * const variable = addressSpace.getOwnNamespace().addVariable({ browseName: "Temperature", dataType: "Double" });
 * addressSpace.installHistoricalDataNode(variable); // uses the installed store
 * ```
 *
 * @see {@link HistoryWriter}, {@link HistoryReader}, {@link HistoryStore}
 */
import type { DataValue } from "node-opcua-data-value";
import type { NodeId } from "node-opcua-nodeid";
import type { ReadProcessedDetails } from "node-opcua-types";

/** direction of a raw history read: `"asc"` oldest first, `"desc"` newest first */
export type HistoryReadOrder = "asc" | "desc";

/**
 * A raw history read, already normalized by the core: the OPC UA time-domain rules
 * (swap when endTime < startTime, minDate means unbounded, reverse order) have been
 * applied, so an adapter only has to scan [startTime, endTime] in `order`, starting
 * strictly after `cursor`, and return at most `limit` values.
 */
export interface RawHistoryQuery {
    /**
     * lower bound of the time domain, inclusive.
     * A DateTime min value means "unbounded".
     */
    startTime: Date;
    /**
     * upper bound of the time domain, inclusive.
     * A DateTime min value means "unbounded".
     */
    endTime: Date;
    /**
     * maximum number of values to return.
     * 0 means all values in the range.
     */
    limit: number;
    /** scan direction within the range */
    order: HistoryReadOrder;
    /**
     * true when modified values are requested instead of raw values. The core currently
     * routes modified reads elsewhere (they are unsupported), so adapters see `false` today;
     * a direct caller passing `true` gets whatever the adapter does with it.
     */
    isReadModified: boolean;
}

/** one page of a history read */
export interface HistoryPage {
    /** the values of this page, in the requested order */
    values: DataValue[];
    /**
     * opaque continuation token, present only when `hasMore` is true. Pass it back as
     * the `cursor` of the next `queryRaw` call to get the following page. For keyset
     * adapters this is the (sourceTimestamp, picoseconds) of the last returned value.
     */
    cursor?: string;
    /** true when more values exist beyond this page in the query direction */
    hasMore: boolean;
}

/** write side of the history port */
export interface HistoryWriter {
    /**
     * store one value for a variable. Must return quickly: the core calls it from the
     * `value_changed` event, so an adapter should buffer and flush asynchronously.
     *
     * @param nodeId the variable the value belongs to
     * @param value the value to store; its sourceTimestamp is guaranteed to be
     *              greater than (or equal with a greater picoseconds than) the
     *              previously inserted one — the core enforces it before the call
     */
    insert(nodeId: NodeId, value: DataValue): Promise<void>;
    /**
     * store several values at once. Optional; the core falls back to `insert`.
     *
     * @param nodeId the variable the values belong to
     * @param values the values to store, oldest first
     */
    insertBatch?(nodeId: NodeId, values: DataValue[]): Promise<void>;
}

/** read side of the history port */
export interface HistoryReader {
    /**
     * read raw (or modified) values of a variable, paged by cursor.
     *
     * @param nodeId the variable to read
     * @param query the normalized time domain, order and limit
     * @param cursor continuation token returned by a previous call, if any
     * @returns one page of values; `hasMore` tells whether a cursor was returned
     */
    queryRaw(nodeId: NodeId, query: RawHistoryQuery, cursor?: string): Promise<HistoryPage>;
    /**
     * find the most recent value with a sourceTimestamp strictly before `date`.
     *
     * @param nodeId the variable to look up
     * @param date the reference time
     * @returns the bounding value, or null when nothing is stored before `date`
     */
    findBoundBefore?(nodeId: NodeId, date: Date): Promise<DataValue | null>;
    /**
     * find the oldest value with a sourceTimestamp strictly after `date`.
     *
     * @param nodeId the variable to look up
     * @param date the reference time
     * @returns the bounding value, or null when nothing is stored after `date`
     */
    findBoundAfter?(nodeId: NodeId, date: Date): Promise<DataValue | null>;
    /**
     * the earliest timestamp stored for the variable (the StartOfArchive).
     *
     * @param nodeId the variable to look up
     * @returns the earliest stored sourceTimestamp, or null when the variable has no history
     */
    startOfArchive?(nodeId: NodeId): Promise<Date | null>;
    /**
     * the earliest sourceTimestamp stored across ALL historized variables, for the
     * server-wide HAConfiguration StartOfArchive / StartOfOnlineArchive variables.
     * Optional: adapters that cannot compute it cheaply (a single indexed MIN is
     * cheap on SQL stores) may omit it, and the server leaves those variables at
     * their nodeset default.
     *
     * @returns the earliest stored sourceTimestamp, or null when nothing is stored yet
     */
    oldestStoredTimestamp?(): Promise<Date | null>;
    /**
     * Optional push-down of ReadProcessedDetails (aggregates). When present and
     * `supportedAggregates` lists the requested aggregate, the core delegates the
     * aggregate computation to the adapter (for example time_bucket on a time-series
     * database). Otherwise the core reads raw values and computes aggregates itself.
     *
     * @param nodeId the variable to aggregate
     * @param details the processed read request (startTime, endTime, processingInterval, aggregateType)
     * @param cursor continuation token returned by a previous call, if any
     * @returns one page of aggregated values
     */
    queryProcessed?(nodeId: NodeId, details: ReadProcessedDetails, cursor?: string): Promise<HistoryPage>;
    /**
     * the aggregates the adapter can compute natively for this variable
     * (for example AggregateFunction.Average on a time-series database).
     *
     * @param nodeId the variable to aggregate
     */
    supportedAggregates?(nodeId: NodeId): NodeId[];
}

/**
 * A history store: the outbound port the address space uses when a variable is
 * historizing. One store is shared by all historizing variables of an address space;
 * values are keyed by `nodeId`.
 *
 * @example
 * A minimal adapter keeps one array per variable and implements cursor pagination
 * with keyset rules:
 *
 * ```ts
 * class MyStore implements HistoryStore {
 *     private timelines = new Map<string, DataValue[]>();
 *     async insert(nodeId: NodeId, value: DataValue) {
 *         const t = this.timelines.get(nodeId.toString()) ?? [];
 *         t.push(value);
 *         this.timelines.set(nodeId.toString(), t);
 *     }
 *     async queryRaw(nodeId: NodeId, query: RawHistoryQuery, cursor?: string): Promise<HistoryPage> {
 *         // scan [query.startTime, query.endTime] in query.order, after cursor, up to query.limit
 *         // ...
 *     }
 * }
 * ```
 */
export interface HistoryStore extends HistoryWriter, HistoryReader {
    /** release the resources held by the adapter (file handles, connections, ...). */
    dispose?(): Promise<void>;
}

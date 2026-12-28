/**
 * @module node-opcua-address-space
 */

import type {
    ContinuationData,
    ContinuationPoint,
    HistoryReadCursorEntry,
    HistoryStore,
    IAddressSpace,
    ISessionContext,
    IVariableHistorian,
    IVariableHistorianOptions,
    RawHistoryQuery,
    UAVariable
} from "node-opcua-address-space-base";
import { getHistoryStore } from "node-opcua-address-space-base";
import { assert } from "node-opcua-assert";
import { AccessLevelFlag, NodeClass, type QualifiedName, type QualifiedNameLike } from "node-opcua-data-model";
import { DataValue } from "node-opcua-data-value";
import { isMinDate, minDate } from "node-opcua-date-time";
import { make_warningLog } from "node-opcua-debug";
import type { NodeId } from "node-opcua-nodeid";
import type { UAHistoricalDataConfiguration } from "node-opcua-nodeset-ua";
import type { NumericRange } from "node-opcua-numeric-range";
import {
    HistoryData,
    HistoryReadResult,
    ReadAtTimeDetails,
    ReadEventDetails,
    ReadProcessedDetails,
    ReadRawModifiedDetails
} from "node-opcua-service-history";
import { type CallbackT, StatusCode, StatusCodes } from "node-opcua-status-code";
import { DataType } from "node-opcua-variant";
import type { AddressSpacePrivate } from "../address_space_private.js";
import { historizerFactoryHolder } from "../historizer_factory.js";
import { UAVariableImpl } from "../ua_variable_impl.js";
import { type BoundFinders, boundFindersFor, pushToHistoryStore, readRawFromHistoryStore } from "./history_store_bridge.js";

const warningLog = make_warningLog("address_space_historical_data_node");

// The online history is a plain time-ordered array of DataValues, oldest first: appended at
// the tail on push, trimmed from the head when it grows past maxOnlineValues.

/* interface Historian  */
// {
//
// }
function inInTimeRange(historyReadDetails: ReadRawModifiedDetails, dataValue: DataValue): boolean {
    if (
        historyReadDetails.startTime &&
        !isMinDate(historyReadDetails.startTime) &&
        (dataValue.sourceTimestamp || 0) < historyReadDetails.startTime
    ) {
        return false;
    }
    if (
        historyReadDetails.endTime &&
        !isMinDate(historyReadDetails.endTime) &&
        (dataValue.sourceTimestamp || 0) > historyReadDetails.endTime
    ) {
        return false;
    }
    return true;
}

function inInTimeRange2(historyReadDetails: ReadRawModifiedDetails, dataValue: DataValue): boolean {
    if (
        historyReadDetails.endTime &&
        !isMinDate(historyReadDetails.endTime) &&
        (dataValue.sourceTimestamp || 0) > historyReadDetails.endTime
    ) {
        return false;
    }
    return !(
        historyReadDetails.startTime &&
        !isMinDate(historyReadDetails.startTime) &&
        (dataValue.sourceTimestamp || 0) < historyReadDetails.startTime
    );
}

function _findNearestBefore(timeline: DataValue[], timeMs: number): DataValue | null {
    let result: DataValue | null = null;
    for (const dataValue of timeline) {
        const ts = (dataValue.sourceTimestamp || minDate).getTime();
        if (ts >= timeMs) {
            break;
        }
        result = dataValue;
    }
    return result;
}

function _findNearestAfter(timeline: DataValue[], timeMs: number): DataValue | null {
    for (const dataValue of timeline) {
        const ts = (dataValue.sourceTimestamp || minDate).getTime();
        if (ts > timeMs) {
            return dataValue;
        }
    }
    return null;
}

function filterTimeline(
    timeline: DataValue[],
    historyReadRawModifiedDetails: ReadRawModifiedDetails,
    onlyThisNumber: number,
    isReversed: boolean
): DataValue[] {
    const r: DataValue[] = [];
    const predicate = isReversed
        ? inInTimeRange2.bind(null, historyReadRawModifiedDetails)
        : inInTimeRange.bind(null, historyReadRawModifiedDetails);

    const count = timeline.length;
    for (let n = 0; n < count; n++) {
        const dataValue = isReversed ? timeline[count - 1 - n] : timeline[n];
        if (predicate(dataValue)) {
            r.push(dataValue);
        }
        if (onlyThisNumber && r.length === onlyThisNumber) {
            return r;
        }
    }
    return r;
}

export class VariableHistorian implements IVariableHistorian {
    public readonly node: UAVariable;
    private readonly _timeline: DataValue[];
    private readonly _maxOnlineValues: number;
    private lastDate: Date;
    private lastDatePicoSeconds: number;

    constructor(node: UAVariable, options: IVariableHistorianOptions) {
        this._timeline = [];
        this._maxOnlineValues = options.maxOnlineValues || 1000;
        this.lastDate = new Date(1600, 0, 1, 0, 0, 0);
        this.lastDatePicoSeconds = 0;
        this.node = node;
    }

    /**
     * enforce the domain rule that source timestamps arrive in increasing order: a value
     * that does not gets its picoseconds artificially incremented. Shared by the in-memory
     * path and the history-store path, so the rule stays in the core, before the port.
     */
    public ensureMonotonic(newDataValue: DataValue): void {
        const sourceTime = newDataValue.sourceTimestamp || new Date();
        const sourcePicoSeconds = newDataValue.sourcePicoseconds || 0;

        // ensure that values are set with date increasing
        if (sourceTime.getTime() <= this.lastDate.getTime()) {
            if (!(sourceTime.getTime() === this.lastDate.getTime() && sourcePicoSeconds > this.lastDatePicoSeconds)) {
                warningLog(
                    "Warning date not increasing ",
                    "\n node: ",
                    this.node.browseName.toString(),
                    this.node.nodeId.toString(),
                    "\n new value       = ",
                    newDataValue.toString(),
                    "\n last known date = ",
                    this.lastDate,
                    "\n last known picoSeconds = ",
                    this.lastDatePicoSeconds,
                    "\n lastValue = "
                    /// this._timeline[this._timeline.length - 1]?.toString()
                );
                // artificially increment date by one 100 picoseconds
                newDataValue.sourcePicoseconds++;
            }
        }

        this.lastDate = sourceTime;
        this.lastDatePicoSeconds = newDataValue.sourcePicoseconds || 0;
    }

    /* public */
    public async push(newDataValue: DataValue): Promise<void> {
        this._timeline.push(newDataValue);
        this.ensureMonotonic(newDataValue);

        // we keep only a limited amount in main memory
        if (this._timeline.length > this._maxOnlineValues) {
            assert(typeof this._maxOnlineValues === "number" && this._maxOnlineValues > 0);
            this._timeline.splice(0, this._timeline.length - this._maxOnlineValues);
        }

        if (this._timeline.length >= this._maxOnlineValues || this._timeline.length === 1) {
            const first = this._timeline[0];
            (this.node as UAVariableImpl)._update_startOfOnlineArchive(first?.sourceTimestamp || minDate);
            // we update the node startOnlineDate
        }
    }

    public extractDataValues(
        historyReadRawModifiedDetails: ReadRawModifiedDetails,
        maxNumberToExtract: number,
        isReversed: boolean,
        reverseDataValue: boolean,
        callback: CallbackT<DataValue[]>
    ): void {
        assert(typeof callback === "function");

        let dataValues = filterTimeline(this._timeline, historyReadRawModifiedDetails, maxNumberToExtract, isReversed);

        if (reverseDataValue) {
            dataValues = dataValues.reverse();
        }
        callback(null, dataValues);
    }

    public findBoundBefore(date: Date): DataValue | null {
        return _findNearestBefore(this._timeline, date.getTime());
    }

    public findBoundAfter(date: Date): DataValue | null {
        return _findNearestAfter(this._timeline, date.getTime());
    }
}

function _get_startOfOfflineArchive(node: UAVariableImpl) {
    if (!node.$historicalDataConfiguration) {
        throw new Error("this variable has no HistoricalDataConfiguration");
    }
    return node.$historicalDataConfiguration.startOfArchive?.readValue();
}

function _get_startOfArchive(node: UAVariableImpl) {
    if (!node.$historicalDataConfiguration) {
        throw new Error("this variable has no HistoricalDataConfiguration");
    }
    return node.$historicalDataConfiguration?.startOfArchive?.readValue();
}

function _update_startOfArchive(this: UAVariableImpl, newDate: Date): void {
    if (!this.$historicalDataConfiguration) {
        throw new Error("this variable has no HistoricalDataConfiguration");
    }
    this.$historicalDataConfiguration.startOfArchive?.setValueFromSource({
        dataType: DataType.DateTime,
        value: newDate
    });
}

function _update_startOfOnlineArchive(this: UAVariableImpl, newDate: Date): void {
    if (!this.$historicalDataConfiguration) {
        throw new Error("this variable has no HistoricalDataConfiguration");
    }
    newDate = newDate || minDate;
    if (!newDate) {
        throw new Error("newDate must be provided");
    }

    // The StartOfArchive Variable specifies the date before which there is no data
    // in the archive either online or offline.
    // The StartOfOnlineArchive Variable specifies the date of the earliest data
    // in the online archive.
    this.$historicalDataConfiguration.startOfOnlineArchive?.setValueFromSource({
        dataType: DataType.DateTime,
        value: newDate
    });

    const startOfArchiveDataValue = _get_startOfOfflineArchive(this);
    if (
        startOfArchiveDataValue &&
        (startOfArchiveDataValue.statusCode.isNotGood() ||
            !startOfArchiveDataValue.value ||
            !startOfArchiveDataValue.value.value ||
            !(startOfArchiveDataValue.value.value instanceof Date) ||
            (startOfArchiveDataValue.value.value as Date).getTime() >= newDate.getTime())
    ) {
        this._update_startOfArchive(newDate);
    }
}

UAVariableImpl.prototype._update_startOfOnlineArchive = _update_startOfOnlineArchive;
UAVariableImpl.prototype._update_startOfArchive = _update_startOfArchive;

function _historyPush(this: UAVariableImpl, newDataValue: DataValue) {
    if (!this.historyStore && !this.varHistorian) {
        throw new Error("this variable has no HistoricalDataConfiguration");
    }
    assert(Object.hasOwn(this, "historizing"), "expecting a historizing attribute on node");
    if (!this.historizing) {
        return; //
    }
    assert(this.historizing === true);
    if (this.historyStore) {
        pushToHistoryStore(this, newDataValue);
        return;
    }
    const historian = this.varHistorian;
    if (!historian) {
        throw new Error("this variable has no HistoricalDataConfiguration");
    }
    void historian.push(newDataValue);
}

function _historyReadModify(
    this: UAVariable,
    _context: ISessionContext,
    _historyReadRawModifiedDetails: ReadRawModifiedDetails,
    _indexRange: NumericRange | null,
    _dataEncoding: QualifiedNameLike | null,
    _continuationData: ContinuationData,
    callback: CallbackT<HistoryReadResult>
) {
    //
    // 6.4.3.3 Read modified functionality
    // Release 1.03 26 OPC Unified Architecture, Part 11
    //
    // When this structure is used for reading Modified Values (isReadModified is set to TRUE), it
    // reads the modified values, StatusCodes, timestamps, modification type, the user identifier,
    // and the timestamp of the modification from the history database for the specified time domain
    // for one or more HistoricalDataNodes. If there are multiple replaced values the Server shall
    // return all of them. The updateType specifies what value is returned in the modification record.
    // If the updateType is INSERT the value is the new value that was inserted. If the updateType
    // is anything else the value is the old value that was changed. See 6.8 HistoryUpdateDetails
    // parameter for details on what updateTypes are available.
    // The purpose of this function is to read values from history that have been Modified. The
    // returnBounds parameter shall be set to FALSE for this case, otherwise the Server returns a
    // BadInvalidArgument StatusCode.
    // The domain of the request is defined by startTime, endTime, and numValuesPerNode; at least
    // two of these shall be specified. If endTime is less than startTime, or endTime and
    // numValuesPerNode alone are specified, then the data shall be returned in reverse order with
    // the later data coming first. If all three are specified then the call shall return up to
    // numValuesPerNode results going from StartTime to EndTime, in either ascending or
    // descending order depending on the relative values of StartTime and EndTime. If more than
    // numValuesPerNode values exist within that time range for a given Node then only
    // numValuesPerNode values per Node are returned along with a continuationPoint. When a
    // continuationPoint is returned, a Client wanting the next numValuesPerNode values should call
    // ReadRaw again with the continuationPoint set. If numValuesPerNode is 0 then all of the
    // values in the range are returned. If the Server cannot return all modified values for a given
    // timestamp in a single response then it shall return modified values with the same timestamp
    // in subsequent calls.
    // If the request takes a long time to process then the Server can return partial results with a
    // ContinuationPoint. This might be done if the request is going to take more time than the Client
    // timeout hint. It may take longer than the Client timeout hint to retrieve any results. In this case
    // the Server may return zero results with a ContinuationPoint that allows the Server to resume
    // the calculation on the next Client HistoryRead call.
    // If a value has been modified multiple times then all values for the time are returned. This
    // means that a timestamp can appear in the array more than once. The order of the returned
    // values with the same timestamp should be from the most recent to oldest modification
    // timestamp, if startTime is less than or equal to endTime. If endTime is less than startTime,
    // then the order of the returned values will be from the oldest modification timestamp to the
    // most recent. It is Server dependent whether multiple modifications are kept or only the most
    // recent.
    // A Server does not have to create a modification record for data when it is first added to the
    // historical collection. If it does then it shall set the ExtraData bit and the Client can read the
    // modification record using a ReadModified call. If the data is subsequently modified the Server
    // shall create a second modification record which is returned along with the original
    // modification record whenever a Client uses the ReadModified call if the Server supports
    // multiple modification records per timestamp.
    // If the requested TimestampsToReturn is not supported for a Node then the operation shall
    // return the BadTimestampNotSupported StatusCode.

    // todo : provide correct implementation
    const result = new HistoryReadResult({
        historyData: new HistoryData({ dataValues: [] }),
        statusCode: StatusCodes.BadUnexpectedError
    });
    return callback(null, result);
}

function _historyReadRawAsync(
    this: UAVariableImpl,
    historyReadRawModifiedDetails: ReadRawModifiedDetails,
    maxNumberToExtract: number,
    isReversed: boolean,
    reverseDataValue: boolean,
    callback: CallbackT<DataValue[]>
) {
    assert(typeof callback === "function");
    if (this.historyStore) {
        readRawFromHistoryStore(this, historyReadRawModifiedDetails, maxNumberToExtract, isReversed, reverseDataValue, callback);
        return;
    }
    if (!this.varHistorian) {
        return callback(new Error("this variable has no HistoricalDataConfiguration"));
    }
    this.varHistorian.extractDataValues(historyReadRawModifiedDetails, maxNumberToExtract, isReversed, reverseDataValue, callback);
}

/**
 * Compute a single Bounding Value for the raw-read time domain (OPC 10000-11 6.5.3.2).
 *
 * `before` and `after` are the nearest raw values immediately before and after
 * `boundaryTime` (either may come from outside the requested [startTime, endTime] window).
 * Per 3.1.2 BoundingValues, when neither is missing the Server "determines" a value
 * associated with the boundary time itself, built from that neighbouring data; this
 * function follows the same rule the HistoricalDataConfiguration already uses for the
 * Interpolative Aggregate (Part 13): a sloped linear interpolation, or a held value when
 * the node is configured as Stepped or the value is not numeric.
 *
 * When one side is missing there is nothing to determine the value from, so the result
 * is Bad_BoundNotFound with a null value at the boundary time, as required by 6.5.3.2.
 */
function _computeBoundingValue(
    node: UAVariableImpl,
    before: DataValue | null,
    after: DataValue | null,
    boundaryTime: Date
): DataValue {
    if (!before || !after || !before.sourceTimestamp || !after.sourceTimestamp) {
        return new DataValue({
            sourceTimestamp: boundaryTime,
            statusCode: StatusCodes.BadBoundNotFound,
            value: { dataType: DataType.Null }
        });
    }

    const stepped = node.$historicalDataConfiguration?.stepped?.readValue()?.value?.value === true;
    const beforeValue = before.value?.value;
    const afterValue = after.value?.value;
    if (stepped || typeof beforeValue !== "number" || typeof afterValue !== "number") {
        // stepped display, or a value that cannot be placed on a slope: hold the value that
        // was in effect at the boundary time (the sample immediately preceding it).
        return new DataValue({
            sourceTimestamp: boundaryTime,
            statusCode: StatusCode.makeStatusCode(before.statusCode, "HistorianInterpolated"),
            value: before.value
        });
    }

    const t0 = before.sourceTimestamp.getTime();
    const t1 = after.sourceTimestamp.getTime();
    const t = boundaryTime.getTime();
    const coef1 = (t - t0) / (t1 - t0);
    const coef2 = (t1 - t) / (t1 - t0);
    const value = before.value.clone();
    value.value = coef2 * beforeValue + coef1 * afterValue;
    return new DataValue({
        sourceTimestamp: boundaryTime,
        statusCode: StatusCode.makeStatusCode(before.statusCode, "HistorianInterpolated"),
        value
    });
}

/**
 * Add the start and end Bounding Values to a raw-read result when returnBounds is set
 * (OPC 10000-11 6.5.3.2 and 4.6). Only called when both startTime and endTime were
 * specified: the single-sided requests (only startTime, or only endTime) are read to the
 * edge of the online archive rather than a bounded window, so there is no second boundary
 * to compute a bound against, and are left unbounded here.
 *
 * `dataValues` is in the order the client will receive it (already reversed when
 * `reverseDataValue` is set); this function restores chronological order to reason about
 * "first" and "last", then re-applies the same order on the way out.
 */
async function _addBoundingValues(
    node: UAVariableImpl,
    details: ReadRawModifiedDetails,
    dataValues: DataValue[],
    reverseDataValue: boolean,
    finders: BoundFinders | null
): Promise<DataValue[]> {
    const startTime = details.startTime as Date;
    const endTime = details.endTime as Date;

    // the bound finders come from the history store when there is one, else from the legacy historian
    const findBefore = finders?.findBefore ?? (async () => null);
    const findAfter = finders?.findAfter ?? (async () => null);
    const boundNotSupported = (boundaryTime: Date): DataValue =>
        new DataValue({
            sourceTimestamp: boundaryTime,
            statusCode: StatusCodes.BadBoundNotSupported,
            value: { dataType: DataType.Null }
        });
    const supportsBounds = !!finders;

    const ascending = reverseDataValue ? dataValues.slice().reverse() : dataValues.slice();

    if (startTime.getTime() === endTime.getTime()) {
        // a request for a single instant: the value at that instant, if any, is already
        // part of dataValues, so there is at most one bound to add.
        if (ascending.length === 0) {
            const bound = supportsBounds
                ? _computeBoundingValue(node, await findBefore(startTime), await findAfter(startTime), startTime)
                : boundNotSupported(startTime);
            ascending.push(bound);
        }
        return reverseDataValue ? ascending.reverse() : ascending;
    }

    const result: DataValue[] = [];

    const hasExactStart = ascending.length > 0 && ascending[0].sourceTimestamp?.getTime() === startTime.getTime();
    if (!hasExactStart) {
        const bound = supportsBounds
            ? _computeBoundingValue(
                  node,
                  await findBefore(startTime),
                  ascending.length > 0 ? ascending[0] : await findAfter(startTime),
                  startTime
              )
            : boundNotSupported(startTime);
        result.push(bound);
    }

    result.push(...ascending);

    const hasExactEnd = ascending.length > 0 && ascending[ascending.length - 1].sourceTimestamp?.getTime() === endTime.getTime();
    if (!hasExactEnd) {
        const bound = supportsBounds
            ? _computeBoundingValue(
                  node,
                  ascending.length > 0 ? ascending[ascending.length - 1] : await findBefore(endTime),
                  await findAfter(endTime),
                  endTime
              )
            : boundNotSupported(endTime);
        result.push(bound);
    }

    return reverseDataValue ? result.reverse() : result;
}

function _historyReadRaw(
    this: UAVariable,
    context: ISessionContext,
    historyReadRawModifiedDetails: ReadRawModifiedDetails,
    _indexRange: NumericRange | null,
    _dataEncoding: QualifiedNameLike | null,
    continuationData: ContinuationData,
    callback: CallbackT<HistoryReadResult>
): void {
    assert(historyReadRawModifiedDetails instanceof ReadRawModifiedDetails);

    // 6.4.3.2 Read raw functionality
    //
    // When this structure is used for reading Raw Values (isReadModified is set to FALSE), it reads
    // the values, qualities, and timestamps from the history database for the specified time domain
    // for one or more HistoricalDataNodes.
    //
    // This parameter is intended for use by a Client that wants the actual data saved within the historian.
    //
    // The actual data may be compressed or may be all raw data collected for the item depending on the
    // historian and the storage rules invoked when the item values were saved.
    //
    // When returnBounds is TRUE, the Bounding Values for the time domain are returned. The optional Bounding
    // Values are provided to allow the Client to interpolate values for the start and end times when trending
    // the actual data on a display.
    //
    // The time domain of the request is defined by startTime, endTime, and numValuesPerNode;
    // at least two of these shall be specified.
    //
    // If endTime is less than startTime, or endTime and numValuesPerNode alone are specified
    // then the data will be returned in reverse order, with later data coming first as if time
    // were flowing backward.
    //
    // If all three are specified then the call shall return up to numValuesPerNode results going from
    // startTime to endTime, in either ascending or descending order depending on the relative values
    // of startTime and endTime.
    //
    // If numValuesPerNode is 0, then all the values in the range are returned.
    //
    // A default value of DateTime.MinValue (see Part 6) is used to indicate when startTime or
    // endTime is not specified.
    //
    // It is specifically allowed for the startTime and the endTime to be identical.
    // This allows the Client to request just one value.
    // When the startTime and endTime are identical then time is presumed to be flowing forward.
    // It is specifically not allowed for the Server to return a Bad_InvalidArgument StatusCode
    // if the requested time domain is outside of the Server's range. Such a case shall be treated
    // as an interval in which no data exists.
    //
    // If a startTime, endTime and numValuesPerNode are all provided and if more than
    // numValuesPerNode values exist within that time range for a given Node then only
    // numValuesPerNode values per Node are returned along with a continuationPoint.
    //
    // When a continuationPoint is returned, a Client wanting the next numValuesPerNode values
    // should call ReadRaw again with the continuationPoint set.
    //
    // If the request takes a long time to process then the Server can return partial results with a
    // ContinuationPoint. This might be done if the request is going to take more time than the Client
    // timeout hint. It may take longer than the Client timeout hint to retrieve any results.
    // In this case the Server may return zero results with a ContinuationPoint that allows the
    // Server to resume the calculation on the next Client HistoryRead call.
    //
    // If Bounding Values are requested and a non-zero numValuesPerNode was specified then any
    // Bounding Values returned are included in the numValuesPerNode count.
    //
    // If numValuesPerNode is 1 then only the start bound is returned (the end bound if the reverse
    // order is needed).
    //
    // If numValuesPerNode is 2 then the start bound and the first data point are
    // returned (the end bound if reverse order is needed).
    //
    // When Bounding Values are requested and no bounding value is found then the corresponding
    // StatusCode entry will be set to Bad_BoundNotFound, a timestamp equal to the start or end time
    // as appropriate, and a value of null.
    // How far back or forward to look in history for Bounding Values is Server dependent.
    //
    // For an interval in which no data exists, if Bounding Values are not requested, then the
    // corresponding StatusCode shall be Good_NoData. If Bounding Values are requested and one
    // or both exist, then the result code returned is Success and the bounding value(s) are
    // returned.
    //
    // For cases where there are multiple values for a given timestamp, all but the most recent are
    // considered to be Modified values and the Server shall return the most recent value. If the
    // Server returns a value which hides other values at a timestamp then it shall set the ExtraData
    // bit in the StatusCode associated with that value. If the Server contains additional information
    // regarding a value then the ExtraData bit shall also be set. It indicates that ModifiedValues are
    // available for retrieval, see 6.4.3.3.
    //
    // If the requested TimestampsToReturn is not supported for a Node, the operation shall return
    // the Bad_TimestampNotSupported StatusCode.

    const session = context.session;

    /* c8 ignore start */
    if (!session) {
        throw new Error("Internal Error: context.session not defined");
    }
    /* c8 ignore stop */

    // the historian can answer after the session is closed, and a closed session has no
    // continuationPointManager any more: keep the one of the request (issue #1241)
    const continuationPointManager = session.continuationPointManager;

    /* c8 ignore start */
    if (!continuationPointManager) {
        throw new Error("Internal Error: context.session.continuationPointManager not defined");
    }
    /* c8 ignore stop */

    // a history store pages with cursors: the remaining values stay in the store,
    // the session only keeps the cursor (see historyReadRawViaStore)
    const store = (this as UAVariableImpl).historyStore;
    if (store) {
        historyReadRawViaStore.call(
            this as UAVariableImpl,
            session,
            store,
            historyReadRawModifiedDetails,
            continuationData,
            callback
        );
        return;
    }

    // a continuation point from a previous call resumes where it stopped
    if (continuationData.continuationPoint) {
        const cnt = continuationPointManager.getNextHistoryReadRaw(
            historyReadRawModifiedDetails.numValuesPerNode,
            continuationData
        );
        callback(
            null,
            new HistoryReadResult({
                continuationPoint: cnt.continuationPoint,
                historyData: new HistoryData({ dataValues: cnt.values }),
                statusCode: cnt.statusCode
            })
        );
        return;
    }

    const direction = computeRawReadDirection(historyReadRawModifiedDetails);
    if (typeof direction === "object" && "statusCode" in direction) {
        // invalid time domain request (see computeRawReadDirection)
        callback(null, new HistoryReadResult({ statusCode: direction.statusCode }));
        return;
    }

    (this as UAVariableImpl)._historyReadRawAsync(
        historyReadRawModifiedDetails,
        direction.maxNumberToExtract,
        direction.isReversed,
        direction.reverseDataValue,
        (err: Error | null, dataValues?: DataValue[]) => {
            if (err || !dataValues) {
                return callback(err);
            }
            historyReadRawFinalize.call(
                this as UAVariableImpl,
                continuationPointManager,
                historyReadRawModifiedDetails,
                dataValues,
                direction.reverseDataValue,
                continuationData,
                callback
            );
        }
    );
}

/**
 * Raw read through a history store, paged by cursor: each call asks the store for at most
 * numValuesPerNode values and, when more remain, registers a cursor continuation point
 * (the remaining values stay in the store instead of being held in the session).
 *
 * Cursor pagination is used only for the plain forward case: both time bounds set,
 * numValuesPerNode > 0, no returnBounds, not reversed. The other shapes keep the legacy
 * behavior (fetch the range, slice in the continuation point manager), so both paths
 * answer identically.
 */
function historyReadRawViaStore(
    this: UAVariableImpl,
    session: NonNullable<ISessionContext["session"]>,
    store: HistoryStore,
    details: ReadRawModifiedDetails,
    continuationData: ContinuationData,
    callback: CallbackT<HistoryReadResult>
): void {
    const cpm = session.continuationPointManager;
    const send = (values: DataValue[], continuationPoint: ContinuationPoint | undefined, statusCode: StatusCode) => {
        callback(
            null,
            new HistoryReadResult({
                continuationPoint,
                historyData: new HistoryData({ dataValues: values }),
                statusCode
            })
        );
    };
    const emptyStatus = () => (details.numValuesPerNode >= 1 ? StatusCodes.GoodNoData : StatusCodes.Good);

    // resume a paged read from its cursor
    if (continuationData.continuationPoint && cpm.getNextHistoryReadRawCursor) {
        const res = cpm.getNextHistoryReadRawCursor(continuationData);
        if (!res.entry) {
            // released (Good) or unknown (BadContinuationPointInvalid)
            send([], undefined, res.statusCode);
            return;
        }
        const entry = res.entry;
        store
            .queryRaw(entry.nodeId, entry.query, entry.cursor)
            .then((page) => {
                const nextCursor = page.hasMore && page.cursor ? page.cursor : undefined;
                cpm.updateHistoryReadRawCursor!(continuationData, nextCursor);
                send(
                    page.values,
                    nextCursor ? (continuationData.continuationPoint ?? undefined) : undefined,
                    page.values.length ? StatusCodes.Good : emptyStatus()
                );
            })
            .catch((err: Error) => callback(err));
        return;
    }

    const direction = computeRawReadDirection(details);
    if (typeof direction === "object" && "statusCode" in direction) {
        callback(null, new HistoryReadResult({ statusCode: direction.statusCode }));
        return;
    }

    const bothBounds = !isMinDate(details.startTime) && !isMinDate(details.endTime);
    const canCursor =
        bothBounds &&
        !details.returnBounds &&
        !direction.reverseDataValue &&
        details.numValuesPerNode > 0 &&
        !!cpm.registerHistoryReadRawCursor;

    const query: RawHistoryQuery = {
        startTime: details.startTime || minDate,
        endTime: details.endTime || minDate,
        limit: canCursor ? details.numValuesPerNode : direction.maxNumberToExtract,
        order: direction.isReversed ? "desc" : "asc",
        isReadModified: details.isReadModified
    };

    store
        .queryRaw(this.nodeId, query)
        .then(async (page) => {
            let values = page.values;
            if (direction.reverseDataValue) {
                values = values.slice().reverse();
            }
            if (details.returnBounds && bothBounds) {
                values = await _addBoundingValues(this, details, values, direction.reverseDataValue, boundFindersFor(this));
            }
            if (canCursor && page.hasMore && page.cursor) {
                const entry: HistoryReadCursorEntry = { nodeId: this.nodeId, query, cursor: page.cursor };
                const reg = cpm.registerHistoryReadRawCursor!(values, entry, continuationData);
                send(reg.values ?? [], reg.continuationPoint, reg.statusCode);
                return;
            }
            send(values, undefined, values.length ? StatusCodes.Good : emptyStatus());
        })
        .catch((err: Error) => callback(err));
}

/**
 * works out how many values to extract and in which order, from the time domain of the request.
 * Answers a StatusCode instead when the request is invalid (no startTime, or endTime with
 * numValuesPerNode = 0).
 */
function computeRawReadDirection(historyReadRawModifiedDetails: ReadRawModifiedDetails):
    | {
          maxNumberToExtract: number;
          isReversed: boolean;
          reverseDataValue: boolean;
      }
    | { statusCode: StatusCode } {
    const { startTime, endTime, numValuesPerNode } = historyReadRawModifiedDetails;
    // todo add special treatment for when startTime > endTime
    // ( in this case series must be return in reverse order )

    if (isMinDate(endTime)) {
        // end time is not specified
        if (isMinDate(startTime)) {
            // end start and start time are not specified, this is invalid
            return { statusCode: StatusCodes.BadHistoryOperationUnsupported }; // should be an error
        }
        return { maxNumberToExtract: numValuesPerNode, isReversed: false, reverseDataValue: false };
    }
    if (isMinDate(startTime)) {
        // start time is not specified, end time is specified
        if (numValuesPerNode === 0) {
            // when start time is not specified and end time is specified,
            // numValuesPerNode shall be greater than 0
            return { statusCode: StatusCodes.BadHistoryOperationUnsupported }; // should be an error
        }
        return { maxNumberToExtract: numValuesPerNode, isReversed: true, reverseDataValue: false };
    }
    // start time and end time are both specified
    let reverseDataValue = false;
    if ((endTime?.getTime() || 0) < (startTime?.getTime() || 0)) {
        reverseDataValue = true;
        const tmp = historyReadRawModifiedDetails.endTime;
        historyReadRawModifiedDetails.endTime = historyReadRawModifiedDetails.startTime;
        historyReadRawModifiedDetails.startTime = tmp;
    }
    return { maxNumberToExtract: 0, isReversed: false, reverseDataValue };
}

/** adds the bounding values when the request asks for them, then registers the continuation point and answers */
function historyReadRawFinalize(
    this: UAVariableImpl,
    continuationPointManager: NonNullable<ISessionContext["session"]>["continuationPointManager"],
    historyReadRawModifiedDetails: ReadRawModifiedDetails,
    dataValues: DataValue[],
    reverseDataValue: boolean,
    continuationData: ContinuationData,
    callback: CallbackT<HistoryReadResult>
): void {
    const send = (values: DataValue[]) => {
        const cnt = continuationPointManager.registerHistoryReadRaw(
            historyReadRawModifiedDetails.numValuesPerNode,
            values,
            continuationData
        );
        callback(
            null,
            new HistoryReadResult({
                continuationPoint: cnt.continuationPoint,
                historyData: new HistoryData({ dataValues: cnt.values }),
                statusCode: cnt.statusCode
            })
        );
    };

    // Bounding Values (6.4.3.2 / 6.5.3.2): only meaningful when the request has both
    // ends of a time domain to bound. See _addBoundingValues for why the single-sided
    // requests (only startTime, or only endTime) are left unbounded.
    if (
        historyReadRawModifiedDetails.returnBounds &&
        !isMinDate(historyReadRawModifiedDetails.startTime) &&
        !isMinDate(historyReadRawModifiedDetails.endTime)
    ) {
        // the bound finders come from the history store when there is one, else from the legacy historian
        _addBoundingValues(this, historyReadRawModifiedDetails, dataValues, reverseDataValue, boundFindersFor(this))
            .then(send)
            .catch((err: Error) => callback(err));
        return;
    }
    send(dataValues);
}

function _historyReadRawModify(
    this: UAVariable,
    context: ISessionContext,
    historyReadRawModifiedDetails: ReadRawModifiedDetails,
    indexRange: NumericRange | null,
    dataEncoding: QualifiedNameLike | null,
    continuationData: ContinuationData,
    callback: CallbackT<HistoryReadResult>
) {
    const node = this as UAVariableImpl;

    assert(historyReadRawModifiedDetails instanceof ReadRawModifiedDetails);

    if (!historyReadRawModifiedDetails.isReadModified) {
        return node._historyReadRaw(context, historyReadRawModifiedDetails, indexRange, dataEncoding, continuationData, callback);
    } else {
        return node._historyReadModify(
            context,
            historyReadRawModifiedDetails,
            indexRange,
            dataEncoding,
            continuationData,
            callback
        );
    }
}

function _historyRead(
    this: UAVariableImpl,
    context: ISessionContext,
    historyReadDetails: ReadRawModifiedDetails | ReadEventDetails | ReadProcessedDetails | ReadAtTimeDetails,
    indexRange: NumericRange | null,
    dataEncoding: QualifiedNameLike | null,
    continuationData: ContinuationData,
    callback: CallbackT<HistoryReadResult>
) {
    // AccessRestrictions are enforced in UAVariableImpl.historyRead(), before the historian is
    // dispatched, so every historian is covered.
    if (!this.canUserReadHistory(context)) {
        const result = new HistoryReadResult({
            statusCode: StatusCodes.BadUserAccessDenied
        });
        callback(null, result);
        return;
    }

    assert(typeof callback === "function");
    if (historyReadDetails instanceof ReadRawModifiedDetails) {
        // note: only ReadRawModifiedDetails supported at this time
        return this._historyReadRawModify(context, historyReadDetails, indexRange, dataEncoding, continuationData, callback);
    } else if (historyReadDetails instanceof ReadEventDetails) {
        // The ReadEventDetails structure is used to read the Events from the history database for the
        // specified time domain for one or more HistoricalEventNodes. The Events are filtered based on
        // the filter structure provided. This filter includes the EventFields that are to be returned. For a
        // complete description of filter refer to Part 4.
        // The startTime and endTime are used to filter on the Time field for Events.
        // The time domain of the request is defined by startTime, endTime, and numValuesPerNode; at
        // least two of these shall be specified. If endTime is less than startTime, or endTime and
        // numValuesPerNode alone are specified then the data will be returned in reverse order with
        // later/newer data provided first as if time were flowing backward. If all three are specified then
        // the call shall return up to numValuesPerNode results going from startTime to endTime, in
        // either ascending or descending order depending on the relative values of startTime and
        // endTime. If numValuesPerNode is 0 then all of the values in the range are returned. The
        // default value is used to indicate when startTime, endTime or numValuesPerNode are not
        // specified.
        // It is specifically allowed for the startTime and the endTime to be identical. This allows the
        // Client to request the Event at a single instance in time. When the startTime and endTime are
        // identical then time is presumed to be flowing forward. If no data exists at the time specified
        // then the Server shall return the Good_NoData StatusCode.
        // If a startTime, endTime and numValuesPerNode are all provided, and if more than
        // numValuesPerNode Events exist within that time range for a given Node, then only
        // numValuesPerNode Events per Node are returned along with a ContinuationPoint. When a
        // ContinuationPoint is returned, a Client wanting the next numValuesPerNode values should
        // call HistoryRead again with the continuationPoint set.
        // If the request takes a long time to process then the Server can return partial results with a
        // ContinuationPoint. This might be done if the request is going to take more time than the Client
        // timeout hint. It may take longer than the Client timeout hint to retrieve any results. In this case
        // the Server may return zero results with a ContinuationPoint that allows the Server to resume
        // the calculation on the next Client HistoryRead call.
        // For an interval in which no data exists, the corresponding StatusCode shall be Good_NoData.
        // The filter parameter is used to determine which historical Events and their corresponding
        // fields are returned. It is possible that the fields of an EventType are available for real time
        // updating, but not available from the historian. In this case a StatusCode value will be returned
        // for any Event field that cannot be returned. The value of the StatusCode shall be
        // Bad_NoData.
        // If the requested TimestampsToReturn is not supported for a Node then the operation shall
        // return the Bad_TimestampNotSupported StatusCode. When reading Events this only applies
        // to Event fields that are of type DataValue.

        // todo provide correct implementation
        const result = new HistoryReadResult({
            historyData: new HistoryData({ dataValues: [] }),
            statusCode: StatusCodes.BadHistoryOperationUnsupported
        });
        return callback(null, result);
    } else if (historyReadDetails instanceof ReadProcessedDetails) {
        // aggregate push-down: when the history store computes this aggregate natively
        // (e.g. time_bucket on TimescaleDB), delegate instead of reading raw values
        const store = this.historyStore;
        const agg = historyReadDetails.aggregateType?.[0];
        if (
            store?.queryProcessed &&
            agg &&
            store.supportedAggregates?.(this.nodeId)?.some((id) => id.toString() === agg.toString())
        ) {
            const cursor = continuationData.continuationPoint?.toString("utf-8");
            store
                .queryProcessed(this.nodeId, historyReadDetails, cursor)
                .then((page) => {
                    callback(
                        null,
                        new HistoryReadResult({
                            continuationPoint: page.cursor ? Buffer.from(page.cursor, "utf-8") : undefined,
                            historyData: new HistoryData({ dataValues: page.values }),
                            statusCode: StatusCodes.Good
                        })
                    );
                })
                .catch((err: Error) => callback(err));
            return;
        }
        const addressSpace = this.addressSpace as AddressSpacePrivate;
        if (!addressSpace._readProcessedDetails) {
            const result = new HistoryReadResult({
                historyData: new HistoryData({}),
                statusCode: StatusCodes.BadHistoryOperationUnsupported
            });
            return callback(null, result);
        } else {
            return addressSpace._readProcessedDetails(
                this,
                context,
                historyReadDetails,
                indexRange,
                dataEncoding,
                continuationData,
                callback
            );
        }
    } else if (historyReadDetails instanceof ReadAtTimeDetails) {
        // Release 1.03 28 OPC Unified Architecture, Part 11
        // The ReadAtTimeDetails structure reads the values and qualities from the history database for
        // the specified timestamps for one or more HistoricalDataNodes. This function is intended to
        // provide values to correlate with other values with a known timestamp. For example, a Client
        // may need to read the values of sensors when lab samples were collected.
        // The order of the values and qualities returned shall match the order of the timestamps
        // supplied in the request.
        // When no value exists for a specified timestamp, a value shall be Interpolated from the
        // surrounding values to represent the value at the specified timestamp. The interpolation will
        // follow the same rules as the standard Interpolated Aggregate as outlined in Part 13.
        // If the useSimpleBounds flag is True and Interpolation is required then simple bounding values
        // will be used to calculate the data value. If useSimpleBounds is False and Interpolation is
        // required then interpolated bounding values will be used to calculate the data value. See
        // Part 13 for the definition of simple bounding values and interpolated bounding values.
        // If a value is found for the specified timestamp, then the Server will set the StatusCode
        // InfoBits to be Raw. If the value is Interpolated from the surrounding values, then the Server
        // will set the StatusCode InfoBits to be Interpolated.
        // If the read request is taking a long time to calculate then the Server may return zero results
        // with a ContinuationPoint that allows the Server to resume the calculation on the next Client
        // HistoryRead call.
        // If the requested TimestampsToReturn is not supported for a Node, then the operation shall
        // return the Bad_TimestampNotSupported StatusCode.

        // todo provide correct implementation
        const result = new HistoryReadResult({
            historyData: new HistoryData({ dataValues: [] }),
            statusCode: StatusCodes.BadHistoryOperationUnsupported
        });
        return callback(null, result);
    } else {
        const result = new HistoryReadResult({
            historyData: new HistoryData({ dataValues: [] }),
            statusCode: StatusCodes.BadHistoryOperationUnsupported
        });
        return callback(null, result);
    }
}

function onValueChange(this: UAVariableImpl, newDataValue: DataValue): void {
    this._historyPush.call(this, newDataValue);
}

/**
 */
export function AddressSpace_installHistoricalDataNode(
    this: IAddressSpace,
    node: UAVariableImpl,
    options?: IVariableHistorianOptions
): void {
    // install the default historian on first use. This used to read and write the static of
    // the stub AddressSpace declared in the type surface, which is not the class consumers
    // reach through the package entry: assigning AddressSpace.historizerFactory had no effect
    // on what actually ran.
    historizerFactoryHolder.factory = historizerFactoryHolder.factory || {
        create(node1: UAVariable, options1: IVariableHistorianOptions) {
            return new VariableHistorian(node1, options1);
        }
    };

    assert(node.nodeClass === NodeClass.Variable);
    const historianOptions: IVariableHistorianOptions = options || Object.create(null);

    const addressSpace = node.addressSpace;

    // when a history store (outbound port) is installed, this variable reads and writes its
    // history through it instead of the default in-memory historian
    const store = historianOptions.store ?? getHistoryStore(addressSpace);
    if (store) {
        node.historyStore = store;
    }

    // install specific history behavior
    node._historyRead = _historyRead;
    node._historyPush = _historyPush;

    node._historyReadRawModify = _historyReadRawModify;
    node._historyReadModify = _historyReadModify;
    node._historyReadRaw = _historyReadRaw;
    node._historyReadRawAsync = _historyReadRawAsync;

    node.varHistorian = historianOptions.historian || historizerFactoryHolder.factory.create(node, historianOptions);

    const historicalDataConfigurationType = addressSpace.findObjectType("HistoricalDataConfigurationType");
    if (!historicalDataConfigurationType) {
        throw new Error("cannot find HistoricalDataConfigurationType");
    }
    node.historizing = true;

    node.accessLevel = node.accessLevel | AccessLevelFlag.CurrentRead | AccessLevelFlag.HistoryRead;
    if (node.userAccessLevel !== undefined) {
        node.userAccessLevel = node.userAccessLevel | AccessLevelFlag.CurrentRead | AccessLevelFlag.HistoryRead;
    }

    const optionals = ["Stepped", "Definition", "MaxTimeInterval", "MinTimeInterval", "StartOfArchive", "StartOfOnlineArchive"];

    // Note from spec : If a HistoricalDataNode has configuration defined then one
    //                    instance shall have a BrowseName of ‘HA Configuration’
    const historicalDataConfiguration = historicalDataConfigurationType.instantiate({
        browseName: { name: "HA Configuration", namespaceIndex: 0 },
        optionals
    }) as UAHistoricalDataConfiguration;

    // All Historical Configuration Objects shall be referenced using the HasHistoricalConfiguration ReferenceType.
    node.addReference({
        isForward: true,
        nodeId: historicalDataConfiguration.nodeId,
        referenceType: "HasHistoricalConfiguration"
    });

    //  The Stepped Variable specifies whether the historical data was collected in such a manner
    //  that it should be displayed as SlopedInterpolation (sloped line between points) or as
    //  SteppedInterpolation (vertically-connected horizontal lines between points) when raw data is
    //  examined. This Property also effects how some Aggregates are calculated. A value of True
    //  indicates the stepped interpolation mode. A value of False indicates SlopedInterpolation
    //  mode. The default value is False.
    historicalDataConfiguration.stepped.setValueFromSource({ dataType: "Boolean", value: false });

    // The MaxTimeInterval Variable specifies the maximum interval between data points in the
    // history repository regardless of their value change (see Part 3 for definition of Duration).
    historicalDataConfiguration.maxTimeInterval?.setValueFromSource({ dataType: "Duration", value: 10 * 1000 });

    // The MinTimeInterval Variable specifies the minimum interval between data points in the
    // history repository regardless of their value change
    historicalDataConfiguration.minTimeInterval?.setValueFromSource({ dataType: "Duration", value: 0.1 * 1000 });

    // The StartOfArchive Variable specifies the date before which there is no data in the archive
    //  either online or offline.

    // The StartOfOnlineArchive Variable specifies the date of the earliest data in the online archive.
    const startOfOnlineArchive = new Date();
    historicalDataConfiguration.startOfOnlineArchive?.setValueFromSource({
        dataType: DataType.DateTime,
        value: startOfOnlineArchive
    });

    // TreatUncertainAsBad
    // The TreatUncertainAsBad Variable indicates how the Server treats data returned with a
    //    StatusCode severity Uncertain with respect to Aggregate calculations. A value of True indicates
    // the Server considers the severity equivalent to Bad, a value of False indicates the Server
    // considers the severity equivalent to Good, unless the Aggregate definition says otherwise. The
    // default value is True. Note that the value is still treated as Uncertain when the StatusCode for
    // the result is calculated.
    historicalDataConfiguration.aggregateConfiguration.treatUncertainAsBad.setValueFromSource({
        dataType: "Boolean",
        value: true
    });

    // The PercentDataBad Variable indicates the minimum percentage of Bad data in a given interval required for the
    // StatusCode for the given interval for processed data request to be set to Bad.
    // (Uncertain is treated as defined above.) Refer to 5.4.3 for details on using this Variable when assigning
    // StatusCodes. For details on which Aggregates use the PercentDataBad Variable, see
    // the definition of each Aggregate. The default value is 100.
    historicalDataConfiguration.aggregateConfiguration.percentDataBad.setValueFromSource({
        dataType: "Byte",
        value: 100
    });

    // The PercentDataGood Variable indicates the minimum percentage of Good data in a given
    // interval required for the StatusCode for the given interval for the processed data requests to be
    // set to Good. Refer to 5.4.3 for details on using this Variable when assigning StatusCodes. For
    // details on which Aggregates use the PercentDataGood Variable, see the definition of each
    // Aggregate. The default value is 100.
    historicalDataConfiguration.aggregateConfiguration.percentDataGood.setValueFromSource({
        dataType: "Byte",
        value: 100
    });

    //
    // The PercentDataGood and PercentDataBad shall follow the following relationship
    // PercentDataGood ≥ (100 – PercentDataBad). If they are equal the result of the
    // PercentDataGood calculation is used. If the values entered for PercentDataGood and
    //
    // PercentDataBad do not result in a valid calculation (e.g. Bad = 80; Good = 0) the result will
    // have a StatusCode of Bad_AggregateInvalidInputs The StatusCode
    //
    // Bad_AggregateInvalidInputs will be returned if the value of PercentDataGood or
    // PercentDataBad exceed 100.

    node.$historicalDataConfiguration = historicalDataConfiguration;

    const dataValue = node.readValue();
    if (
        dataValue.statusCode.isNot(StatusCodes.BadWaitingForInitialData) &&
        dataValue.statusCode.isNot(StatusCodes.UncertainInitialValue)
    ) {
        onValueChange.call(node, dataValue);
    }
    node.on("value_changed", onValueChange);

    // update the index of historizing nodes in the addressSpace
    node.addressSpace.historizingNodes = node.addressSpace.historizingNodes || new Set();
    node.addressSpace.historizingNodes.add(node);

    node.addressSpace.onHistorizingNodeAdded?.(node);
}

// ---------------------------------------------------------------- Variables that are not node objects

/**
 * what HistoryRead needs of a Variable that is not a node object (a node of the compact address
 * space): the historian that holds its values, and the session's right to read them
 */
export interface IHistoryReadTarget {
    nodeId: NodeId;
    browseName: QualifiedName;
    /** the in-memory historian, when no `historyStore` is used */
    varHistorian?: IVariableHistorian;
    /** when set, HistoryRead goes through this store instead of `varHistorian` */
    historyStore?: HistoryStore;
    canUserReadHistory(context: ISessionContext): boolean;
}

/**
 * HistoryRead on such a Variable, with the logic of the node objects (raw and modified values,
 * values at a time, continuation points). Processed values (aggregates) answer
 * BadHistoryOperationUnsupported: they are computed on the node objects.
 */
export function historyReadThrough(
    target: IHistoryReadTarget,
    context: ISessionContext,
    historyReadDetails: ReadRawModifiedDetails | ReadEventDetails | ReadProcessedDetails | ReadAtTimeDetails,
    indexRange: NumericRange | null,
    dataEncoding: QualifiedNameLike | null,
    continuationData: ContinuationData
): Promise<HistoryReadResult> {
    // the members the functions of the node objects read through `this`
    const node = {
        nodeId: target.nodeId,
        browseName: target.browseName,
        varHistorian: target.varHistorian,
        historyStore: target.historyStore,
        historizing: true,
        canUserReadHistory: (c: ISessionContext) => target.canUserReadHistory(c),
        addressSpace: undefined,
        $historicalDataConfiguration: undefined,
        _historyReadRaw,
        _historyReadRawAsync,
        _historyReadModify,
        _historyReadRawModify
    } as unknown as UAVariableImpl;
    return new Promise<HistoryReadResult>((resolve, reject) => {
        _historyRead.call(node, context, historyReadDetails, indexRange, dataEncoding, continuationData, (err, result) => {
            if (err || !result) reject(err ?? new Error("historyReadThrough: no result"));
            else resolve(result);
        });
    });
}

/** the historian a Variable that is not a node object gets by default: its last values in memory */
export function createDetachedHistorian(
    variable: { nodeId: NodeId; browseName: QualifiedName },
    options: IVariableHistorianOptions = {}
): IVariableHistorian {
    // the archive dates of a node object's HistoricalDataConfiguration: such a Variable has none
    const node = {
        nodeId: variable.nodeId,
        browseName: variable.browseName,
        _update_startOfOnlineArchive: () => undefined
    } as unknown as UAVariable;
    return new VariableHistorian(node, options);
}

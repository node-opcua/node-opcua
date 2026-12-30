/**
 * @module node-opcua-server
 */

import { randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import chalk from "chalk";
import {
    type AddressSpace,
    type BaseNode,
    type IEventData,
    makeAttributeEventName,
    SessionContext,
    type UAVariable
} from "node-opcua-address-space";
import type {
    ConditionRefreshScope,
    IConditionRefreshScopeHolder,
    ISessionContext,
    UAMethod,
    UAObject
} from "node-opcua-address-space-base";
import { assert } from "node-opcua-assert";
import type { DateTime, UInt32 } from "node-opcua-basic-types";
import { AttributeIds, NodeClass, type QualifiedNameOptions } from "node-opcua-data-model";
import {
    apply_timestamps,
    apply_timestamps_into,
    coerceTimestampsToReturn,
    DataValue,
    extractRange,
    sameDataValue
} from "node-opcua-data-value";
import type { PreciseClock } from "node-opcua-date-time";
import { checkDebugFlag, make_debugLog, make_errorLog, make_warningLog } from "node-opcua-debug";
import type { ExtensionObject } from "node-opcua-extension-object";
import type { NodeId } from "node-opcua-nodeid";
import { type NumericalRange0, NumericRange } from "node-opcua-numeric-range";
import { ObjectRegistry } from "node-opcua-object-registry";
import { EventFilter, extractEventFields } from "node-opcua-service-filter";
import { ReadValueId, type TimestampsToReturn } from "node-opcua-service-read";
import {
    DataChangeFilter,
    DataChangeTrigger,
    DeadbandType,
    isOutsideDeadbandAbsolute,
    isOutsideDeadbandNone,
    isOutsideDeadbandPercent,
    MonitoredItemModifyResult,
    MonitoredItemNotification,
    MonitoringMode,
    MonitoringParameters,
    type PseudoRange
} from "node-opcua-service-subscription";
import { type CallbackT, coerceStatusCode, extraStatusCodeBits, StatusCode, StatusCodes } from "node-opcua-status-code";
import {
    EventFieldList,
    type MonitoringFilter,
    type ReadValueIdOptions,
    type SimpleAttributeOperand,
    type SubscriptionDiagnosticsDataType
} from "node-opcua-types";
import { DataType, sameVariant, Variant } from "node-opcua-variant";
import { canReceiveEvent } from "./audit_event_permissions.js";
import { isRefreshBracketEvent } from "./condition_refresh_bracket.js";
import { analyzeEventFilterResult, hasValidSelectClause } from "./event_filter_result.js";
import { checkWhereClauseOnAdressSpace as checkWhereClauseOnAddressSpace } from "./filter/check_where_clause_on_address_space.js";
import {
    overflowEventFieldValue,
    overflowMessage,
    overflowSeverity,
    overflowSourceName,
    serverObjectNodeId
} from "./filter/overflow_event_fields.js";
import type { CompactMonitorableNode, MonitorableNode } from "./monitorable_node.js";
import { appendToTimer, removeFromTimer } from "./node_sampler.js";
import type { SamplingFunc } from "./sampling_func.js";
import type { MonitoredItemBase } from "./server_subscription.js";
import { validateFilter } from "./validate_filter.js";
import { attributeForSession, type ValueReadOwner, valueForSession } from "./value_for_session.js";

const errorLog = make_errorLog("monitored_item");

export type QueueItem = MonitoredItemNotification | EventFieldList;

const defaultItemToMonitor: ReadValueIdOptions = new ReadValueId({
    attributeId: AttributeIds.Value,
    indexRange: undefined
});

const debugLog = make_debugLog("monitored_item");
const doDebug = checkDebugFlag("monitored_item");
const doDebug2 = doDebug && false;
const warningLog = make_warningLog("monitored_item");

/**
 * @param samplingInterval the requested sampling interval
 * @param node_minimumSamplingInterval the MinimumSamplingInterval attribute of the monitored Variable (0 = exception-based)
 * @param minSupportedSampleRate the MinSupportedSampleRate the server advertises in ServerCapabilities
 */
function _adjust_sampling_interval(
    samplingInterval: number,
    node_minimumSamplingInterval: number,
    minSupportedSampleRate: number
): number {
    assert(typeof node_minimumSamplingInterval === "number", "expecting a number");

    if (samplingInterval === 0) {
        // OPC 10000-4 5.12.1.2: 0 asks for the fastest practical rate, and the revised value is
        // never below the MinSupportedSampleRate the server advertises (CTT Monitor Basic 038).
        // A Variable whose MinimumSamplingInterval is 0 is still served exception-based, without a
        // sampling timer (see MonitoredItem#isExceptionBased): the revised interval is then the
        // window over which value changes are coalesced, the bound on how stale a reported value
        // can be. Only a server that advertises 0 answers 0, and then delivers every change.
        if (node_minimumSamplingInterval === 0) {
            return minSupportedSampleRate;
        }
        return Math.max(MonitoredItem.minimumSamplingInterval, node_minimumSamplingInterval);
    }
    if (!(samplingInterval > 0)) {
        // A non-finite or non-positive requested interval is revised to a usable default
        // (OPC 10000-4 5.12.1.2). This also covers NaN, for which every comparison is false.
        samplingInterval = MonitoredItem.defaultSamplingInterval;
    }
    samplingInterval = Math.max(samplingInterval, MonitoredItem.minimumSamplingInterval);
    samplingInterval = Math.min(samplingInterval, MonitoredItem.maximumSamplingInterval);
    samplingInterval =
        node_minimumSamplingInterval === 0 ? samplingInterval : Math.max(samplingInterval, node_minimumSamplingInterval);

    return samplingInterval;
}

const maxQueueSize = 5000;

// OPC 10000-4 v1.05.07 §7.21 MonitoringParameters / queueSize gives 0, 1 and MaxUInt32 a different meaning on an
// *event* monitored item than on a data one: there they are not sizes but questions about the Server's
// own Event buffer - 0 asks for its default Event queue size, 1 for the minimum it requires, MaxUInt32
// for the maximum it supports, and a value in between is honoured as asked (a value outside is bounded).
// Answering an event item the way a data item is answered (0 or 1 => 1) leaves it holding a single Event,
// so any two Events raised inside one publishing cycle overwrite each other and the older one is lost
// with nothing to show for it. That is how session audit Events went missing (FEAT-65): a client that
// asks for queueSize 1, meaning "tell me your minimum", is told 1 and then silently loses every Event
// but the last of each cycle.
const minimumEventQueueSize = 100;
const defaultEventQueueSize = 1000;

/**
 * The fields of an EventQueueOverflowEventType Event for the select clauses of an item, for a node that has no
 * address space here: only the fields of BaseEventType are known, the others are Null (as for any Event without them).
 */
function overflowEventFieldsWithoutAddressSpace(selectClauses: SimpleAttributeOperand[]): Variant[] {
    const now = new Date();
    const eventId = randomBytes(16);
    return selectClauses.map((clause) => {
        const path = clause.browsePath ?? [];
        const name = path.length === 1 && path[0].namespaceIndex === 0 ? path[0].name : null;
        if (clause.attributeId !== AttributeIds.Value || !name) {
            return new Variant();
        }
        return overflowEventFieldValue(name, eventId, now) ?? new Variant();
    });
}

function _adjust_event_queue_size(queueSize: number): number {
    if (queueSize === 0) {
        return defaultEventQueueSize;
    }
    if (queueSize === 1) {
        return minimumEventQueueSize;
    }
    // MaxUInt32 (and anything above the maximum) lands on maxQueueSize through this bound.
    return Math.min(Math.max(queueSize, minimumEventQueueSize), maxQueueSize);
}

function _adjust_queue_size(queueSize: number, isEventMonitoredItem: boolean): number {
    if (isEventMonitoredItem) {
        return _adjust_event_queue_size(queueSize);
    }
    queueSize = Math.min(queueSize, maxQueueSize);
    queueSize = Math.max(1, queueSize);
    return queueSize;
}

function _validate_parameters(monitoringParameters: MonitoringParameters) {
    // xx assert(options instanceof MonitoringParameters);
    assert(Object.hasOwn(monitoringParameters, "clientHandle"));
    assert(Object.hasOwn(monitoringParameters, "samplingInterval"));
    assert(Number.isFinite(monitoringParameters.clientHandle));
    // samplingInterval is a client-supplied Double: a non-finite value is revised by
    // _adjust_sampling_interval below, not asserted here (OPC 10000-4 5.12.1.2).
    assert(typeof monitoringParameters.discardOldest === "boolean");
    assert(Number.isFinite(monitoringParameters.queueSize));
    assert(monitoringParameters.queueSize >= 0);
}

function statusCodeHasChanged(newDataValue: DataValue, oldDataValue: DataValue): boolean {
    assert(newDataValue instanceof DataValue);
    assert(oldDataValue instanceof DataValue);
    return newDataValue.statusCode.value !== oldDataValue.statusCode.value;
}

function valueHasChanged(
    this: MonitoredItem,
    newDataValue: DataValue,
    oldDataValue: DataValue,
    deadbandType: DeadbandType,
    deadbandValue: number
): boolean {
    assert(newDataValue instanceof DataValue);
    assert(oldDataValue instanceof DataValue);
    switch (deadbandType) {
        case DeadbandType.None:
            assert(newDataValue.value instanceof Variant);
            assert(newDataValue.value instanceof Variant);
            // No Deadband calculation should be applied.
            return isOutsideDeadbandNone(oldDataValue.value, newDataValue.value);
        case DeadbandType.Absolute:
            // AbsoluteDeadband
            return isOutsideDeadbandAbsolute(oldDataValue.value, newDataValue.value, deadbandValue);
        case DeadbandType.Percent: {
            // Percent_2    PercentDeadband (This type is specified in Part 8).
            // The range of the deadbandValue is from 0.0 to 100.0 Percent (validateFilter refuses any other value).

            // DeadbandType = PercentDeadband
            // For this type of deadband the deadbandValue is defined as the percentage of the EURange. That is,
            // it applies only to AnalogItems with an EURange Property that defines the typical value range for the
            // item. This range shall be multiplied with the deadbandValue and then compared to the actual value change
            // to determine the need for a data change notification. The following pseudo code shows how the deadband
            // is calculated:
            //      DataChange if (absolute value of (last cached value - current value) >
            //                                          (deadbandValue/100.0) * ((high-low) of EURange)))
            //
            // StatusCode BadDeadbandFilterInvalid (see Table 27).
            // If the Value of the MonitoredItem is an array, then the deadband calculation logic shall be applied to
            // each element of the array. If an element that requires a DataChange is found, then no further
            // deadband checking is necessary and the entire array shall be returned.
            if (this.node === null) {
                throw new Error("valueHasChanged: expecting a valid address_space object here to get access the the EURange");
            }

            const euRangeNode = this.node.getChildByName("EURange") as UAVariable;
            if (euRangeNode && euRangeNode.nodeClass === NodeClass.Variable) {
                // double,double
                const rangeVariant = euRangeNode.readValue().value;
                return isOutsideDeadbandPercent(
                    oldDataValue.value,
                    newDataValue.value,
                    deadbandValue,
                    rangeVariant?.value as PseudoRange | null
                );
            } else {
                errorLog("EURange is not of type Variable");
            }
            return true;
        }
        default:
            // validateFilter refuses any other deadband type
            return isOutsideDeadbandNone(oldDataValue.value, newDataValue.value);
    }
}

function dateHasChanged(t1: DateTime, t2: DateTime): boolean {
    if (!t1 || !t2) {
        // one of them is null/undefined: a change only if the other one is set
        return !!t1 !== !!t2;
    }
    return (t1 as Date).getTime() !== (t2 as Date).getTime();
}

function apply_dataChange_filter(this: MonitoredItem, newDataValue: DataValue, oldDataValue: DataValue): boolean {
    /* c8 ignore start */
    if (!this.filter || !(this.filter instanceof DataChangeFilter)) {
        throw new Error("Internal Error");
    }
    /* c8 ignore stop */

    const trigger = this.filter.trigger;
    /* c8 ignore start */
    if (doDebug) {
        try {
            debugLog("filter pass ?", DataChangeTrigger[trigger], this.oldDataValue?.toString(), newDataValue.toString());
            if (
                trigger === DataChangeTrigger.Status ||
                trigger === DataChangeTrigger.StatusValue ||
                trigger === DataChangeTrigger.StatusValueTimestamp
            ) {
                debugLog("statusCodeHasChanged ", statusCodeHasChanged(newDataValue, oldDataValue));
            }
            if (trigger === DataChangeTrigger.StatusValue || trigger === DataChangeTrigger.StatusValueTimestamp) {
                debugLog(
                    "valueHasChanged ",
                    valueHasChanged.call(this, newDataValue, oldDataValue, this.filter?.deadbandType, this.filter?.deadbandValue)
                );
            }
            if (trigger === DataChangeTrigger.StatusValueTimestamp) {
                debugLog("dateHasChanged ", dateHasChanged(newDataValue.sourceTimestamp, oldDataValue.sourceTimestamp));
            }
        } catch (err) {
            warningLog(err);
        }
    }
    /* c8 ignore stop */
    switch (trigger) {
        case DataChangeTrigger.Status: {
            //
            //              Status
            //              Report a notification ONLY if the StatusCode associated with
            //              the value changes. See Table 166 for StatusCodes defined in
            //              this standard. Part 8 specifies additional StatusCodes that are
            //              valid in particular for device data.
            return statusCodeHasChanged(newDataValue, oldDataValue);
        }
        case DataChangeTrigger.StatusValue: {
            //              filtering value changes.
            //              change. The Deadband filter can be used in addition for
            //              Report a notification if either the StatusCode or the value
            //              StatusValue
            //              This is the default setting if no filter is set.
            return (
                statusCodeHasChanged(newDataValue, oldDataValue) ||
                valueHasChanged.call(this, newDataValue, oldDataValue, this.filter.deadbandType, this.filter.deadbandValue)
            );
        }
        default: {
            // StatusValueTimestamp
            //              Report a notification if either StatusCode, value or the
            //              SourceTimestamp change.
            //
            //              If a Deadband filter is specified,this trigger has the same behavior as STATUS_VALUE_1.
            //
            //              If the DataChangeFilter is not applied to the monitored item, STATUS_VALUE_1
            //              is the default reporting behavior
            //              (validateFilter refuses a trigger that is none of the three)
            // OPC 10000-4 (1.05) 7.22.2, DataChangeTrigger STATUS_VALUE_TIMESTAMP_2:
            //   "If a Deadband filter is specified, this trigger has the same behaviour as STATUS_VALUE_1."
            // So the SourceTimestamp is only a trigger when no Deadband is in effect.
            const deadbandInEffect = this.filter.deadbandType !== DeadbandType.None;
            return (
                (!deadbandInEffect && dateHasChanged(newDataValue.sourceTimestamp, oldDataValue.sourceTimestamp)) ||
                statusCodeHasChanged(newDataValue, oldDataValue) ||
                valueHasChanged.call(this, newDataValue, oldDataValue, this.filter.deadbandType, this.filter.deadbandValue)
            );
        }
    }
}

const s = (a: unknown) => JSON.stringify(a, null, "  ");

interface IDataValueWithSafeGuardTag {
    _$monitoredItem?: string;
}
interface IMonitoredItemWithSafeGuard {
    _$safeGuard?: string;
}

function safeGuardRegister(monitoredItem: MonitoredItem) {
    (monitoredItem.oldDataValue as unknown as IDataValueWithSafeGuardTag)._$monitoredItem = monitoredItem.node?.nodeId?.toString();
    (monitoredItem as unknown as IMonitoredItemWithSafeGuard)._$safeGuard = s(monitoredItem.oldDataValue);
}
function safeGuardVerify(monitoredItem: MonitoredItem) {
    const monitoredItemEx = monitoredItem as unknown as IMonitoredItemWithSafeGuard;
    if (monitoredItemEx._$safeGuard) {
        const verif = s(monitoredItem.oldDataValue || "");
        if (verif !== monitoredItemEx._$safeGuard) {
            errorLog(verif, monitoredItemEx._$safeGuard);
            throw new Error("Internal error: DataValue has been altered !!!");
        }
    }
}
function apply_filter(this: MonitoredItem, newDataValue: DataValue) {
    if (this.oldDataValue === badDataUnavailable) {
        return true; // keep
    }

    /* c8 ignore next */
    doDebug && safeGuardVerify(this);

    if (this.filter instanceof DataChangeFilter) {
        return apply_dataChange_filter.call(this, newDataValue, this.oldDataValue);
    } else {
        // if filter not set, by default report changes to Status or Value only
        if (newDataValue.statusCode.value !== this.oldDataValue.statusCode.value) {
            return true; // Keep because statusCode has changed ...
        }
        return !sameVariant(newDataValue.value, this.oldDataValue.value);
    }
}

function setSemanticChangeBit(notification: QueueItem | DataValue): void {
    if (notification instanceof MonitoredItemNotification) {
        notification.value.statusCode = StatusCode.makeStatusCode(
            notification.value.statusCode || StatusCodes.Good,
            "SemanticChanged"
        );
    } else if (notification instanceof DataValue) {
        notification.statusCode = StatusCode.makeStatusCode(notification.statusCode || StatusCodes.Good, "SemanticChanged");
    }
}

const useCommonTimer = true;

export interface MonitoredItemOptions extends MonitoringParameters {
    monitoringMode: MonitoringMode;
    /**
     * the monitoredItem Id assigned by the server to this monitoredItem.
     */
    monitoredItemId: number;
    itemToMonitor?: ReadValueIdOptions;
    timestampsToReturn?: TimestampsToReturn;
    /**
     * the MinSupportedSampleRate the server advertises: the floor of the revised sampling
     * interval when 0 is requested. Defaults to MonitoredItem.minimumSamplingInterval.
     */
    minSupportedSampleRate?: number;

    // MonitoringParameters
    filter: ExtensionObject | null;
    /**
     * if discardOldest === true, older items are removed from the queue when queue overflows
     */
    discardOldest: boolean;
    /**
     * the size of the queue.
     */
    queueSize: number;
    /**
     * the monitored item sampling interval ..
     */
    samplingInterval: number;
    /**
     * the client handle
     */
    clientHandle: number;
}

export interface BaseNode2 extends EventEmitter {
    nodeId: NodeId;
    browseName: QualifiedNameOptions;
    nodeClass: NodeClass;
    dataType: NodeId;
    addressSpace: AddressSpace;

    readAttribute(context: SessionContext | null, attributeId: AttributeIds): DataValue;
}

export interface IServerSession2 {
    sessionContext: ISessionContext;
}

export interface ISubscription {
    readonly id?: number;
    $session?: IServerSession2;
    subscriptionDiagnostics: SubscriptionDiagnosticsDataType;
    getMonitoredItem(monitoredItemId: number): MonitoredItem | null;
    // ServerCapabilities filter limits (OPC UA Part 5), used to validate EventFilters on modify
    readonly maxWhereClauseParameters?: number;
    readonly maxSelectClauseParameters?: number;
}

function _isSourceNewerThan(a: DataValue, b?: DataValue): boolean {
    if (!b) {
        return true;
    }
    const at = a.sourceTimestamp?.getTime() || 0;
    const bt = b.sourceTimestamp?.getTime() || 0;

    if (at === bt) {
        return a.sourcePicoseconds > b.sourcePicoseconds;
    }
    return at > bt;
}

const badDataUnavailable = new DataValue({ statusCode: StatusCodes.BadDataUnavailable }); // unset initially
/**
 * a server side monitored item
 *
 * - Once created, the MonitoredItem will raised an "samplingEvent" event every "samplingInterval" millisecond
 *   until {{#crossLink "MonitoredItem/terminate:method"}}{{/crossLink}} is called.
 *
 * - It is up to the  event receiver to call {{#crossLink "MonitoredItem/recordValue:method"}}{{/crossLink}}.
 *
 */
export class MonitoredItem extends EventEmitter implements MonitoredItemBase {
    public get node(): MonitorableNode | null {
        return this._node;
    }

    public set node(_someNode: UAVariable | UAObject | UAMethod | null) {
        throw new Error("Unexpected way to set node");
    }

    public static registry = new ObjectRegistry();
    public static minimumSamplingInterval = 50; // 50 ms as a minimum sampling interval
    public static defaultSamplingInterval = 1500; // 1500 ms as a default sampling interval
    public static maximumSamplingInterval = 1000 * 60 * 60; // 1 hour !

    public samplingInterval = -1;
    public monitoredItemId: number;
    public overflow: boolean;
    public oldDataValue: DataValue;

    #monitoringMode: MonitoringMode = MonitoringMode.Invalid;

    public get monitoringMode() {
        return this.#monitoringMode;
    }

    public timestampsToReturn: TimestampsToReturn;
    // attributeId is always populated by the time a MonitoredItem is constructed (see _validate_parameters
    // and the OPC UA spec: it is mandatory on a ReadValueId used to create a MonitoredItem)
    public itemToMonitor: ReadValueIdOptions & { attributeId: AttributeIds };
    public filter: MonitoringFilter | null;
    public discardOldest = true;
    public queueSize = 0;
    public clientHandle: UInt32;
    public $subscription?: ISubscription;
    public _samplingId?: NodeJS.Timeout | string;
    public samplingFunc: SamplingFunc | null = null;

    private _node: MonitorableNode | null;
    public queue: QueueItem[];
    private _overflowEvent: EventFieldList | null = null;
    private _semantic_version: number;
    private _is_sampling = false;
    private _onSampled?: (err: Error | null, dataValue?: DataValue) => void;
    /**
     * counts the times the values the item read were dropped (forgetValues): a read that started before
     * answers for a channel the item no longer reads for, and is dropped when it answers
     */
    private _readGeneration = 0;
    /** the generation of the sample in flight (sampling is not re-entrant: one at a time) */
    private _sampleGeneration = 0;
    private _holdSample = false;
    private _heldSample?: DataValue;
    private _on_opcua_event_received_callback: ((eventData: IEventData) => void) | null = null;
    private _eventErrorReported = false;
    /** the message of the last error logged by {@link _record_outside_service} */
    private _recordErrorReported?: string;
    // what stops the events of a node that filters them itself (subscribeEvents)
    private _unsubscribeEvents: (() => void) | null = null;
    private _attribute_changed_callback: ((dataValue: DataValue, indexRange?: NumericRange | null) => void) | null = null;
    private _value_changed_callback: ((dataValue: DataValue, indexRange?: NumericRange | null) => void) | null = null;
    private _semantic_changed_callback: (() => void) | null = null;
    private _on_node_disposed_listener: (() => void) | null;
    private _linkedItems?: number[];
    private _triggeredNotifications?: QueueItem[];

    private readonly _minSupportedSampleRate: number;
    /**
     * true when the Value is delivered on change (value_changed listener, no sampling timer):
     * 0 was requested on a Variable whose MinimumSamplingInterval is 0.
     */
    private _exceptionBased = false;
    /**
     * the coalescing window of an exception-based item: while it is open, further changes are
     * folded into _pendingDataValue and the latest one is recorded when the window ends.
     */
    private _coalesceTimer: NodeJS.Timeout | null = null;
    private _pendingDataValue: DataValue | null = null;

    constructor(options: MonitoredItemOptions) {
        super();

        assert(Object.hasOwn(options, "monitoredItemId"));
        assert(!options.monitoringMode, "use setMonitoring mode explicitly to activate the monitored item");

        options.itemToMonitor = options.itemToMonitor || defaultItemToMonitor;
        // _set_parameters reads the attributeId: an item on a non-Value attribute keeps a requested 0
        this.itemToMonitor = options.itemToMonitor as ReadValueIdOptions & { attributeId: AttributeIds };

        this._minSupportedSampleRate = options.minSupportedSampleRate ?? MonitoredItem.minimumSamplingInterval;
        this._samplingId = undefined;
        // the clientHandle is a client-supplied IntegerId: at creation every UInt32 value is kept
        // as given (OPC 10000-4 7.21).
        this.clientHandle = options.clientHandle;
        this.filter = null;
        this._set_parameters(options);

        this.monitoredItemId = options.monitoredItemId; // ( known as serverHandle)

        this.queue = [];
        this.overflow = false;

        this.oldDataValue = badDataUnavailable;

        // user has to call setMonitoringMode
        this.#monitoringMode = MonitoringMode.Invalid;

        this.timestampsToReturn = coerceTimestampsToReturn(options.timestampsToReturn);

        this._node = null;
        this._semantic_version = 0;

        /* c8 ignore start */
        if (doDebug) {
            debugLog("Monitoring ", options.itemToMonitor.toString());
        }
        /* c8 ignore stop */

        this._on_node_disposed_listener = null;

        MonitoredItem.registry.register(this);
    }

    public setNode(node: MonitorableNode): void {
        assert(!this.node || this.node === node, "node already set");
        this._node = node;
        this._semantic_version = "semantic_version" in node ? node.semantic_version : 0;
        // note: dispose() always removes this listener before nulling this._node, so _node is
        // guaranteed non-null whenever the "dispose" event actually reaches this callback
        this._on_node_disposed_listener = () => {
            if (!this._node) {
                throw new Error("MonitoredItem#_on_node_disposed_listener: expecting a valid node");
            }
            this._on_node_disposed(this._node as unknown as BaseNode);
        };
        (this._node as unknown as EventEmitter).on("dispose", this._on_node_disposed_listener);
    }

    public setMonitoringMode(monitoringMode: MonitoringMode): StatusCode {
        if (monitoringMode === MonitoringMode.Invalid) {
            return StatusCodes.BadInvalidArgument;
        }
        if (monitoringMode === this.monitoringMode) {
            // Already in that mode: the request is satisfied, so the operation is
            // Good. OPC 10000-4 5.12.4 lists Good and Bad_MonitoredItemIdInvalid as
            // the *operation* results of SetMonitoringMode; Bad_NothingToDo is a
            // *service* result, for a request carrying no monitoredItemIds at all.
            // Returning it per item made an idempotent set fail: CTT Monitor Basic
            // 020 sets an already disabled item to Disabled and requires Good.
            return StatusCodes.Good;
        }
        const old_monitoringMode = this.monitoringMode;

        if (monitoringMode === MonitoringMode.Disabled) {
            this.#monitoringMode = monitoringMode;
            this._stop_sampling();
            // OPCUA 1.03 part 4 : $5.12.4
            // setting the mode to DISABLED causes all queued Notifications to be deleted
            this._empty_queue();
        } else if (monitoringMode === MonitoringMode.Sampling || monitoringMode === MonitoringMode.Reporting) {
            this.#monitoringMode = monitoringMode;

            // OPCUA 1.03 part 4 : $5.12.1.3
            // When a MonitoredItem is enabled (i.e. when the MonitoringMode is changed from DISABLED to
            // SAMPLING or REPORTING) or it is created in the enabled state, the Server shall report the first
            // sample as soon as possible and the time of this sample becomes the starting point for the next
            // sampling interval.
            const recordInitialValue =
                old_monitoringMode === MonitoringMode.Invalid || old_monitoringMode === MonitoringMode.Disabled;
            const _installEventHandler = old_monitoringMode === MonitoringMode.Invalid;
            this._start_sampling(recordInitialValue);
        } else {
            return StatusCodes.BadInternalError;
        }

        return StatusCodes.Good;
    }

    /*
     * Terminate the  MonitoredItem.
     * This will stop the internal sampling timer.
     */
    public terminate(): void {
        this._stop_sampling();
    }

    public dispose(): void {
        /* c8 ignore start */
        if (doDebug) {
            debugLog("DISPOSING MONITORED ITEM", this._node?.nodeId.toString());
        }
        /* c8 ignore stop */

        this._stop_sampling();

        MonitoredItem.registry.unregister(this);

        if (this._on_node_disposed_listener) {
            (this._node as BaseNode).removeListener("dispose", this._on_node_disposed_listener);
            this._on_node_disposed_listener = null;
        }

        // x assert(this._samplingId === null,"Sampling Id must be null");
        this.oldDataValue = badDataUnavailable;
        this.queue = [];
        this.itemToMonitor = null as unknown as ReadValueIdOptions & { attributeId: AttributeIds };
        this.filter = null;
        this.monitoredItemId = 0;
        this._node = null;
        this._semantic_version = 0;

        this.$subscription = undefined;

        this.removeAllListeners();

        assert(!this._samplingId);
        assert(!this._coalesceTimer);
        assert(!this._value_changed_callback);
        assert(!this._semantic_changed_callback);
        assert(!this._attribute_changed_callback);
        assert(!this._on_opcua_event_received_callback);
        this._on_opcua_event_received_callback = null;
        this._attribute_changed_callback = null;
        this._semantic_changed_callback = null;
        this._on_opcua_event_received_callback = null;
    }

    public get isSampling(): boolean {
        return (
            !!this._samplingId ||
            typeof this._value_changed_callback === "function" ||
            typeof this._attribute_changed_callback === "function"
        );
    }

    /**
     * true when the Value attribute is delivered on change rather than sampled by a timer:
     * the client requested a samplingInterval of 0 on a Variable whose MinimumSamplingInterval
     * is 0. The revised samplingInterval is then the coalescing window (0 = every change).
     */
    public get isExceptionBased(): boolean {
        return this._exceptionBased;
    }

    public toJSON(): Record<string, string | number | undefined> {
        return {
            nodeId: this.node?.nodeId.toString(),
            samplingInterval: this.samplingInterval,
            monitoredItemId: this.monitoredItemId
        };
    }

    public toString(): string {
        let str = "";
        str += `monitored item nodeId : ${this.node?.nodeId.toString()} \n`;
        str += `    sampling interval : ${this.samplingInterval} \n`;
        str += `    monitoredItemId   : ${this.monitoredItemId} \n`;
        return str;
    }

    public [Symbol.for("nodejs.util.inspect.custom")](): string {
        return this.toString();
    }
    /**
     * @param dataValue       the whole dataValue
     * @param skipChangeTest  indicates whether recordValue should  not check that dataValue is really
     *                                  different from previous one, ( by checking timestamps but also variant value)
     * @private
     *
     * Notes:
     *  - recordValue can only be called within timer event
     *  - for performance reason, dataValue may be a shared value with the underlying node,
     *    therefore recordValue must clone the dataValue to make sure it retains a snapshot
     *    of the contain at the time recordValue was called.
     *
     * return true if the value has been recorded, false if not.
     *
     * Value will not be recorded :
     *   * if the range do not overlap
     *   * is !skipChangeTest and value is equal to previous value
     *
     */
    public recordValue(dataValue: DataValue, skipChangeTest?: boolean, indexRange?: NumericRange): boolean {
        if (!this.itemToMonitor) {
            // we must have a valid itemToMonitor(have this monitoredItem been disposed already ?)
            /* c8 ignore next */
            doDebug && debugLog("recordValue => Rejected", this.node?.browseName.toString(), " because no itemToMonitor");
            return false;
        }

        if (dataValue === this.oldDataValue) {
            errorLog("recordValue expects different dataValue to be provided");
        }
        doDebug && assert(!dataValue.value || dataValue.value.isValid(), "expecting a valid variant value");

        const hasSemanticChanged =
            this.node && ("semantic_version" in this.node ? this.node.semantic_version : 0) !== this._semantic_version;

        if (!hasSemanticChanged && indexRange && this.itemToMonitor.indexRange) {
            // we just ignore changes that do not fall within our range
            // ( unless semantic bit has changed )
            if (!NumericRange.overlap(indexRange as NumericalRange0, this.itemToMonitor.indexRange as NumericalRange0)) {
                /* c8 ignore next */
                doDebug && debugLog("recordValue => Rejected", this.node?.browseName.toString(), " because no range not overlap");
                return false; // no overlap !
            }
        }

        // extract the range that we are interested with
        // without an index range there is nothing to extract: _enqueue_value keeps its own copy,
        // so the only branch that writes into dataValue (the SemanticChanged bit) copies it first
        const indexRangeToExtract = this.itemToMonitor.indexRange;
        const hasIndexRange = !!indexRangeToExtract && !indexRangeToExtract.isEmpty();
        if (hasIndexRange) {
            dataValue = extractRange(dataValue, indexRangeToExtract);
        }

        /* c8 ignore start */
        if (doDebug2) {
            /* c8 ignore next */
            doDebug &&
                debugLog(
                    "MonitoredItem#recordValue",
                    this.node?.nodeId.toString(),
                    this.node?.browseName.toString(),
                    " has Changed = ",
                    !sameDataValue(dataValue, this.oldDataValue),
                    "skipChangeTest = ",
                    skipChangeTest,
                    "hasSemanticChanged = ",
                    hasSemanticChanged
                );
        }
        /* c8 ignore stop */

        // if semantic has changed, value need to be enqueued regardless of other assumptions
        if (hasSemanticChanged) {
            /* c8 ignore next */
            doDebug && debugLog("_enqueue_value => because hasSemanticChanged");
            if (!hasIndexRange) {
                dataValue = dataValue.clone();
            }
            setSemanticChangeBit(dataValue);
            this._semantic_version = (this.node as UAVariable).semantic_version;
            this._enqueue_value(dataValue);
            /* c8 ignore next */
            doDebug && debugLog("recordValue => OK ", this.node?.browseName.toString(), " because hasSemanticChanged");
            return true;
        }

        const useIndexRange = hasIndexRange;

        if (!skipChangeTest) {
            const hasChanged = !sameDataValue(dataValue, this.oldDataValue);
            if (!hasChanged) {
                /* c8 ignore start */
                doDebug2 &&
                    debugLog(
                        "recordValue => Rejected ",
                        this.node?.browseName.toString(),
                        " because !skipChangeTest && sameDataValue"
                    );
                /* c8 ignore stop */
                return false;
            }
        }

        if (!skipChangeTest && !apply_filter.call(this, dataValue)) {
            /* c8 ignore start */
            if (doDebug) {
                debugLog("recordValue => Rejected ", this.node?.browseName.toString(), " because apply_filter");
                debugLog("current Value =>", this.oldDataValue?.toString());
                debugLog("proposed Value =>", dataValue?.toString());
                debugLog("proposed Value =>", dataValue === this.oldDataValue, dataValue.value === this.oldDataValue?.value);
            }
            /* c8 ignore stop */
            return false;
        }

        if (useIndexRange) {
            // when an indexRange is provided , make sure that no record happens unless
            // extracted variant in the selected range  has really changed.

            /* c8 ignore start */
            if (doDebug) {
                debugLog("Current : ", this.oldDataValue?.toString());
                debugLog("New : ", dataValue.toString());
                debugLog("indexRange=", indexRange);
            }
            /* c8 ignore stop */

            if (this.oldDataValue !== badDataUnavailable && sameVariant(dataValue.value, this.oldDataValue.value)) {
                /* c8 ignore start */
                doDebug &&
                    debugLog("recordValue => Rejected ", this.node?.browseName.toString(), " because useIndexRange && sameVariant");
                /* c8 ignore stop */
                return false;
            }
        }

        // processTriggerItems
        this.triggerLinkedItems();

        // store last value
        this._enqueue_value(dataValue);
        /* c8 ignore next */
        doDebug && debugLog("recordValue => OK ", this.node?.browseName.toString());
        return true;
    }

    /** the items this one triggers (SetTriggering) */
    public get linkedItems(): readonly number[] {
        return this._linkedItems ?? [];
    }

    public hasLinkItem(linkedMonitoredItemId: number): boolean {
        if (!this._linkedItems) {
            return false;
        }
        return this._linkedItems.indexOf(linkedMonitoredItemId) > 0;
    }
    public addLinkItem(linkedMonitoredItemId: number): StatusCode {
        if (linkedMonitoredItemId === this.monitoredItemId) {
            return StatusCodes.BadMonitoredItemIdInvalid;
        }
        this._linkedItems = this._linkedItems || [];
        if (this.hasLinkItem(linkedMonitoredItemId)) {
            return StatusCodes.BadMonitoredItemIdInvalid; // nothing to do
        }
        this._linkedItems.push(linkedMonitoredItemId);
        return StatusCodes.Good;
    }
    public removeLinkItem(linkedMonitoredItemId: number): StatusCode {
        if (!this._linkedItems || linkedMonitoredItemId === this.monitoredItemId) {
            return StatusCodes.BadMonitoredItemIdInvalid;
        }
        const index = this._linkedItems.indexOf(linkedMonitoredItemId);
        if (index === -1) {
            return StatusCodes.BadMonitoredItemIdInvalid;
        }
        this._linkedItems.splice(index, 1);
        return StatusCodes.Good;
    }
    /**
     * @private
     */
    private triggerLinkedItems() {
        if (!this.$subscription || !this._linkedItems) {
            return;
        }
        // see https://reference.opcfoundation.org/v104/Core/docs/Part4/5.12.1/#5.12.1.6
        for (const linkItem of this._linkedItems) {
            const linkedMonitoredItem = this.$subscription.getMonitoredItem(linkItem);
            if (!linkedMonitoredItem) {
                // monitoredItem may have been deleted
                continue;
            }
            if (linkedMonitoredItem.monitoringMode === MonitoringMode.Disabled) {
                continue;
            }
            if (linkedMonitoredItem.monitoringMode === MonitoringMode.Reporting) {
                continue;
            }
            assert(linkedMonitoredItem.monitoringMode === MonitoringMode.Sampling);

            /* c8 ignore start */
            if (doDebug) {
                debugLog("triggerLinkedItems => ", this.node?.nodeId.toString(), linkedMonitoredItem.node?.nodeId.toString());
            }
            /* c8 ignore stop */
            linkedMonitoredItem.trigger();
        }
    }

    get hasMonitoredItemNotifications(): boolean {
        return this.queue.length > 0 || (this._triggeredNotifications !== undefined && this._triggeredNotifications.length > 0);
    }

    /**
     * @private
     */
    private trigger() {
        setImmediate(() => {
            this._triggeredNotifications = this._triggeredNotifications || [];
            const notifications = this.extractMonitoredItemNotifications(true);
            this._triggeredNotifications = ([] as QueueItem[]).concat(this._triggeredNotifications, notifications);
        });
    }

    public extractMonitoredItemNotifications(bForce = false): QueueItem[] {
        if (!bForce && this.monitoringMode === MonitoringMode.Sampling && this._triggeredNotifications) {
            const notifications1 = this._triggeredNotifications;
            this._triggeredNotifications = undefined;
            return notifications1;
        }
        if (!bForce && this.monitoringMode !== MonitoringMode.Reporting) {
            return [];
        }
        const notifications = this.queue;
        this._empty_queue();

        // apply semantic changed bit if necessary
        if (notifications.length > 0 && this.node && this._semantic_version < (this.node as UAVariable).semantic_version) {
            const dataValue = notifications[notifications.length - 1];
            setSemanticChangeBit(dataValue);
            assert(this.node.nodeClass === NodeClass.Variable);
            this._semantic_version = (this.node as UAVariable).semantic_version;
        }

        return notifications;
    }

    public modify(
        timestampsToReturn: TimestampsToReturn | null,
        monitoringParameters: MonitoringParameters | null
    ): MonitoredItemModifyResult {
        assert(monitoringParameters instanceof MonitoringParameters);

        const old_samplingInterval = this.samplingInterval;
        const old_exceptionBased = this._exceptionBased;

        const requestedFilter = monitoringParameters?.filter ?? null;
        if (monitoringParameters && !requestedFilter && this.itemToMonitor.attributeId === AttributeIds.EventNotifier) {
            // a modification that gives no filter (a new queueSize, for example) keeps the current EventFilter
            monitoringParameters.filter = this.filter;
        }

        // Validate the new filter before anything is changed: a refused modification leaves the
        // monitored item as it was, with its previous filter and parameters.
        if (monitoringParameters?.filter) {
            if (!this.node) {
                throw new Error("setMonitoringParameters: expecting a valid node");
            }
            const statusCodeFilter = validateFilter(
                monitoringParameters.filter,
                this.itemToMonitor,
                this.node as unknown as BaseNode,
                {
                    maxWhereClauseParameters: this.$subscription?.maxWhereClauseParameters,
                    maxSelectClauseParameters: this.$subscription?.maxSelectClauseParameters
                }
            );
            if (statusCodeFilter.isNot(StatusCodes.Good)) {
                return new MonitoredItemModifyResult({
                    statusCode: statusCodeFilter
                });
            }
        }
        // note : The DataChangeFilter does not have an associated result structure.
        const filterResult =
            requestedFilter instanceof EventFilter
                ? analyzeEventFilterResult(this.node as unknown as BaseNode, requestedFilter)
                : null;
        if (!hasValidSelectClause(filterResult)) {
            return new MonitoredItemModifyResult({
                filterResult,
                statusCode: StatusCodes.BadMonitoredItemFilterInvalid
            });
        }

        this.timestampsToReturn = timestampsToReturn || this.timestampsToReturn;

        if (!monitoringParameters) {
            return new MonitoredItemModifyResult({
                revisedQueueSize: this.queueSize,
                revisedSamplingInterval: this.samplingInterval,
                filterResult: null,
                statusCode: StatusCodes.Good
            });
        }
        if (
            this.itemToMonitor.attributeId === AttributeIds.Value &&
            !old_exceptionBased &&
            monitoringParameters.samplingInterval === 0
        ) {
            // a sampled item stays sampled: 0 asks for the fastest timer, not for on-change delivery
            // (an item on another attribute is never sampled: it keeps the 0 it asked for)
            monitoringParameters.samplingInterval = MonitoredItem.minimumSamplingInterval; // fastest possible
        }

        // spec says: Illegal request values for parameters that can be revised do not generate errors. Instead the
        // server will choose default values and indicate them in the corresponding revised parameter
        this._set_parameters(monitoringParameters);

        this._adjust_queue_to_match_new_queue_size();

        this._adjustSampling(old_samplingInterval, old_exceptionBased);

        return new MonitoredItemModifyResult({
            filterResult,
            revisedQueueSize: this.queueSize,
            revisedSamplingInterval: this.samplingInterval,
            statusCode: StatusCodes.Good
        });
    }

    public async resendInitialValue(): Promise<void> {
        // the first Publish response(s) after the TransferSubscriptions call shall contain the current values of all
        // Monitored Items in the Subscription where the Monitoring Mode is set to Reporting.
        // the first Publish response after the TransferSubscriptions call shall contain only the value changes since
        // the last Publish response was sent.
        // This parameter only applies to MonitoredItems used for monitoring Attribute changes.

        /* c8 ignore next */
        if (!this.node) return;

        const sessionContext = this.getSessionContext() || SessionContext.defaultContext;

        /* c8 ignore next */
        if (!sessionContext) return;

        // the initial values are those of the items that monitor an attribute, not of the event items
        if (this.itemToMonitor.attributeId === AttributeIds.EventNotifier) return;

        // no need to resend if a value is already in the queue
        if (this.queue.length > 0) return;

        // the subscription may now belong to another session, over another channel: the value it last saw,
        // or the current one, goes to it as a Read with its own context would give it
        const lastValue = this.oldDataValue;
        this.oldDataValue = badDataUnavailable;
        const attributeId = this.itemToMonitor.attributeId;
        if (attributeId !== AttributeIds.Value) {
            const emitted = lastValue !== badDataUnavailable ? lastValue : this.node.readAttribute(sessionContext, attributeId);
            this._enqueue_value(attributeForSession(this.node, sessionContext, attributeId, emitted));
            return;
        }
        const node = this.node;
        if (lastValue === badDataUnavailable && (node as ValueReadOwner).emitsSessionValues === true) {
            // a node that reads for the session of its item has no value for this session yet: it reads one
            await new Promise<void>((resolve) => {
                this.__acquireInitialValue(sessionContext, (err, dataValue) => {
                    if (!err && dataValue && this._node !== null && this.itemToMonitor !== null) {
                        this._enqueue_value(dataValue);
                    }
                    resolve();
                });
            });
            return;
        }
        await new Promise<void>((resolve) => {
            valueForSession(
                node as ValueReadOwner,
                sessionContext,
                lastValue !== badDataUnavailable ? lastValue : () => node.readAttribute(sessionContext, attributeId),
                undefined,
                (dataValue) => {
                    this._enqueue_value(dataValue);
                    resolve();
                },
                (generation) => {
                    // an answer of the owner after the item was disposed, or read for a channel it left, is dropped
                    const live = this._node !== null && this.itemToMonitor !== null && generation === this._readGeneration;
                    if (!live) resolve();
                    return live;
                },
                this._readGeneration
            );
        });
    }

    /**
     * @internal the subscription of the item now belongs to another session. A node that reads its values for
     * the session of its item (FrontMonitoredNode) reads them for the new one from now on, and the value the
     * item last saw, read for the old session, is not the one the next value is compared with or sent again.
     */
    public sessionChanged(): void {
        const node = this._node as { sessionChanged?(context: ISessionContext | null): void } | null;
        if (typeof node?.sessionChanged !== "function") return;
        node.sessionChanged(this.getSessionContext());
        this.oldDataValue = badDataUnavailable;
        // a read still on its way was made for the old session: its answer is dropped
        this._readGeneration++;
    }

    /**
     * @internal the item goes on over a channel that protects less than the one its values were read for
     * (Subscription.forgetValuesOfPreviousChannel): the data changes it holds, and the value the next one is
     * compared with, are dropped. Its next value, read in the new session's context, then goes out.
     */
    public forgetValues(): void {
        this.queue = this.queue.filter((notification) => !(notification instanceof MonitoredItemNotification));
        if (this.queue.length === 0) {
            this.overflow = false;
        }
        this._pendingDataValue = null;
        this.oldDataValue = badDataUnavailable;
        this._readGeneration++;
    }

    /**
     * @internal the user of the session changed (ActivateSession with a new identity while the Session was
     * already active): the data changes this item holds, and any read still on its way, were obtained for the
     * previous user and must not be delivered to the new one - a node the new user may not read would leak its
     * value otherwise. Dropped exactly as when the item changes channel (forgetValues); the initial value is
     * resent right after (resendInitialValue), read with the new identity, so a restricted node answers
     * BadUserAccessDenied at once instead of on the next sampling tick.
     */
    public userChanged(): void {
        this.forgetValues();
    }

    private getSessionContext(): ISessionContext | null {
        const session = this._getSession();
        if (!session) {
            // a Subscription whose Session closed without deleting it keeps the context of that Session:
            // its items read for that user, not with the default context, which permits everything
            const owner = (this.$subscription as { $ownerSessionContext?: ISessionContext } | undefined)?.$ownerSessionContext;
            return owner ?? null;
        }
        const sessionContext: ISessionContext = session.sessionContext;
        return sessionContext;
    }
    /**
     * @private
     * @param clock the clock read the sampler shares between the items it samples together (read again when omitted)
     * @param hold  keep a value obtained at once for {@link _record_held_sample} instead of recording it: the
     *              sampler stamps the values of its items with one clock read made once they have all answered
     */
    private _on_sampling_timer(clock?: PreciseClock, hold?: boolean) {
        if (this.monitoringMode === MonitoringMode.Disabled) {
            return;
        }

        // Use default context if session is not available
        const sessionContext = this.getSessionContext() || SessionContext.defaultContext;

        if (!sessionContext) {
            warningLog("MonitoredItem#_on_sampling_timer : ", this.node?.nodeId.toString(), "cannot find session");
            return;
        }
        /* c8 ignore start */
        if (doDebug2) {
            /* c8 ignore next */
            doDebug &&
                debugLog(
                    "MonitoredItem#_on_sampling_timer",
                    this.node ? this.node.nodeId.toString() : "null",
                    " isSampling?=",
                    this._is_sampling
                );
        }
        /* c8 ignore stop */

        if (this._samplingId) {
            assert(this.monitoringMode === MonitoringMode.Sampling || this.monitoringMode === MonitoringMode.Reporting);

            if (this._is_sampling) {
                // previous sampling call is not yet completed..
                // there is nothing we can do about it except waiting until next tick.
                // note : see also issue #156 on github

                // Note: some server returns GoodOverload here
                const _statusCode = StatusCodes.GoodOverload;

                return;
            }
            assert(!this._is_sampling, "sampling func shall not be re-entrant !! fix it");

            /* c8 ignore start */
            if (!this.samplingFunc) {
                throw new Error("internal error : missing samplingFunc");
            }
            /* c8 ignore stop */

            this._is_sampling = true;

            // made once per item, not once per sample: it only refers to the item
            this._onSampled ??= (err: Error | null, newDataValue?: DataValue) => {
                if (!this._samplingId) {
                    // item has been disposed. The monitored item has been disposed while the async sampling func
                    // was taking place ... just ignore this
                    return;
                }
                if (this._sampleGeneration !== this._readGeneration) {
                    // read for a channel the item no longer reads for (forgetValues): dropped
                    this._is_sampling = false;
                    return;
                }
                /* c8 ignore start */
                if (err) {
                    errorLog(" SAMPLING ERROR =>", err);
                } else if (!newDataValue) {
                    errorLog(" SAMPLING ERROR => samplingFunc completed without error but returned no dataValue");
                    /* c8 ignore stop */
                } else if (this._holdSample) {
                    this._heldSample = newDataValue;
                } else {
                    // only record value if source timestamp is newer
                    // xx if (newDataValue && isSourceNewerThan(newDataValue, this.oldDataValue)) {
                    this._on_value_changed(newDataValue);
                    // xx }
                }
                this._is_sampling = false;
            };
            // only a value obtained during this call is held: one that comes later is recorded when it comes
            this._holdSample = hold === true;
            this._sampleGeneration = this._readGeneration;
            this.samplingFunc.call(this, sessionContext, this.oldDataValue, this._onSampled, clock);
            this._holdSample = false;
        } else {
            /* c8 ignore next */
            doDebug && debugLog("_on_sampling_timer call but MonitoredItem has been terminated !!! ");
        }
    }

    /**
     * @internal called by the sampler (node_sampler.ts)
     * records the value held by {@link _on_sampling_timer}. A server timestamp that is the shared clock's (`readAt`,
     * recognised by its Date) was stamped for the sampler: it becomes `answeredAt`, read once the items sampled
     * together had all answered, so it is not earlier than a source timestamp taken while they answered. A server
     * timestamp the value came with is left as it is.
     */
    public _record_held_sample(readAt: PreciseClock, answeredAt: PreciseClock): void {
        const dataValue = this._heldSample;
        if (!dataValue) {
            return;
        }
        this._heldSample = undefined;
        if (!this._samplingId) {
            return; // disposed meanwhile
        }
        if (dataValue.serverTimestamp === readAt.timestamp) {
            dataValue.serverTimestamp = answeredAt.timestamp;
            dataValue.serverPicoseconds = answeredAt.picoseconds;
        }
        this._on_value_changed(dataValue);
    }

    private _stop_sampling() {
        // debugLog("MonitoredItem#_stop_sampling");
        /* c8 ignore start */
        if (!this.node) {
            throw new Error("Internal Error");
        }
        /* c8 ignore stop */
        if (this._on_opcua_event_received_callback) {
            assert(typeof this._on_opcua_event_received_callback === "function");
            (this.node as BaseNode).removeListener("event", this._on_opcua_event_received_callback);
            this._on_opcua_event_received_callback = null;
        }
        if (this._unsubscribeEvents) {
            this._unsubscribeEvents();
            this._unsubscribeEvents = null;
        }

        if (this._attribute_changed_callback) {
            assert(typeof this._attribute_changed_callback === "function");

            const event_name = makeAttributeEventName(this.itemToMonitor.attributeId);
            (this.node as BaseNode).removeListener(event_name, this._attribute_changed_callback);
            this._attribute_changed_callback = null;
        }

        if (this._value_changed_callback) {
            // exception-based data item: we setup a event listener that we need to unwind here
            assert(typeof this._value_changed_callback === "function");
            assert(!this._samplingId);

            (this.node as UAVariable).removeListener("value_changed", this._value_changed_callback);
            this._value_changed_callback = null;
            this._close_coalesce_window();
        }

        if (this._semantic_changed_callback) {
            assert(typeof this._semantic_changed_callback === "function");
            (this.node as UAVariable).removeListener("semantic_changed", this._semantic_changed_callback);
            this._semantic_changed_callback = null;
        }
        if (this._samplingId) {
            this._clear_timer();
        }

        assert(!this._samplingId);
        assert(!this._coalesceTimer);
        assert(!this._value_changed_callback);
        assert(!this._semantic_changed_callback);
        assert(!this._attribute_changed_callback);
        assert(!this._on_opcua_event_received_callback);
    }

    private _on_value_changed(dataValue: DataValue, indexRange?: NumericRange | null) {
        assert(dataValue instanceof DataValue);
        this._record_outside_service(dataValue, false, indexRange ?? undefined);
    }

    /**
     * records a value outside a service call: in a sampling pass, at a change of the node, or in the callback of
     * the first read. No caller handles an error raised there, so the error is logged with the item and the node,
     * and the item continues with the next value. The next sample can give the same error: an error is logged
     * once for each item, and again only when its message changes.
     */
    private _record_outside_service(dataValue: DataValue, skipChangeTest: boolean, indexRange?: NumericRange): void {
        try {
            this.recordValue(dataValue, skipChangeTest, indexRange);
        } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            if (this._recordErrorReported !== message) {
                this._recordErrorReported = message;
                errorLog(
                    `MonitoredItem ${this.monitoredItemId} (node ${this.node?.nodeId.toString()}): cannot record a value:`,
                    err instanceof Error ? (err.stack ?? err.message) : err
                );
            }
        }
    }

    /**
     * the value_changed listener of an exception-based item.
     *
     * At most one notification per revised samplingInterval: the first change after a quiet
     * period is recorded at once and opens a window; changes inside the window are folded, the
     * latest one being recorded when the window ends - what a sampling server would deliver
     * at that instant. The DataChangeFilter and the queue logic are applied by recordValue as
     * usual. This also bounds the cost of a fast writer, which the queue alone did not.
     */
    /**
     * the value_changed listener of an exception-based item. The node emits the change with no session:
     * the session of the item receives what a Read of the Value gives it, as the owner of the node
     * answers (see valueForSession) - the change value when the session may read it, the refusal in its
     * place when it may not.
     */
    private _on_value_changed_exception_based(dataValue: DataValue, indexRange?: NumericRange | null) {
        valueForSession(
            this.node as ValueReadOwner | null,
            this.getSessionContext(),
            dataValue,
            indexRange,
            this._deliverExceptionBased,
            this._valueListening,
            this._readGeneration
        );
    }

    /** made once per item: the change paths run for every change and allocate no closure */
    private readonly _deliverExceptionBased = (dataValue: DataValue, indexRange?: NumericRange | null): void =>
        this._deliver_exception_based(dataValue, indexRange);
    private readonly _recordChange = (dataValue: DataValue, indexRange?: NumericRange | null): void =>
        this._on_value_changed(dataValue, indexRange);
    /** an answer of the owner that comes after the item stopped listening (or turned sampled) is dropped */
    private readonly _valueListening = (generation: number): boolean =>
        this._value_changed_callback !== null && generation === this._readGeneration;
    private readonly _semanticListening = (generation: number): boolean =>
        this._semantic_changed_callback !== null && generation === this._readGeneration;

    /** records a change of an exception-based item, with the coalescing window of its samplingInterval */
    private _deliver_exception_based(dataValue: DataValue, indexRange?: NumericRange | null) {
        if (this.samplingInterval <= 0) {
            // the server advertises MinSupportedSampleRate 0: every change goes out
            this._on_value_changed(dataValue, indexRange);
            return;
        }
        if (!this._coalesceTimer) {
            this._on_value_changed(dataValue, indexRange);
            this._coalesceTimer = setTimeout(() => this._on_coalesce_window_end(), this.samplingInterval);
            return;
        }
        // inside the window: recordValue would ignore a write outside the monitored range, so do not
        // let it stand for the value at the end of the window
        if (
            indexRange &&
            this.itemToMonitor.indexRange &&
            !NumericRange.overlap(indexRange as NumericalRange0, this.itemToMonitor.indexRange as NumericalRange0)
        ) {
            return;
        }
        this._pendingDataValue = dataValue;
    }

    private _on_coalesce_window_end() {
        this._coalesceTimer = null;
        if (!this._pendingDataValue) {
            return; // a quiet window: the next change is recorded at once
        }
        this._record_pending_value();
        // something was folded: open the next window, so a steady writer stays at one
        // notification per interval instead of two (the flush, then the next change at once)
        this._coalesceTimer = setTimeout(() => this._on_coalesce_window_end(), this.samplingInterval);
    }

    private _record_pending_value() {
        const dataValue = this._pendingDataValue;
        this._pendingDataValue = null;
        if (dataValue && this.itemToMonitor) {
            // the folded writes all overlap the monitored range: let recordValue compare the values
            this._on_value_changed(dataValue);
        }
    }

    /**
     * ends the coalescing window; a folded value is recorded rather than lost, so that
     * a modify() restarting the item, or a disable, sees the latest value in the queue.
     */
    private _close_coalesce_window() {
        if (this._coalesceTimer) {
            clearTimeout(this._coalesceTimer);
            this._coalesceTimer = null;
        }
        this._record_pending_value();
    }

    /**
     * the listener of a non-Value attribute. The node emits the new attribute read with no session: the
     * session of the item receives what a Read of the attribute gives it (see attributeForSession), as
     * for the initial value.
     */
    private _on_attribute_changed(dataValue: DataValue, indexRange?: NumericRange | null) {
        dataValue = attributeForSession(this.node, this.getSessionContext(), this.itemToMonitor.attributeId, dataValue);
        this._on_value_changed(dataValue, indexRange);
    }

    private _on_semantic_changed() {
        if (!this.node) {
            throw new Error("_on_semantic_changed: expecting a valid node");
        }
        // OPC 10000-4 7.39: the *next* data change notification the client receives has to carry
        // the bit. While notifications are still queued - the initial value of a freshly created
        // item above all - that next notification is one of them, not a new sample, so the queue
        // is what has to be stamped. Appending a fresh notification instead leaves the client's
        // first notification bit-less, and since the DataItem's value did not change that extra
        // notification repeats a value the client is about to receive anyway. CTT Data Access
        // Semantic Changes 003/004/005/010/013 create the item, write the Property and publish
        // once, and read the bit off MonitoredItems[0] - the queued initial value.
        if (this.queue.length > 0) {
            for (const notification of this.queue) {
                setSemanticChangeBit(notification);
            }
            this._semantic_version = (this.node as UAVariable).semantic_version;
            return;
        }
        // the semantic_changed event carries no session: the session of the item receives what a Read of
        // the Value gives it, as on a value change (see valueForSession). The value is read only when it
        // is handed out.
        valueForSession(
            this.node as ValueReadOwner,
            this.getSessionContext(),
            this._readNodeValueCopy,
            undefined,
            this._recordChange,
            this._semanticListening,
            this._readGeneration
        );
    }

    /**
     * the current value of the node, read in the context of the session once it was found to be given it.
     * readValue() hands out the node's own DataValue: recordValue stores what it is given, so a clone is
     * required or the queue would alias the node's live value.
     */
    private readonly _readNodeValueCopy = (): DataValue => (this.node as UAVariable).readValue(this.getSessionContext()).clone();

    /**
     * OPC 10000-9 5.5.7: the SubscriptionId argument of ConditionRefresh "indicat[es] which Client
     * Subscription shall be refreshed"; the bracket is queued "into the Event stream for every
     * Notifier MonitoredItem in the Subscription" and the Retained Conditions replayed in between
     * are the ones that "meet the Subscriptions content filter criteria" - that Subscription's.
     * 5.5.8 narrows both to the single MonitoredItem ConditionRefresh2 names.
     *
     * So a refresh belongs to exactly one Subscription (or one MonitoredItem), and this says
     * whether it is ours. The comparison is by object identity, not by id: the Subscription the
     * call resolved has to be the very object this MonitoredItem belongs to.
     */
    private _is_refresh_addressed_to_me(scope: ConditionRefreshScope): boolean {
        if ((scope.subscription as unknown) !== (this.$subscription as unknown)) {
            return false;
        }
        // ConditionRefresh2 (5.5.8) names one MonitoredItem; ConditionRefresh (5.5.7) names none
        return scope.monitoredItemId === undefined || scope.monitoredItemId === this.monitoredItemId;
    }

    /**
     * The event listener of this item. An event goes to every item in turn, inside the call that raises
     * it: an item that cannot process the event reports it here, and the next items get the event.
     */
    private _deliver_opcua_event(eventData: IEventData) {
        try {
            this._on_opcua_event(eventData);
        } catch (err) {
            if (!this._eventErrorReported) {
                this._eventErrorReported = true; // once for each item: the next event can give the same error
                errorLog(`MonitoredItem ${this.monitoredItemId}: cannot process an event:`, (err as Error).message);
            }
        }
    }

    private _on_opcua_event(eventData: IEventData) {
        if (!this.filter) {
            // no EventFilter yet: ModifyMonitoredItems can give one, and until then no field is selected
            return;
        }
        /* c8 ignore start */
        if (!(this.filter instanceof EventFilter)) {
            throw new Error("Internal Error : a EventFilter is requested");
        }
        /* c8 ignore stop */

        const addressSpace: AddressSpace = eventData.getEventDataSource().addressSpace as AddressSpace;

        /**
         * The ConditionRefresh in progress, if any. The address space sets the scope around the
         * synchronous raise of the bracket and the replay of the Retained Conditions, and clears
         * it in a `finally`, so it is `null` at every other moment - an Event raised outside a
         * refresh reaches the where clause below exactly as it always did. It is also `null` for a
         * refresh asked for by something that owns no Subscription (a PseudoSession, an in-process
         * caller): nothing is named, so nothing is narrowed.
         */
        const scope = (addressSpace as Partial<IConditionRefreshScopeHolder>)._condition_refresh_scope || null;

        if (scope && !this._is_refresh_addressed_to_me(scope)) {
            // 5.5.7 / 5.5.8: everything a refresh produces - the bracket and the Retained
            // Conditions replayed between its two halves - belongs to the Subscription the call
            // named. The address space raises all of it on the Server Object, from where it
            // bubbles to every event MonitoredItem of every Subscription of every Session, so the
            // Subscriptions the call did not name have to drop it here.
            //
            // The refresh runs synchronously, so nothing else can raise an Event while the scope
            // is set: what arrives here inside the window is the refresh and nothing else. (5.5.7
            // step 3 lets a Server intersperse genuinely new Events with the refresh; this Server
            // never does, because it cannot reach the event loop in between.)
            return;
        }

        /**
         * OPC 10000-9 4.5: "To ensure a Client is always informed, the three special EventTypes
         * (RefreshEndEventType, RefreshStartEventType and RefreshRequiredEventType) ignore the
         * Event content filtering associated with a Subscription and will always be delivered to
         * the Client." The Retained Conditions sent in between still have to "meet the
         * Subscriptions content filter criteria" (5.5.7), so only the bracket is exempt.
         *
         * Without this, a where clause testing a Condition field discards RefreshStart/RefreshEnd
         * - they are not Conditions and carry no ConditionId - and a Client that filtered down to
         * one Condition waits for a RefreshEnd that never comes. Measured with the CTT's A & C
         * Refresh Test_002: the item filtering on a ConditionId received its 78 Condition Events
         * and neither end of the bracket, while the unfiltered item on the same Subscription
         * received both.
         *
         * The exemption is no wider than that sentence: only those two EventTypes, recognised by
         * their EventType field, and only inside a refresh addressed to this item - by the test
         * just above, a refresh addressed elsewhere never gets this far. The select clauses are
         * untouched: the Client still gets the fields it asked for.
         *
         * The third EventType of the sentence, RefreshRequiredEventType, is not raised by a
         * ConditionRefresh - it is how a Server asks for one - so there is no refresh scope to
         * recognise it in and nothing here exempts it.
         */
        const isRefreshBracketForMe = scope !== null && isRefreshBracketEvent(eventData);

        // OPC 10000-3 PermissionType ReceiveEvents (bit 11): the Session receives the Event only if
        // it holds the permission on the EventType and on the SourceNode - how Audit Events are
        // kept for the Roles OPCUAServerOptions.auditEventRoles names. The bracket of the Client's
        // own refresh is exempt, as it is from the content filter (OPC 10000-9 v1.05.06 §4.5).
        const sessionContext = this.getSessionContext();
        if (!isRefreshBracketForMe && sessionContext && !canReceiveEvent(sessionContext, addressSpace, eventData)) {
            return;
        }

        // a field that a select clause or the where clause reads from a Variable is read as the Session
        // would read that Variable
        const fieldContext = sessionContext ?? SessionContext.defaultContext;

        if (
            !isRefreshBracketForMe &&
            !checkWhereClauseOnAddressSpace(addressSpace, fieldContext, this.filter.whereClause, eventData)
        ) {
            return;
        }

        const selectClauses = this.filter.selectClauses ? this.filter.selectClauses : ([] as SimpleAttributeOperand[]);

        const eventFields: Variant[] = extractEventFields(fieldContext, selectClauses, eventData);

        /* c8 ignore start */
        if (doDebug) {
            debugLog(" RECEIVED INTERNAL EVENT THAT WE ARE MONITORING");
            debugLog(this.filter ? this.filter.toString() : "no filter");
            eventFields.forEach((e: Variant) => {
                debugLog(e.toString());
            });
        }
        /* c8 ignore stop */

        this._enqueue_event(eventFields);
    }

    private _getSession(): null | IServerSession2 {
        if (!this.$subscription) {
            return null;
        }
        if (!this.$subscription.$session) {
            return null;
        }
        return this.$subscription.$session;
    }

    private _start_sampling(recordInitialValue: boolean): void {
        /* c8 ignore start */
        if (!this.node) {
            return; // we just want to ignore here ...
        }
        /* c8 ignore stop */
        this.oldDataValue = badDataUnavailable;
        if (
            this.itemToMonitor.attributeId === AttributeIds.EventNotifier &&
            (this.node as Partial<CompactMonitorableNode>).subscribeEvents
        ) {
            // events filtered where they are raised (another thread): the watch is asked for at once, before
            // the client hears of the item and can call ConditionRefresh for its subscription
            this.__start_sampling(recordInitialValue);
            return;
        }
        setImmediate(() => this.__start_sampling(recordInitialValue));
    }

    private __acquireInitialValue(sessionContext: ISessionContext, callback: CallbackT<DataValue>): void {
        // acquire initial value from the variable/object not itself or from the last known value if we have
        // one already
        assert(this.itemToMonitor.attributeId === AttributeIds.Value);
        assert(this.node);
        if (this.node?.nodeClass !== NodeClass.Variable) {
            callback(new Error("Invalid "));
            return;
        }
        const variable = this.node as UAVariable;
        if (this.oldDataValue === badDataUnavailable) {
            const generation = this._readGeneration;
            variable.readValueAsync(sessionContext, (err: Error | null, dataValue?: DataValue) => {
                // read for a channel the item no longer reads for (forgetValues): not recorded
                callback(err, generation === this._readGeneration ? dataValue : undefined);
            });
        } else {
            const o = this.oldDataValue;
            this.oldDataValue = badDataUnavailable;
            /* c8 ignore start */
            if (doDebug) {
                safeGuardRegister(this);
            }
            /* c8 ignore stop */
            callback(null, o);
        }
    }
    private __start_sampling(recordInitialValue?: boolean): void {
        /* c8 ignore start */
        if (!this.node) {
            return; // we just want to ignore here ...
        }
        /* c8 ignore stop */

        const sessionContext = this.getSessionContext() || SessionContext.defaultContext;
        /* c8 ignore start */
        if (!sessionContext) {
            return;
        }
        /* c8 ignore stop */

        this._stop_sampling();

        if (this.itemToMonitor.attributeId === AttributeIds.EventNotifier) {
            /* c8 ignore start */
            if (doDebug) {
                debugLog("xxxxxx monitoring EventNotifier on", this.node.nodeId.toString(), this.node.browseName.toString());
            }
            /* c8 ignore stop */
            const filtering = this.node as Partial<CompactMonitorableNode>;
            if (filtering.subscribeEvents && this.filter instanceof EventFilter) {
                // the node filters its events where they are raised: the item queues the fields it is given
                this._unsubscribeEvents ??= filtering.subscribeEvents(
                    this.filter,
                    sessionContext,
                    (fields: Variant[]) => this._enqueue_event(fields),
                    { subscriptionId: this.$subscription?.id ?? 0, monitoredItemId: this.monitoredItemId }
                );
                return;
            }
            if (!this._on_opcua_event_received_callback) {
                // we are monitoring OPCUA Event
                this._on_opcua_event_received_callback = this._deliver_opcua_event.bind(this);
                if (this.node && this.node.nodeClass === NodeClass.Object) {
                    (this.node as unknown as EventEmitter).on("event", this._on_opcua_event_received_callback);
                }
            }
            return;
        }
        if (this.itemToMonitor.attributeId !== AttributeIds.Value) {
            // sampling interval only applies to Value Attributes.
            this.samplingInterval = 0; // turned to exception-based regardless of requested sampling interval

            // non value attribute only react on value change
            if (!this._attribute_changed_callback) {
                this._attribute_changed_callback = this._on_attribute_changed.bind(this);
                const event_name = makeAttributeEventName(this.itemToMonitor.attributeId);
                (this.node as BaseNode).on(event_name, this._attribute_changed_callback);
            }

            if (recordInitialValue) {
                // read initial value
                const dataValue = this.node.readAttribute(sessionContext, this.itemToMonitor.attributeId);
                this.recordValue(dataValue, true);
            }
            return;
        }

        // A semantic change is not a value change: a sampled item would only notice it at its next
        // tick, and OPC 10000-4 7.39 wants the *next* notification to carry the SemanticsChanged bit.
        // CTT Data Access AnalogItemType 008 publishes right after writing EURange, so the item is
        // told about the change as it happens, whether it is sampled or exception-based.
        if (!this._semantic_changed_callback && this.node.nodeClass === NodeClass.Variable) {
            this._semantic_changed_callback = this._on_semantic_changed.bind(this);
            (this.node as unknown as EventEmitter).on("semantic_changed", this._semantic_changed_callback);
        }

        if (this._exceptionBased) {
            // we have a exception-based dataItem : event based model, so we do not need a timer
            // rather , we setup the "value_changed_event"; samplingInterval is the coalescing window
            if (!this._value_changed_callback) {
                this._value_changed_callback = this._on_value_changed_exception_based.bind(this);
                if (this.node.nodeClass === NodeClass.Variable) {
                    (this.node as unknown as EventEmitter).on("value_changed", this._value_changed_callback);
                }
            }

            // initiate first read
            if (recordInitialValue) {
                this.__acquireInitialValue(sessionContext, (err: Error | null, dataValue?: DataValue) => {
                    if (err) {
                        warningLog(err.message);
                    }
                    if (!err && dataValue) {
                        this._record_outside_service(dataValue.clone(), true);
                    }
                });
            }
        } else {
            if (recordInitialValue) {
                this.__acquireInitialValue(sessionContext, (err: Error | null, dataValue?: DataValue) => {
                    if (err) {
                        warningLog(err.message);
                    }
                    if (!err && dataValue) {
                        this._record_outside_service(dataValue, true);
                    }
                    this._set_timer();
                });
            } else {
                this._set_timer();
            }
        }
    }

    private _set_parameters(monitoredParameters: MonitoringParameters) {
        _validate_parameters(monitoredParameters);
        // a modification that does not repeat the clientHandle keeps the current one: such a
        // request carries 0, or 4294967295 (the default of MonitoringParameters in node-opcua).
        if (monitoredParameters.clientHandle !== 0 && monitoredParameters.clientHandle !== 4294967295) {
            this.clientHandle = monitoredParameters.clientHandle;
        }

        // The Server may support data that is collected based on a sampling model or generated based on an
        // exception-based model. The fastest supported sampling interval may be equal to 0, which indicates
        // that the data item is exception-based rather than being sampled at some period. An exception-based
        // model means that the underlying system does not require sampling and reports data changes.
        //
        // A requested 0 on a Variable whose MinimumSamplingInterval is 0 selects the exception-based model;
        // the revised samplingInterval is still floored by the advertised MinSupportedSampleRate and is
        // then the window over which changes are coalesced (see _on_value_changed_exception_based).
        //
        // That floor is about sampling a Value. An item on any other attribute is delivered on change
        // whatever it requested (see _start_sampling), and OPC 10000-4 5.12.1.2 says a Client shall
        // request 0 when it subscribes for Events: such an item is answered the 0 it asked for.
        const requestedSamplingInterval = monitoredParameters.samplingInterval;
        const isValueAttribute = this.itemToMonitor.attributeId === AttributeIds.Value;
        const node_minimumSamplingInterval =
            this.node && this.node.nodeClass === NodeClass.Variable ? (this.node as UAVariable).minimumSamplingInterval || 0 : 0;
        this.samplingInterval =
            !isValueAttribute && requestedSamplingInterval === 0
                ? 0
                : _adjust_sampling_interval(requestedSamplingInterval, node_minimumSamplingInterval, this._minSupportedSampleRate);
        this._exceptionBased = isValueAttribute && requestedSamplingInterval === 0 && node_minimumSamplingInterval === 0;
        this.discardOldest = monitoredParameters.discardOldest;
        const isEventMonitoredItem = this.itemToMonitor.attributeId === AttributeIds.EventNotifier;
        this.queueSize = _adjust_queue_size(monitoredParameters.queueSize, isEventMonitoredItem);

        // change filter
        this.filter = (monitoredParameters.filter as MonitoringFilter) || null;
    }

    private _setOverflowBit(notification: QueueItem) {
        if (Object.hasOwn(notification, "value")) {
            const dataChangeNotification = notification as MonitoredItemNotification;
            dataChangeNotification.value.statusCode = StatusCode.makeStatusCode(
                dataChangeNotification.value.statusCode,
                "Overflow | InfoTypeDataValue"
            );
            assert(dataChangeNotification.value.statusCode.hasOverflowBit);
        }
        const diagnostics = this.$subscription?.subscriptionDiagnostics;
        if (diagnostics) {
            diagnostics.monitoringQueueOverflowCount++;
            if (notification instanceof EventFieldList) {
                diagnostics.eventQueueOverflowCount++;
            }
        }
    }

    /**
     * The EventQueueOverflowEventType Event that this item holds in its queue, or null.
     * It is at the front of the queue when discardOldest is true, and at the end otherwise.
     */
    private _queuedOverflowEvent(): EventFieldList | null {
        const ov = this._overflowEvent;
        if (ov && (this.queue[0] === ov || this.queue[this.queue.length - 1] === ov)) {
            return ov;
        }
        return null;
    }

    /** takes the overflow Event out of the queue, so that the queue holds the Events of the Client alone */
    private _takeOverflowEvent(): EventFieldList | null {
        const ov = this._queuedOverflowEvent();
        if (ov) {
            if (this.queue[0] === ov) {
                this.queue.shift();
            } else {
                this.queue.pop();
            }
        }
        return ov;
    }

    /**
     * OPC 10000-5 6.4.34: the SourceNode is the Server Object, the SourceName is "Internal/EventQueueOverflow".
     * The fields come from the select clauses of the item, as for any other Event.
     * It does not go through the where clause (OPC 10000-4 7.22.3): it tells the Client that Events are lost.
     */
    private _makeOverflowEvent(): EventFieldList | null {
        const filter = this.filter;
        if (!(filter instanceof EventFilter)) {
            return null;
        }
        const selectClauses = filter.selectClauses ?? [];
        const addressSpace = (this.node as Partial<BaseNode> | null)?.addressSpace;
        const eventType = addressSpace?.findEventType("EventQueueOverflowEventType");
        if (!addressSpace || !eventType) {
            // a node whose address space is elsewhere (the engine of front threads): the fields are made here
            return this._makeEventFieldList(overflowEventFieldsWithoutAddressSpace(selectClauses));
        }
        const eventData = addressSpace.constructEventData(eventType, {
            $eventDataSource: eventType,
            sourceNode: { dataType: DataType.NodeId, value: serverObjectNodeId },
            sourceName: { dataType: DataType.String, value: overflowSourceName },
            message: { dataType: DataType.LocalizedText, value: { text: overflowMessage } },
            severity: { dataType: DataType.UInt16, value: overflowSeverity }
        });
        const fieldContext = this.getSessionContext() ?? SessionContext.defaultContext;
        return this._makeEventFieldList(extractEventFields(fieldContext, selectClauses, eventData));
    }

    /**
     * OPC 10000-4 5.13.1.5: when the first Event is discarded, an EventQueueOverflowEventType Event is added to the
     * queue, in addition to its size. It goes to the front when discardOldest is true (and is then never discarded),
     * and to the end otherwise. No second one is added while the first waits in the queue. It does not go through the where clause.
     */
    private _enqueue_event_notification(notification: EventFieldList) {
        const queuedOverflow = this._takeOverflowEvent();
        let discarded = false;
        if (this.discardOldest) {
            this.queue.push(notification);
            if (this.queue.length > this.queueSize) {
                this.queue.shift();
                discarded = true;
            }
        } else if (this.queue.length < this.queueSize) {
            this.queue.push(notification);
        } else {
            this.queue.pop(); // the last event is replaced by the new one
            this.queue.push(notification);
            discarded = true;
        }
        this._restoreOverflowEvent(queuedOverflow, discarded, notification);
    }

    private _restoreOverflowEvent(queuedOverflow: EventFieldList | null, discarded: boolean, notification: QueueItem) {
        let ov = queuedOverflow;
        if (discarded) {
            this.overflow = true;
            this._setOverflowBit(notification);
            if (!ov) {
                ov = this._makeOverflowEvent();
                this._overflowEvent = ov;
            }
        }
        if (ov) {
            if (this.discardOldest) {
                this.queue.unshift(ov);
            } else {
                this.queue.push(ov);
            }
        }
    }

    private _enqueue_notification(notification: QueueItem) {
        if (notification instanceof EventFieldList) {
            this._enqueue_event_notification(notification);
            return;
        }
        if (this.queueSize === 1) {
            // https://reference.opcfoundation.org/v104/Core/docs/Part4/5.12.1/#5.12.1.5
            // If the queue size is one, the queue becomes a buffer that always contains the newest
            // Notification. In this case, if the sampling interval of the MonitoredItem is faster
            // than the publishing interval of the Subscription, the MonitoredItem will be over
            // sampling and the Client will always receive the most up-to-date value.
            // The discard policy is ignored if the queue size is one.
            // ensure queue size
            if (this.queue?.length !== 1) {
                this.queue = [];
            }
            this.queue[0] = notification;
            assert(this.queue.length === 1);
        } else {
            if (this.discardOldest) {
                // push new value to queue
                this.queue.push(notification);

                if (this.queue.length > this.queueSize) {
                    this.overflow = true;

                    this.queue.shift(); // remove front element

                    // set overflow bit
                    this._setOverflowBit(this.queue[0]);
                }
            } else {
                if (this.queue.length < this.queueSize) {
                    this.queue.push(notification);
                } else {
                    this.overflow = true;

                    this._setOverflowBit(notification);
                    this.queue[this.queue.length - 1] = notification;
                }
            }
        }
        assert(this.queue.length >= 1);
    }

    private _makeDataChangeNotification(dataValue: DataValue): MonitoredItemNotification {
        const attributeId = this.itemToMonitor.attributeId;
        // if dataFilter is specified ....
        if (this.filter && this.filter instanceof DataChangeFilter) {
            if (this.filter.trigger === DataChangeTrigger.Status) {
                /** */
            }
        }
        dataValue = apply_timestamps(dataValue, this.timestampsToReturn, attributeId);
        // Assign rather than pass through the options constructor: DataValue is registered
        // with a coerce that always builds a new instance, so `{ value: dataValue }` would
        // deep-copy the payload a second time - typed arrays included - immediately after
        // recordValue already cloned it.
        //
        // Handing over apply_timestamps' result directly is safe because that is itself a
        // fresh DataValue: the notification owns its statusCode and timestamps (which
        // _setOverflowBit and the timestamp handling do write), and shares only the Variant
        // with oldDataValue, which nothing mutates in place.
        const notification = new MonitoredItemNotification(null);
        notification.clientHandle = this.clientHandle;
        notification.value = dataValue;
        return notification;
    }

    /**
     * @param dataValue {DataValue} the dataValue to enqueue
     * @private
     */
    /**
     * true: the next value recorded is the baseline the following ones are compared against, and
     * no notification. What an item rebuilt in another thread of the server for TransferSubscriptions
     * with sendInitialValues false needs: its first sample tells nothing new to the client.
     */
    public silentInitialValue = false;

    public _enqueue_value(dataValue: DataValue) {
        if (this.silentInitialValue) {
            this.silentInitialValue = false;
            this.oldDataValue = dataValue.clone();
            return;
        }
        // preconditions:
        doDebug && debugLog("_enqueue_value = ", dataValue.toString());

        // lets verify that, if status code is good then we have a valid Variant in the dataValue
        doDebug && assert(!dataValue.statusCode.isGoodish() || dataValue.value instanceof Variant);
        // let's check that data Value is really a different object
        // we may end up with corrupted queue if dataValue are recycled and stored as is in notifications
        doDebug && assert(dataValue !== this.oldDataValue, "dataValue cannot be the same object twice!");

        // let's check that data Value is really a different object
        // we may end up with corrupted queue if dataValue are recycled and stored as is in notifications
        //
        // A Variant kept as its encoding decodes a copy of its own bytes, private to it
        // (encoded_variant.ts), so two of them can never share a decoded value object and the test
        // below can only come out negative. Making it would nevertheless read `.value` on both, and
        // reading that field decodes - twice per sample, for a question whose answer is already known.
        // What recycling would look like here is the same Variant handed in twice, and that costs
        // nothing to ask.
        const newVariant = dataValue.value;
        const oldVariant = this.oldDataValue.value;
        if (newVariant?.encoded || oldVariant?.encoded) {
            if (newVariant && newVariant === oldVariant) {
                throw new Error(
                    "dataValue.value cannot be the same Variant twice! " +
                        this.node?.browseName.toString() +
                        " " +
                        dataValue.toString()
                );
            }
        } else if (
            !(
                !this.oldDataValue.value ||
                !dataValue.value ||
                !(dataValue.value.value instanceof Object) ||
                dataValue.value.value !== this.oldDataValue.value.value
            ) &&
            !(dataValue.value.value instanceof Date) &&
            // a shared constant, the one object Variant.clone() does not copy: nothing to corrupt
            !(dataValue.value.value instanceof StatusCode)
        ) {
            throw new Error(
                "dataValue.value.value cannot be the same object twice! " +
                    this.node?.browseName.toString() +
                    " " +
                    dataValue.toString() +
                    "  " +
                    chalk.cyan(this.oldDataValue.toString())
            );
        }

        /* c8 ignore start */
        if (doDebug) {
            debugLog("MonitoredItem#_enqueue_value", this.node?.nodeId.toString());
            safeGuardVerify(this);
        }
        /* c8 ignore stop */
        this.oldDataValue = dataValue.clone();

        // A queue of one only ever holds the newest notification (OPC 10000-4 5.12.1.5). While the one it
        // holds has not been taken by a publish (extraction swaps in a new queue array), nothing else holds
        // it, so the new sample is written into it rather than into a new notification: an item sampled
        // faster than it is published otherwise made one notification per sample for one per publish.
        const pending = this.queueSize === 1 && this.queue.length === 1 ? this.queue[0] : undefined;
        const reused = pending instanceof MonitoredItemNotification && pending.value ? pending : null;
        if (reused) {
            reused.clientHandle = this.clientHandle;
            apply_timestamps_into(reused.value, this.oldDataValue, this.timestampsToReturn, this.itemToMonitor.attributeId);
        }
        // the notification is built first, and from the stamped DataValue: apply_timestamps hands
        // back a fresh DataValue, so clearing the bit below cannot reach the queued notification.
        const notification = reused ? null : this._makeDataChangeNotification(this.oldDataValue);

        // The SemanticsChanged bit marks one notification (OPC 10000-4 7.39); it is not a new state
        // of the value, which did not change at all. oldDataValue is the baseline the next sample is
        // compared against, so leaving the bit in it makes that sample differ by StatusCode alone:
        // the item then reports a second, bit-less data change for an unchanged value, and that is
        // the one the client reads as MonitoredItems[0] once the stamped notification has been
        // delivered or discarded. CTT Data Access AnalogItemType 008 and Semantic Changes
        // 010/013/014-017 all read the bit off a publish that follows a drained queue, and all saw
        // that second notification instead ("Expected <16384> but got <0>").
        if (this.oldDataValue.statusCode.hasSemanticChangedBit) {
            this.oldDataValue.statusCode = coerceStatusCode(
                this.oldDataValue.statusCode.value & ~extraStatusCodeBits.SemanticChanged
            );
        }

        /* c8 ignore start */
        if (doDebug) {
            safeGuardRegister(this);
        }
        /* c8 ignore stop */

        if (notification) {
            this._enqueue_notification(notification);
        }
    }

    private _makeEventFieldList(eventFields: Variant[]): EventFieldList {
        return new EventFieldList({
            clientHandle: this.clientHandle,
            eventFields
        });
    }

    private _enqueue_event(eventFields: Variant[]) {
        /* c8 ignore start */
        if (doDebug) {
            debugLog(" MonitoredItem#_enqueue_event");
        }
        /* c8 ignore stop */
        const notification = this._makeEventFieldList(eventFields);
        this._enqueue_notification(notification);
    }

    private _empty_queue() {
        // empty queue
        this.queue = [];
        this.overflow = false;
    }

    private _clear_timer() {
        if (this._samplingId) {
            if (useCommonTimer) {
                removeFromTimer(this);
            } else {
                clearInterval(this._samplingId);
            }
            this._samplingId = undefined;
        }
    }

    private _set_timer() {
        if (!this.itemToMonitor) {
            // item has already been deleted
            // so do not create the timer !
            return;
        }

        assert(this.samplingInterval >= MonitoredItem.minimumSamplingInterval);
        assert(!this._samplingId);

        if (useCommonTimer) {
            this._samplingId = appendToTimer(this);
        } else {
            // settle periodic sampling
            this._samplingId = setInterval(() => {
                this._on_sampling_timer();
            }, this.samplingInterval);
        }
    }

    private _adjust_queue_to_match_new_queue_size() {
        const queuedOverflow = this._takeOverflowEvent();
        const lengthBefore = this.queue.length;
        // adjust queue size if necessary
        if (this.queueSize < this.queue.length) {
            if (this.discardOldest) {
                this.queue.splice(0, this.queue.length - this.queueSize);
            } else {
                const lastElement = this.queue[this.queue.length - 1];
                // only keep queueSize first element, discard others
                this.queue.splice(this.queueSize);
                this.queue[this.queue.length - 1] = lastElement;
            }
        }
        if (this.queueSize <= 1) {
            this.overflow = false;
            // unset OverFlowBit
            if (this.queue.length === 1) {
                if (this.queue[0] instanceof MonitoredItemNotification) {
                    const el = this.queue[0] as MonitoredItemNotification;
                    if (el.value.statusCode.hasOverflowBit) {
                        // on a copy: the value may carry a status code it shares with its source,
                        // which can be a constant of the StatusCodes table
                        const statusCode = StatusCode.makeStatusCode(el.value.statusCode);
                        statusCode.unset("Overflow");
                        // the info bits (0:9) that remain, such as the limit bits, still need their InfoType
                        if ((statusCode.value & 0x3ff) === 0) {
                            statusCode.unset("InfoTypeDataValue");
                        }
                        el.value.statusCode = statusCode;
                    }
                }
            }
        }
        const discardedEvents = this.queue.length < lengthBefore && this.queue[0] instanceof EventFieldList;
        const lastDiscarded = this.queue[this.queue.length - 1];
        this._restoreOverflowEvent(queuedOverflow, discardedEvents, lastDiscarded);
        assert(this.queue.length - (this._queuedOverflowEvent() ? 1 : 0) <= this.queueSize);
    }

    private _adjustSampling(old_samplingInterval: number, old_exceptionBased: boolean) {
        // a sampled item and an exception-based one can report the same interval: compare the mode too
        if (old_samplingInterval !== this.samplingInterval || old_exceptionBased !== this._exceptionBased) {
            this._start_sampling(false);
        }
    }

    private _on_node_disposed(node: BaseNode) {
        // a folded value must not land behind the BadNodeIdInvalid one
        this._close_coalesce_window();
        this._on_value_changed(
            new DataValue({
                sourceTimestamp: new Date(),
                statusCode: StatusCodes.BadNodeIdInvalid
            })
        );
        this._stop_sampling();
        if (this._on_node_disposed_listener) {
            node.removeListener("dispose", this._on_node_disposed_listener);
            this._on_node_disposed_listener = null;
        }
    }
}

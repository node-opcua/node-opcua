/**
 * @module node-opcua-address-space.AlarmsAndConditions
 */
import {
    type BaseNode,
    type ConditionRefreshScope,
    fullPath2,
    type INamespace,
    type ISessionContext,
    type ListenerSignature,
    type UAEventType,
    type UAMethod,
    type UAObject,
    type UAProperty,
    type UAVariable
} from "node-opcua-address-space-base";
import { assert } from "node-opcua-assert";
import { type ByteString, getMinOPCUADate, minDate, randomGuid, type UAString, type UInt16 } from "node-opcua-basic-types";
import {
    AttributeIds,
    BrowseDirection,
    coerceLocalizedText,
    LocalizedText,
    type LocalizedTextLike,
    makeAccessLevelFlag,
    NodeClass,
    QualifiedName
} from "node-opcua-data-model";
import { checkDebugFlag, make_debugLog, make_errorLog, make_warningLog } from "node-opcua-debug";
import { coerceNodeId, makeNodeId, NodeId, resolveNodeId, sameNodeId } from "node-opcua-nodeid";
import type { UAConditionVariable } from "node-opcua-nodeset-ua";
import { type CallbackT, StatusCode, StatusCodes } from "node-opcua-status-code";
import { type CallMethodResultOptions, TimeZoneDataType } from "node-opcua-types";
import { DataType, Variant, type VariantLike, type VariantOptions } from "node-opcua-variant";

import type { ConditionInfoOptions } from "../../api/interfaces/alarms_and_conditions/condition_info_i.js";
import type { ConditionSnapshot } from "../../api/interfaces/alarms_and_conditions/condition_snapshot.js";
import type { InstantiateConditionOptions } from "../../api/interfaces/alarms_and_conditions/instantiate_condition_options.js";
import type { UAConditionEvents, UAConditionEx } from "../../api/interfaces/alarms_and_conditions/ua_condition_ex.js";
import type { ISetStateOptions } from "../../api/interfaces/i_set_state_options.js";
import type { UATwoStateVariableEx } from "../../api/ua_two_state_variable_ex.js";
import type { AddressSpacePrivate } from "../address_space_private.js";
import { resolveChildAccessor } from "../base_node_impl.js";
import { _install_TwoStateVariable_machinery } from "../state_machine/ua_two_state_variable.js";
import type { UAConditionType } from "../ua_condition_type.js";
import { UAObjectImpl } from "../ua_object_impl.js";
import type { UAVariableImpl } from "../ua_variable_impl.js";
import { ConditionSnapshotImpl } from "./condition_snapshot_impl.js";
import { UABaseEventImplBase } from "./ua_base_event_impl.js";

const debugLog = make_debugLog("ua_condition_impl");
const errorLog = make_errorLog("ua_condition_impl");
const doDebug = checkDebugFlag("ua_condition_impl");
const warningLog = make_warningLog("ua_condition_impl");

/**
 *
 *   └─ ConditionType
 *    ├─ DialogConditionType
 *    └─ AcknowledgeableConditionType
 *       └─ AlarmConditionType
 *          ├─ LimitAlarmType
 *          │  ├─ ExclusiveLimitAlarmType
 *          │  │  ├─ ExclusiveLevelAlarmType
 *          │  │  ├─ ExclusiveDeviationAlarmType
 *          │  │  └─ ExclusiveRateOfChangeAlarmType
 *          │  └─ NonExclusiveLimitAlarmType
 *          │     ├─ NonExclusiveLevelAlarmType
 *          │     ├─ NonExclusiveDeviationAlarmType
 *          │     └─ NonExclusiveRateOfChangeAlarmType
 *          └─ DiscreteAlarmType
 *             ├─ OffNormalAlarmType
 *             │  ├─ SystemOffNormalAlarmType
 *             │  │  └─ CertificateExpirationAlarmType
 *             │  └─ TripAlarmType
 *
 */

/** @internal */
export class UAConditionImplBase<T extends UAConditionEvents & ListenerSignature<T> = UAConditionEvents>
    extends UABaseEventImplBase<T>
    implements UAConditionEx<T>
{
    /**
     * The condition's own child nodes, on top of the ones UABaseEventImplBase declares.
     * Installed by the address space, not by this constructor - hence `declare`.
     */
    declare public readonly conditionClassId: UAProperty<NodeId, DataType.NodeId>;
    declare public readonly conditionClassName: UAProperty<LocalizedText, DataType.LocalizedText>;
    declare public readonly conditionSubClassId?: UAProperty<NodeId[], DataType.NodeId>;
    declare public readonly conditionSubClassName?: UAProperty<LocalizedText[], DataType.LocalizedText>;
    declare public readonly conditionName: UAProperty<UAString, DataType.String>;
    declare public readonly branchId: UAProperty<NodeId, DataType.NodeId>;
    declare public readonly retain: UAProperty<boolean, DataType.Boolean>;
    declare public readonly supportsFilteredRetain: UAProperty<boolean, DataType.Boolean>;
    declare public readonly enabledState: UATwoStateVariableEx;
    declare public readonly quality: UAConditionVariable<StatusCode, DataType.StatusCode>;
    declare public readonly lastSeverity: UAConditionVariable<UInt16, DataType.UInt16>;
    declare public readonly comment: UAConditionVariable<LocalizedText, DataType.LocalizedText>;
    declare public readonly clientUserId: UAProperty<UAString, DataType.String>;
    declare public readonly disable: UAMethod;
    declare public readonly enable: UAMethod;
    declare public readonly addComment: UAMethod;
    declare public readonly conditionRefresh: UAMethod;
    declare public readonly conditionRefresh2: UAMethod;

    public static defaultSeverity = 250;
    public static typeDefinition = resolveNodeId("ConditionType");

    public static instantiate(
        namespace: INamespace,
        conditionTypeId: NodeId | string | UAEventType,
        options: InstantiateConditionOptions,
        data?: Record<string, VariantOptions>
    ): UAConditionImpl {
        return UACondition_instantiate(namespace, conditionTypeId, options, data) as UAConditionImpl;
    }

    public static install_condition_refresh_handle(addressSpace: AddressSpacePrivate): void {
        //
        // install ConditionRefresh
        //
        // NOTE:
        // OPCUA doesn't implement the condition refresh method ! yet
        // .5.7 ConditionRefresh Method
        // ConditionRefresh allows a Client to request a Refresh of all Condition instances that currently
        // are in an interesting state (they have the Retain flag set). This includes previous states of a
        // Condition instance for which the Server maintains Branches. A Client would typically invoke
        // this Method when it initially connects to a Server and following any situations, such as
        // communication disruptions, in which it would require resynchronization with the Server. This
        // Method is only available on the ConditionType or its subtypes. To invoke this Method, the call
        // shall pass the well known MethodId of the Method on the ConditionType and the ObjectId
        // shall be the well known ObjectId of the ConditionType Object.

        const conditionType = addressSpace.findEventType("ConditionType") as UAConditionType;
        assert(conditionType !== null);

        conditionType.disable.bindMethod(_disable_method);
        conditionType.enable.bindMethod(_enable_method);

        conditionType.conditionRefresh.bindMethod(_condition_refresh_method);

        conditionType.conditionRefresh2.bindMethod(_condition_refresh2_method);

        // those methods can be call on the ConditionType or on the ConditionInstance itself...
        conditionType.addComment.bindMethod(_add_comment_method);
    }

    /**
     *
     * Helper method to handle condition methods that takes a branchId and a comment
     *
     */
    public static with_condition_method(
        inputArguments: VariantLike[],
        context: ISessionContext,
        callback: (err: Error | null, result?: { statusCode: StatusCode }) => void,
        inner_func: (
            eventId: ByteString,
            comment: LocalizedText,
            branch: ConditionSnapshot,
            conditionNode: UAConditionImpl
        ) => StatusCode
    ): void {
        const conditionNode = context.object;

        if (!(conditionNode instanceof UAConditionImpl)) {
            callback(null, {
                statusCode: StatusCodes.BadNodeIdInvalid
            });
            return;
        }

        if (!conditionNode.getEnabledState()) {
            callback(null, {
                statusCode: StatusCodes.BadConditionDisabled
            });
            return;
        }

        // inputArguments has 2 arguments
        // EventId  => ByteString    The Identifier of the event to comment
        // Comment  => LocalizedText The Comment to add to the condition
        assert(inputArguments.length === 2);
        assert(inputArguments[0].dataType === DataType.ByteString);
        assert(inputArguments[1].dataType === DataType.LocalizedText);

        const eventId = inputArguments[0].value;
        assert(!eventId || eventId instanceof Buffer);

        const comment = inputArguments[1].value;
        assert(comment instanceof LocalizedText);

        const branch = conditionNode.findBranchForEventId(eventId);
        if (!branch) {
            callback(null, {
                statusCode: StatusCodes.BadEventIdUnknown
            });
            return;
        }
        assert(branch instanceof ConditionSnapshotImpl);

        const statusCode = inner_func(eventId, comment, branch, conditionNode);

        // record also who did the call
        branch.setClientUserId(context.getUserName());

        callback(null, {
            statusCode
        });
    }
    private _branch0: ConditionSnapshot = null as unknown as ConditionSnapshot;
    private _previousRetainFlag = false;
    private _branches: Map<string, ConditionSnapshot> = new Map();

    /**
     * @private
     */
    public initialize(): void {
        this._branches = new Map();
    }

    /**
     * @private
     */
    public post_initialize(): void {
        assert(!this._branch0);
        this._branch0 = new ConditionSnapshotImpl(this, new NodeId());
        // the condition OPCUA object alway reflects the default branch states
        // so we set a mechanism that automatically keeps self in sync
        // with the default branch.

        // the implication of this convention is that interacting with the condition variable
        // shall be made by using branch0, any value change made
        // using the standard setValueFromSource mechanism will not be work properly.
        this._branch0.on("valueChanged", (node: UAVariable, variant: Variant, options: { sourceTimestamp: Date }) => {
            node.setValueFromSource(variant, StatusCodes.Good, options.sourceTimestamp);
        });
    }

    public getBranchCount(): number {
        return this._branches.size;
    }

    public getBranches(): ConditionSnapshot[] {
        return [...this._branches.values()];
    }

    public getBranchIds(): NodeId[] {
        return this.getBranches().map((b) => b.getBranchId());
    }

    /**
     */
    public createBranch(): ConditionSnapshot {
        const branchId = _create_new_branch_id();
        const snapshot = new ConditionSnapshotImpl(this, branchId);
        this._branches.set(branchId.toString(), snapshot);
        return snapshot;
    }

    /**
     */
    public deleteBranch(branch: ConditionSnapshot): void {
        const key = branch.getBranchId().toString();
        assert(!sameNodeId(branch.getBranchId(), NodeId.nullNodeId), "cannot delete branch zero");
        assert(this._branches.has(key));
        this._branches.delete(key);
        (this as UAConditionImplBase).emit("branch_deleted", key);
    }

    /**
     */
    public getEnabledState(): boolean {
        if (!this.enabledState) {
            // ua variable is missing
            return false;
        }
        if (typeof this.enabledState.getValue !== "function") {
            // the enabledState is not initialized yet, probably because the addressSpace is not fully initialized
            // try the id that contains the flag status as a boolean DataValue
            if (!this.enabledState.id) {
                return false;
            }
            return this.enabledState.id.readValue().value.value as boolean;
        }
        return this.enabledState.getValue();
    }

    /**
     */
    public getEnabledStateAsString(): string {
        return this.enabledState.getValueAsString();
    }

    /**
     * returns {StatusCode} StatusCodes.Good if successful or BadConditionAlreadyEnabled/BadConditionAlreadyDisabled
     * @private
     */
    public _setEnabledState(requestedEnabledState: boolean, options?: ISetStateOptions): StatusCode {
        assert(typeof requestedEnabledState === "boolean");

        const enabledState = this.getEnabledState();
        if (enabledState && requestedEnabledState) {
            return StatusCodes.BadConditionAlreadyEnabled;
        }
        if (!enabledState && !requestedEnabledState) {
            return StatusCodes.BadConditionAlreadyDisabled;
        }

        let _previousRetainFlag = false;
        if (enabledState) {
            // record previousRetain flag before disabling the condition (so it can be restored on re-enable)
            _previousRetainFlag = this.currentBranch().getRetain();
        }

        // Enable and Disable raise a new Event: its Time is the time of the change, as its TransitionTime
        const transitionTime = options?.transitionTime || new Date();
        this._branch0.setEnabledState(requestedEnabledState, { ...options, transitionTime });
        stampEventTime(this._branch0, transitionTime);
        // conditionNode.enabledState.setValue(requestedEnabledState);

        // xx assert(conditionNode.enabledState.id.readValue().value.value === requestedEnabledState,"sanity check 1");
        // xx assert(conditionNode.currentBranch().getEnabledState() === requestedEnabledState,"sanity check 2");

        if (!requestedEnabledState) {
            // as per Spec 1.0.3 part 9:
            // * When the Condition instance enters the Disabled state, the Retain Property of this
            // Condition shall be set to FALSE by the Server to indicate to the Client that the
            // Condition instance is currently not of interest to Clients.
            // TODO : shall we really set retain to false or artificially expose the retain false as false
            //        whist enabled state is false ?
            this._previousRetainFlag = _previousRetainFlag;
            this.currentBranch().setRetain(false);

            // todo: install the mechanism by which all condition values will be return
            // as Null | BadConditionDisabled;
            const _statusCode = StatusCodes.BadConditionDisabled;

            // a notification must be send
            this.raiseConditionEvent(this.currentBranch(), true);
        } else {
            // * When the Condition instance enters the enabled state, the Condition shall be
            //  evaluated and all of its Properties updated to reflect the current values. If this
            //  evaluation causes the Retain Property to transition to TRUE for any ConditionBranch,
            //  then an Event Notification shall be generated for that ConditionBranch.

            this.evaluateConditionsAfterEnabled();

            // todo evaluate branches
            // conditionNode.evaluateBranches();

            // restore retain flag
            if (Object.hasOwn(this, "_previousRetainFlag")) {
                this.currentBranch().setRetain(this._previousRetainFlag);
            }

            // todo send notification for branches with retain = true
            let nb_condition_resent = 0;
            if (this.currentBranch().getRetain()) {
                nb_condition_resent += this._resend_conditionEvents();
            }

            if (nb_condition_resent === 0) {
                // a notification must be send
                this.raiseConditionEvent(this.currentBranch(), true);
            }
        }
        return StatusCodes.Good;
    }

    /**
     *
     * @private
     */
    public setEnabledState(requestedEnabledState: boolean, options?: ISetStateOptions): StatusCode {
        return this._setEnabledState(requestedEnabledState, options);
    }

    /**
     */
    public setReceiveTime(time: Date): void {
        this._branch0.setReceiveTime(time);
    }

    /**
     */
    public setLocalTime(time: TimeZoneDataType): void {
        this._branch0.setLocalTime(time);
    }

    /**
     */
    public setTime(time: Date): void {
        this._branch0.setTime(time);
    }

    public _assert_valid(): void {
        assert(this.receiveTime.readValue().value.dataType === DataType.DateTime);
        assert(this.receiveTime.readValue().value.value instanceof Date);

        assert(this.message.readValue().value.dataType === DataType.LocalizedText);
        assert(this.severity.readValue().value.dataType === DataType.UInt16);

        assert(this.time.readValue().value.dataType === DataType.DateTime);
        assert(this.time.readValue().value.value instanceof Date);

        assert(this.quality.readValue().value.dataType === DataType.StatusCode);

        assert(this.enabledState.readValue().value.dataType === DataType.LocalizedText);
        assert(this.branchId.readValue().value.dataType === DataType.NodeId);

        // note localTime has been made optional in 1.04
        assert(!this.localTime || this.localTime?.readValue().value.dataType === DataType.ExtensionObject);
    }

    /**
     */
    public conditionOfNode(): UAObject | UAVariable | null {
        const refs = this.findReferencesExAsObject("HasCondition", BrowseDirection.Inverse);
        if (refs.length === 0) {
            return null;
        }
        assert(refs.length !== 0, "UACondition must be the condition of some node");
        assert(refs.length === 1, "expecting only one ConditionOf");
        const node = refs[0];
        assert(
            node.nodeClass === NodeClass.Object || node.nodeClass === NodeClass.Variable,
            "node for which we are the condition shall be an UAObject or UAVariable"
        );
        return node as UAObject | UAVariable;
    }

    /**
     * Raise a Instance Event
     * (see also UAObject#raiseEvent to raise a transient event)
     * @param branch the condition branch to raise
     * @param renewEventId true if event Id of the condition branch should be renewed
     */
    public raiseConditionEvent(branch: ConditionSnapshot, renewEventId: boolean): void {
        if (renewEventId) {
            branch.renewEventId();
        }

        // branch.getBranchId().toString() + " eventId = " + branch.getEventId().toString("hex"));

        assert(branch instanceof ConditionSnapshotImpl);

        this._assert_valid();

        // In fact the event is raised by the object of which we are the condition
        const conditionOfNode = this.conditionOfNode();

        if (conditionOfNode) {
            const eventData = (branch as ConditionSnapshotImpl)._constructEventData();

            (this as UAConditionImplBase).emit("event", eventData);

            if (conditionOfNode instanceof UAObjectImpl) {
                // xx assert(conditionOfNode.eventNotifier === 0x01);
                conditionOfNode._bubble_up_event(eventData);
            } else {
                assert(conditionOfNode.nodeClass === NodeClass.Variable);
                // in this case
                const eventOfs = conditionOfNode.getEventSourceOfs();
                assert(eventOfs.length === 1);
                const node = eventOfs[0] as UAObject;
                if (node instanceof UAObjectImpl) {
                    node._bubble_up_event(eventData);
                }
            }
        } else {
            warningLog(
                "raiseConditionEvent: the condition ",
                fullPath2(this),
                "is not linked to a Object with a IsConditionOf(reversed(HasCondition)) reference",
                "therefore event cannot bubble-up to the server object"
            );
        }
        // branch.getBranchId().toString() + " eventId = " + branch.getEventId().toString("hex"));
    }

    /**
     *
     * @param conditionInfo {ConditionInfo}
     *
     */
    public raiseNewCondition(conditionInfo: ConditionInfoOptions): void {
        if (!this.getEnabledState()) {
            throw new Error("UACondition#raiseNewCondition Condition is not enabled");
        }

        conditionInfo = conditionInfo || { severity: UAConditionImplBase.defaultSeverity };

        conditionInfo.severity = Object.hasOwn(conditionInfo, "severity")
            ? conditionInfo.severity
            : UAConditionImplBase.defaultSeverity;

        // only valid for ConditionObjects
        // todo check that object is of type ConditionType

        const addressSpace = this.addressSpace;

        const selfConditionType = this.typeDefinitionObj;
        const conditionType = addressSpace.findObjectType("ConditionType");
        if (!conditionType || !selfConditionType.isSubtypeOf(conditionType)) {
            throw new Error("UACondition#raiseNewCondition ConditionType not found or invalid");
        }

        const branch = this.currentBranch();
        if (!branch) {
            warningLog("UACondition#raiseNewCondition currentBranch is not defined for node ", fullPath2(this));
            throw new Error("UACondition#raiseNewCondition currentBranch is not defined");
        }
        const currentDefaultDate = new Date();
        const time = conditionInfo.time || currentDefaultDate;
        const receiveTime = conditionInfo.receiveTime || currentDefaultDate;
        // install the eventTimestamp
        // set the received Time

        branch.setTime(time || minDate);

        branch.setReceiveTime(receiveTime);

        // note : in 1.04 LocalTime property is optional
        if (this.getPropertyByName("LocalTime")) {
            branch.setLocalTime(
                new TimeZoneDataType({
                    daylightSavingInOffset: false,
                    offset: 0
                })
            );
        }

        if (Object.hasOwn(conditionInfo, "message") && conditionInfo.message) {
            branch.setMessage(conditionInfo.message);
        }
        // todo receive time : when the server received the event from the underlying system.
        // self.receiveTime.setValueFromSource();

        if (Object.hasOwn(conditionInfo, "severity") && conditionInfo.severity !== null) {
            assert(Number.isFinite(conditionInfo.severity));
            branch.setSeverity(conditionInfo.severity || 0, { sourceTimestamp: time });
        }
        if (Object.hasOwn(conditionInfo, "quality") && conditionInfo.quality !== null) {
            assert(conditionInfo.quality instanceof StatusCode);
            branch.setQuality(conditionInfo.quality || StatusCodes.Good, { sourceTimestamp: time });
        }
        if (Object.hasOwn(conditionInfo, "retain") && conditionInfo.retain !== null) {
            assert(typeof conditionInfo.retain === "boolean");
            branch.setRetain(!!conditionInfo.retain || false);
        }

        this.raiseConditionEvent(branch, true);
    }

    public raiseNewBranchState(branch: ConditionSnapshot): void {
        this.raiseConditionEvent(branch, true);

        if (!sameNodeId(branch.getBranchId(), NodeId.nullNodeId) && !branch.getRetain()) {
            // branch can be deleted
            this.deleteBranch(branch);
        }
    }

    /**
     */
    public currentBranch(): ConditionSnapshot {
        return this._branch0;
    }

    public _resend_conditionEvents(): 0 | 1 {
        // for the time being , only current branch
        const currentBranch = this.currentBranch();
        if (currentBranch.getRetain()) {
            /* c8 ignore next */
            doDebug && debugLog(` resending condition event for ${this.browseName.toString()}`);
            this.raiseConditionEvent(currentBranch, false);
            return 1;
        }
        return 0;
    }

    // ------------------------------------------------------------------------------------
    // Acknowledgeable
    // ------------------------------------------------------------------------------------
    /**
     * @private
     */
    public _raiseAuditConditionCommentEvent(sourceName: string, conditionEventId: Buffer, comment: LocalizedTextLike): void {
        assert(conditionEventId === null || conditionEventId instanceof Buffer);
        assert(comment instanceof LocalizedText);
        const server = this.addressSpace.rootFolder.objects.server;

        const now = new Date();

        // xx if (true || server.isAuditing) {
        // ----------------------------------------------------------------------------------------------------
        server.raiseEvent("AuditConditionCommentEventType", {
            // AuditEventType
            /* part 5 -  6.4.3 AuditEventType */
            actionTimeStamp: {
                dataType: "DateTime",
                value: now
            },
            status: {
                dataType: "Boolean",
                value: true
            },

            serverId: {
                dataType: "String",
                value: ""
            },

            // ClientAuditEntryId contains the human-readable AuditEntryId defined in Part 3.
            clientAuditEntryId: {
                dataType: "String",
                value: ""
            },

            // The ClientUserId identifies the user of the client requesting an action. The ClientUserId can be
            // obtained from the UserIdentityToken passed in the ActivateSession call.
            clientUserId: {
                dataType: "String",
                value: ""
            },
            sourceName: {
                dataType: "String",
                value: sourceName
            },

            // AuditUpdateMethodEventType
            methodId: {
                dataType: "Null"
            },

            inputArguments: {
                dataType: "Null"
            },

            // AuditConditionCommentEventType
            conditionEventId: {
                dataType: "ByteString",
                value: conditionEventId
            },

            comment: {
                dataType: "LocalizedText",
                value: comment
            }
        });
        // xx }
    }

    public findBranchForEventId(eventId: Buffer | null): ConditionSnapshot | null {
        if (sameBuffer(this.eventId?.readValue().value.value, eventId)) {
            return this.currentBranch();
        }
        const e = [...this._branches.values()].filter((branch: ConditionSnapshot) => sameBuffer(branch.getEventId(), eventId));
        if (e.length === 1) {
            return e[0];
        }
        assert(e.length === 0, "cannot have 2 branches with same eventId");
        return null; // not found
    }

    protected evaluateConditionsAfterEnabled(): void {
        assert(this.getEnabledState() === true);
        throw new Error("Unimplemented , please override");
    }
}
/** @internal */
export type UAConditionImpl = UAConditionImplBase;
/** @internal */
export const UAConditionImpl = UAConditionImplBase;

/**²
 * instantiate a Condition.
 * this will create the unique EventId and will set eventType
 * @param namespace {INamespace}
 * @param conditionTypeId          {String|NodeId}  the EventType to instantiate
 * @param options                  {object}
 * @param options.browseName       {String|QualifiedName}
 * @param options.componentOf      {NodeId|UAObject}
 * @param options.conditionOf      {NodeId|UAObject} Mandatory
 * @param options.organizedBy      {NodeId|UAObject} ( only provide componentOf or organizedBy but not both)
 * @param [options.conditionClass =BaseConditionClassType]  {NodeId|UAObject}
 *                                 The condition Class nodeId or object used to set the ConditionClassId and
 *                                 ConditionClassName properties of the condition.
 *
 * @param options.conditionSource  {NodeId|UAObject} the condition source node.
 *                                                   this node must be marked a EventSource.
 *                                                   the conditionSource is used to populate the sourceNode and
 *                                                   sourceName variables defined by BaseEventType
 * @param options.conditionName    {String} the condition Name
 * @param [options.optionals]      [Array<String>]   an Array of optionals fields
 *
 * @param data                 a object containing the value to set
 * @param data.eventId {String|NodeId}  the EventType Identifier to instantiate (type cannot be abstract)
 * @return  a instantiated UAConditionEx
 */
function UACondition_instantiate(
    namespace: INamespace,
    conditionTypeId: UAEventType | NodeId | string,
    options: InstantiateConditionOptions,
    data?: Record<string, VariantOptions>
): UAConditionEx {
    /* eslint max-statements: ["error", 100] */
    const addressSpace = namespace.addressSpace as AddressSpacePrivate;

    const conditionType = addressSpace.findEventType(conditionTypeId);

    /* c8 ignore start */
    if (!conditionType) {
        throw new Error(` cannot find Condition Type for ${conditionTypeId}`);
    }
    /* c8 ignore stop */

    // reminder : abstract event type cannot be instantiated directly !
    assert(!conditionType.isAbstract, "Cannot instantiate abstract conditionType");

    const baseConditionEventType = addressSpace.findEventType("ConditionType");
    /* c8 ignore start */
    if (!baseConditionEventType) {
        throw new Error("cannot find  ConditionType");
    }
    /* c8 ignore stop */

    assert(conditionType.isSubtypeOf(baseConditionEventType));

    // assert((typeof options.browseName === "string"));
    options.browseName = options.browseName || "??? instantiateCondition - missing browseName";

    options.optionals = options.optionals || [];

    // now optionals in 1.04
    options.optionals.push("EventType");
    options.optionals.push("BranchId");

    //
    options.optionals.push("Comment");
    options.optionals.push("Comment.SourceTimestamp");
    options.optionals.push("EnabledState.TrueState");
    options.optionals.push("EnabledState.TrueState");
    options.optionals.push("EnabledState.FalseState");

    options.optionals.push("EnabledState.TransitionTime");
    options.optionals.push("EnabledState.EffectiveTransitionTime");
    options.optionals.push("EnabledState.EffectiveDisplayName");

    const options2 = {
        ...options,
        namespace: options.namespace || namespace
    };
    const conditionNode = conditionType.instantiate(options2) as unknown as UAConditionImpl;
    return _initialize_condition_node(namespace, conditionNode, conditionType, options, data);
}

/**
 * The part of {@link InstantiateConditionOptions} that the initialization step below reads.
 *
 * Named separately so a caller that is wiring an existing node - which has no browseName or
 * parent to give - does not have to invent the creation-time half of the options.
 *
 * @internal
 */
export type ConditionInitializationOptions = Pick<
    InstantiateConditionOptions,
    "conditionSource" | "conditionOf" | "conditionClass" | "conditionName"
>;

/**
 * Everything that turns a freshly created node into a working condition.
 *
 * Split out of {@link UACondition_instantiate} so that a node that already exists - one built by
 * `objectType.instantiate` or loaded from a nodeset - can be given the very same wiring without
 * being rebuilt, and so the two routes cannot drift apart.
 *
 * @internal
 */
export function _initialize_condition_node(
    namespace: INamespace,
    conditionNode: UAConditionImpl,
    conditionType: UAEventType,
    options: ConditionInitializationOptions,
    data?: Record<string, VariantOptions>
): UAConditionEx {
    const addressSpace = namespace.addressSpace as AddressSpacePrivate;

    Object.setPrototypeOf(conditionNode, UAConditionImpl.prototype);
    conditionNode.initialize();

    _initialize_condition_wiring(conditionNode, addressSpace, conditionType, options);
    _install_condition_variables(conditionNode, namespace);
    _apply_initial_condition_data(conditionNode, data);
    _bind_condition_methods(conditionNode);
    _initialize_condition_source(conditionNode, addressSpace, options);

    conditionNode.eventType.setValueFromSource({
        dataType: DataType.NodeId,
        value: conditionType.nodeId
    });

    _initialize_condition_class_and_name(conditionNode, addressSpace, options);

    conditionNode.post_initialize();
    _initialize_condition_branch0(conditionNode);

    return conditionNode;
}

/** eventType, initial branch id and the HasCondition reference back to conditionOf */
function _initialize_condition_wiring(
    conditionNode: UAConditionImpl,
    addressSpace: AddressSpacePrivate,
    conditionType: UAEventType,
    options: ConditionInitializationOptions
): void {
    assert(Object.hasOwn(options, "conditionSource"), "must specify a condition source either as null or as a UAObject");
    if (!options.conditionOf) {
        options.conditionOf = options.conditionSource;
    }
    if (options.conditionOf) {
        assert(Object.hasOwn(options, "conditionOf")); // must provide a conditionOf
        options.conditionOf = addressSpace._coerceNode(options.conditionOf);

        // HasCondition References can be used in the Type definition of an Object or a Variable.
        assert(options.conditionOf?.nodeClass === NodeClass.Object || options.conditionOf?.nodeClass === NodeClass.Variable);

        // a node being promoted may already carry it: a nodeset usually declares the HasCondition
        // of its alarms, and adding the same reference twice is refused
        const conditionOfNodeId = options.conditionOf?.nodeId || NodeId.nullNodeId;
        const alreadyThere = conditionNode
            .findReferencesEx("HasCondition", BrowseDirection.Inverse)
            .some((r) => sameNodeId(r.nodeId, conditionOfNodeId));
        if (!alreadyThere) {
            conditionNode.addReference({
                isForward: false,
                nodeId: conditionOfNodeId,
                referenceType: "HasCondition"
            });
        }
    }

    // the constant property of this condition
    conditionNode.eventType.setValueFromSource({
        dataType: DataType.NodeId,
        value: conditionType.nodeId
    });

    // install initial branch ID (null NodeId);
    conditionNode.branchId.setValueFromSource({
        dataType: DataType.NodeId,
        value: new NodeId()
    });
}

/** installs the Comment, Quality, LastSeverity condition variables and the EnabledState two-state variable */
function _install_condition_variables(conditionNode: UAConditionImpl, namespace: INamespace): void {
    // install 'Comment' condition variable
    _install_condition_variable_type(conditionNode.comment);

    // install 'Quality' condition variable
    _install_condition_variable_type(conditionNode.quality);
    // xx conditionNode.quality.setValueFromSource({dataType: DataType.StatusCode,value: StatusCodes.Good });

    // install 'LastSeverity' condition variable
    _install_condition_variable_type(conditionNode.lastSeverity);
    // xx conditionNode.severity.setValueFromSource({dataType: DataType.UInt16,value: 0 });
    // xx conditionNode.lastSeverity.setValueFromSource({dataType: DataType.UInt16,value: 0 });

    // install  'EnabledState' TwoStateVariable
    /**
     *  @property enabledState
     *  @type {UATwoStateVariable}
     */
    // -------------- fixing missing EnabledState.EffectiveDisplayName
    if (!conditionNode.enabledState.effectiveDisplayName) {
        namespace.addVariable({
            browseName: new QualifiedName({ namespaceIndex: 0, name: "EffectiveDisplayName" }),
            dataType: "LocalizedText",
            propertyOf: conditionNode.enabledState
        });
    }
    _install_TwoStateVariable_machinery(conditionNode.enabledState, {
        falseState: "Disabled",
        trueState: "Enabled"
    });

    // installing sourceName and sourceNode
    conditionNode.enabledState.setValue(true);
}

/** applies the caller-provided initial values to the matching condition variables */
function _apply_initial_condition_data(conditionNode: UAConditionImpl, data?: Record<string, VariantOptions>): void {
    // set properties to in initial values
    Object.entries(data || {}).forEach(([key, value]) => {
        const varNode = _getCompositeKey(conditionNode, key);
        assert(varNode.nodeClass === NodeClass.Variable);

        const variant = new Variant(value);

        // check that Variant DataType is compatible with the UAVariable dataType
        // xx var nodeDataType = addressSpace.findNode(varNode.dataType).browseName;

        /* c8 ignore start */
        if (!varNode._validate_DataType(variant.dataType)) {
            throw new Error(` Invalid variant dataType ${variant} ${varNode.browseName.toString()}`);
        }
        /* c8 ignore stop */
        varNode.setValueFromSource(variant);
    });
}

/** binds the enable, disable and addComment condition methods */
function _bind_condition_methods(conditionNode: UAConditionImpl): void {
    /**
     *  @property enable
     *  @type {UAMethod}
     */
    conditionNode.enable.bindMethod(_enable_method);

    /**
     *  @property disable
     *  @type {UAMethod}
     */
    conditionNode.disable.bindMethod(_disable_method);

    // bind condition methods - AddComment
    /**
     *  @property addComment
     *  @type {UAMethod}
     */
    conditionNode.addComment.bindMethod(_add_comment_method);

    assert(conditionNode instanceof UAConditionImpl);
}

/**
 * sets SourceNode and SourceName from the condition source.
 * As per spec OPCUA 1.03 part 9 page 54: SourceNode identifies the ConditionSource. The SourceNode is the
 * Node which the condition is associated with; it may be the same as the InputNode for an alarm, but it may
 * be a separate node. For example a motor, which is a variable with a value that is an RPM, may be the
 * ConditionSource for Conditions that are related to the motor as well as a temperature sensor associated with
 * the motor. In the former the InputNode for the High RPM alarm is the value of the Motor RPM, while in the
 * later the InputNode of the High Alarm would be the value of the temperature sensor associated with the motor.
 */
function _initialize_condition_source(
    conditionNode: UAConditionImpl,
    addressSpace: AddressSpacePrivate,
    options: ConditionInitializationOptions
): void {
    if (!options.conditionSource) {
        return;
    }
    options.conditionSource = addressSpace._coerceNode(options.conditionSource);

    if (
        !options.conditionSource ||
        (options.conditionSource.nodeClass !== NodeClass.Object && options.conditionSource.nodeClass !== NodeClass.Variable)
    ) {
        /* c8 ignore next */
        doDebug && debugLog(options.conditionSource);
        throw new Error("Expecting condition source to be NodeClass.Object or Variable");
    }

    const conditionSourceNode = addressSpace.findNode(options.conditionSource.nodeId) as BaseNode;
    if (!conditionSourceNode) {
        return;
    }
    conditionNode.sourceNode.setValueFromSource({
        dataType: DataType.NodeId,
        value: conditionSourceNode.nodeId
    });

    // conditionSourceNode node must be registered as a EventSource of an other node.
    // As per spec OPCUA 1.03 part 9 page 54:
    //   HasNotifier and HasEventSource References are used to expose the hierarchical organization
    //   of Event notifying Objects and ConditionSources. An Event notifying Object represents
    //   typically an area of Operator responsibility.  The definition of such an area configuration is
    //   outside the scope of this standard. If areas are available they shall be linked together and
    //   with the included ConditionSources using the HasNotifier and the HasEventSource Reference
    //   Types. The Server Object shall be the root of this hierarchy.
    if (!sameNodeId(conditionSourceNode.nodeId, coerceNodeId("ns=0;i=2253"))) {
        // server object
        /* c8 ignore start */
        if (conditionSourceNode.getEventSourceOfs().length === 0) {
            errorLog("conditionSourceNode = ", conditionSourceNode.browseName.toString());
            errorLog("conditionSourceNode = ", conditionSourceNode.nodeId.toString());
            throw new Error(
                "conditionSourceNode must be an event source " +
                    conditionSourceNode.browseName.toString() +
                    conditionSourceNode.nodeId.toString()
            );
        }
        /* c8 ignore stop */
    }

    // set source Node (defined in UABaseEventType)
    conditionNode.sourceNode.setValueFromSource(conditionSourceNode.readAttribute(null, AttributeIds.NodeId).value);

    // set source Name (defined in UABaseEventType)
    const displayName: LocalizedText = conditionSourceNode.readAttribute(null, AttributeIds.DisplayName).value
        .value as LocalizedText;
    conditionNode.sourceName.setValueFromSource({ dataType: DataType.String, value: displayName.text });
}

/** sets ConditionClassId/ConditionClassName and ConditionName */
function _initialize_condition_class_and_name(
    conditionNode: UAConditionImpl,
    addressSpace: AddressSpacePrivate,
    options: ConditionInitializationOptions
): void {
    // as per spec:
    /**
     *
     *  dataType: DataType.NodeId
     *
     *  As per spec OPCUA 1.03 part 9:
     *    ConditionClassId specifies in which domain this Condition is used. It is the NodeId of the
     *    corresponding ConditionClassType. See 5.9 for the definition of ConditionClass and a set of
     *    ConditionClasses defined in this standard. When using this Property for filtering, Clients have
     *    to specify all individual ConditionClassType NodeIds. The OfType operator cannot be applied.
     *    BaseConditionClassType is used as class whenever a Condition cannot be assigned to a
     *    more concrete class.
     *
     *                         BaseConditionClassType
     *                                   |
     *                      +---------------------------+----------------------------+
     *                     |                           |                             |
     *            ProcessConditionClassType  MaintenanceConditionClassType  SystemConditionClassType
     *
     *  @property conditionName
     *  @type {UAVariable}
     */
    const baseConditionClassType = addressSpace.findObjectType("ProcessConditionClassType");
    // assert(baseConditionClassType,"Expecting BaseConditionClassType to be in addressSpace");
    let conditionClassId = baseConditionClassType ? baseConditionClassType.nodeId : new NodeId();
    let conditionClassName = baseConditionClassType ? baseConditionClassType.displayName[0] : "";
    if (options.conditionClass) {
        if (typeof options.conditionClass === "string") {
            options.conditionClass = addressSpace.findObjectType(options.conditionClass);
            if (!options.conditionClass) {
                throw new Error(`cannot find condition class ${options.conditionClass}`);
            }
        }
        const conditionClassNode = addressSpace._coerceNode(options.conditionClass);
        if (!conditionClassNode) {
            throw new Error(`cannot find condition class ${options.conditionClass.toString()}`);
        }
        conditionClassId = conditionClassNode.nodeId;
        conditionClassName = conditionClassNode.displayName[0];
    }

    conditionNode.conditionClassId.setValueFromSource({
        dataType: DataType.NodeId,
        value: conditionClassId
    });

    // as per spec:
    //  ConditionClassName provides the display name of the ConditionClassType.
    conditionNode.conditionClassName.setValueFromSource({
        dataType: DataType.LocalizedText,
        value: coerceLocalizedText(conditionClassName)
    });

    // as per spec:
    /**
     *
     * dataType: DataType.String
     *
     * As per spec OPCUA 1.03 part 9:
     *   ConditionName identifies the Condition instance that the Event originated from. It can be used
     *   together with the SourceName in a user display to distinguish between different Condition
     *   instances. If a ConditionSource has only one instance of a ConditionType, and the Server has
     *   no instance name, the Server shall supply the ConditionType browse name.
     * @property conditionName
     * @type {UAVariable}
     */
    const conditionName = options.conditionName || "Unset Condition Name";
    assert(typeof conditionName === "string");
    conditionNode.conditionName.setValueFromSource({
        dataType: DataType.String,
        value: conditionName
    });

    // set SourceNode and SourceName based on HasCondition node
    const sourceNodes = conditionNode.findReferencesAsObject("HasCondition", false);
    if (sourceNodes.length) {
        assert(sourceNodes.length === 1);
        conditionNode.setSourceNode(sourceNodes[0].nodeId);
        conditionNode.setSourceName(sourceNodes[0].browseName.toString());
    }
}

/** resets the initial branch (branch 0) of the condition to its default values */
function _initialize_condition_branch0(conditionNode: UAConditionImpl): void {
    const branch0 = conditionNode.currentBranch();
    branch0.setRetain(false);
    branch0.setComment("");
    branch0.setQuality(StatusCodes.Good);
    branch0.setSeverity(0);
    branch0.setLocalTime(
        new TimeZoneDataType({
            daylightSavingInOffset: false,
            offset: 0
        })
    );
    branch0.setMessage("");

    branch0.setReceiveTime(getMinOPCUADate());
    branch0.setTime(getMinOPCUADate());
}

function _disable_method(inputArguments: VariantLike[], context: ISessionContext, callback: CallbackT<CallMethodResultOptions>) {
    assert(inputArguments.length === 0);

    const conditionNode = context.object;
    assert(conditionNode);

    /* c8 ignore start */
    if (!(conditionNode instanceof UAConditionImpl)) {
        /* c8 ignore next */
        doDebug && debugLog("conditionNode is not a UACondition ", conditionNode?.toString());
        return callback(null, {
            statusCode: StatusCodes.BadNodeIdInvalid
        });
    }
    /* c8 ignore stop */
    const statusCode = conditionNode._setEnabledState(false);
    return callback(null, {
        statusCode
    });
}

function _enable_method(inputArguments: VariantLike[], context: ISessionContext, callback: CallbackT<CallMethodResultOptions>) {
    assert(inputArguments.length === 0);
    const conditionNode = context.object;
    assert(conditionNode);

    if (!(conditionNode instanceof UAConditionImpl)) {
        return callback(null, {
            statusCode: StatusCodes.BadNodeIdInvalid
        });
    }
    const statusCode = conditionNode._setEnabledState(true);
    return callback(null, {
        statusCode
    });
}

function _condition_refresh_method(
    inputArguments: VariantLike[],
    context: ISessionContext,
    callback: CallbackT<CallMethodResultOptions>
) {
    // arguments : IntegerId SubscriptionId
    assert(inputArguments.length === 1);
    const addressSpace = context.object?.addressSpace as AddressSpacePrivate;
    /* c8 ignore start */
    if (doDebug) {
        debugLog(" ConditionType.ConditionRefresh ! subscriptionId =", inputArguments[0].toString());
    }
    /* c8 ignore stop */
    const subscriptionId = inputArguments[0].value;

    // a rejected argument is answered in the Call result, never thrown: the Call service
    // turns an exception into Bad_InternalError and the CTT reads that as a broken server
    let statusCode = _check_subscription_id_is_valid(subscriptionId, context);
    if (statusCode.isNotGood()) {
        return callback(null, { statusCode });
    }

    statusCode = _perform_condition_refresh(addressSpace, inputArguments, context);
    return callback(null, {
        statusCode
    });
}

/**
 * Who the refresh in progress is for.
 *
 * OPC 10000-9 5.5.7: the SubscriptionId argument says "which Client Subscription shall be
 * refreshed", and both halves of the bracket and the Retained Conditions replayed in between go to
 * that Subscription's Notifier MonitoredItems; 5.5.8 narrows all of it to the one MonitoredItem
 * ConditionRefresh2 names. But the bracket is raised on the Server Object and the Conditions on
 * their own nodes, and from there every Event bubbles to every event MonitoredItem of the whole
 * Server - the address space knows nothing of Subscriptions. So it publishes what the call named
 * and the MonitoredItem drops a refresh addressed elsewhere.
 *
 * The same scope carries 4.5's other half: the RefreshStart/RefreshEnd bracket "ignore[s] the
 * Event content filtering associated with a Subscription", which the MonitoredItem applies for
 * the named Subscription only.
 *
 * `null` when there is no Session behind the call (a PseudoSession, an in-process caller, a unit
 * test): nothing is named, so nothing is narrowed and nothing is bypassed.
 */
function _refresh_scope(inputArguments: VariantLike[], context: ISessionContext): ConditionRefreshScope | null {
    const subscription = context.session?.getSubscription?.(inputArguments[0]?.value);
    if (!subscription) {
        return null;
    }
    // ConditionRefresh2 names one MonitoredItem (5.5.8); ConditionRefresh names none (5.5.7)
    const monitoredItemId = inputArguments.length > 1 ? (inputArguments[1]?.value as number) : undefined;
    return { subscription, monitoredItemId };
}

function _perform_condition_refresh(addressSpace: AddressSpacePrivate, inputArguments: VariantLike[], context: ISessionContext) {
    // --- possible StatusCodes:
    //
    // Bad_SubscriptionIdInvalid  See Part 4 for the description of this result code
    //                            (checked by the caller, before we get here)
    // Bad_RefreshInProgress      See Table 74 for the description of this result code
    // Bad_UserAccessDenied       The Method was not called in the context of the Session
    //                            that owns the Subscription
    //

    /* c8 ignore start */
    if (addressSpace._condition_refresh_in_progress) {
        // a refresh operation is already in progress....
        return StatusCodes.BadRefreshInProgress;
    }
    /* c8 ignore stop */

    const server = context.object?.addressSpace.rootFolder.objects.server;
    const refreshStartEventType = addressSpace.findEventType("RefreshStartEventType");
    if (!refreshStartEventType) {
        throw new Error("cannot find RefreshStartEventType");
    }
    const refreshEndEventType = addressSpace.findEventType("RefreshEndEventType");
    if (!refreshEndEventType) {
        throw new Error("cannot find RefreshEndEventType");
    }

    addressSpace._condition_refresh_in_progress = true;
    addressSpace._condition_refresh_scope = _refresh_scope(inputArguments, context);
    try {
        server?.raiseEvent(refreshStartEventType, {});

        const _server = server as unknown as { _conditionRefresh: () => void };
        // starting from server object ..
        // evaluated all --> hasNotifier/hasEventSource -> node
        _server._conditionRefresh();

        server?.raiseEvent(refreshEndEventType, {});
    } finally {
        // whatever a condition's event handler throws, the next refresh must not be
        // answered Bad_RefreshInProgress for ever, and no later event must be taken
        // for part of a refresh
        addressSpace._condition_refresh_in_progress = false;
        addressSpace._condition_refresh_scope = null;
    }

    return StatusCodes.Good;
}

function _condition_refresh2_method(
    inputArguments: VariantLike[],
    context: ISessionContext,
    callback: CallbackT<CallMethodResultOptions>
) {
    // arguments : IntegerId SubscriptionId
    // arguments : IntegerId MonitoredItemId
    assert(inputArguments.length === 2);
    if (!context.object) {
        throw new Error("Invalid context => missing Object");
    }
    const addressSpace = context.object.addressSpace as AddressSpacePrivate;

    /* c8 ignore start */
    if (doDebug) {
        debugLog(" ConditionType.conditionRefresh2 !");
    }
    /* c8 ignore stop */

    const subscriptionId = inputArguments[0].value;
    const monitoredItemId = inputArguments[1].value;

    let statusCode = _check_subscription_id_is_valid(subscriptionId, context);
    if (statusCode.isNotGood()) {
        return callback(null, { statusCode });
    }
    statusCode = _check_monitored_item_id_is_valid(subscriptionId, monitoredItemId, context);
    if (statusCode.isNotGood()) {
        return callback(null, { statusCode });
    }

    statusCode = _perform_condition_refresh(addressSpace, inputArguments, context);
    return callback(null, {
        statusCode
    });
}

/**
 * true when both the locale and the text of the comment are empty (OPC 10000-9 5.7.3)
 * @internal
 */
export function isNullLocalizedText(comment: LocalizedTextLike | null | undefined): boolean {
    if (!comment) {
        return true;
    }
    const c = coerceLocalizedText(comment);
    return !c || (!c.text && !c.locale);
}

/**
 * A Method that changes the state of a branch (Acknowledge, Confirm, AddComment) raises a new
 * Event: its Time and ReceiveTime are the time of that change, not the time of the previous Event.
 * @internal
 */
export function stampEventTime(branch: ConditionSnapshot, time: Date = new Date()): void {
    branch.setTime(time);
    branch.setReceiveTime(time);
}

function _add_comment_method(
    inputArguments: VariantLike[],
    context: ISessionContext,
    callback: CallbackT<CallMethodResultOptions>
) {
    //
    // The AddComment Method is used to apply a comment to a specific state of a Condition
    // instance. Normally, the NodeId of the Object instance is passed as the ObjectId to the Call
    // Service. However, some Servers do not expose Condition instances in the AddressSpace.
    // Therefore, all Servers shall also allow Clients to call the AddComment Method by specifying
    // ConditionId as the ObjectId. The Method cannot be called with an ObjectId of the
    // ConditionType Node.
    // Signature
    //   - EventId EventId identifying a particular Event Notification where a state was reported for a
    //             Condition.
    //   - Comment A localized text to be applied to the Condition.
    //
    // AlwaysGeneratesEvent  AuditConditionCommentEventType
    //
    UAConditionImplBase.with_condition_method(
        inputArguments,
        context,
        callback,
        (conditionEventId: ByteString, comment: LocalizedText, branch: ConditionSnapshot, conditionNode: UAConditionImpl) => {
            assert(Array.isArray(inputArguments));
            assert(Buffer.isBuffer(conditionEventId) || conditionEventId === null);
            assert(branch instanceof ConditionSnapshotImpl);
            // OPC 10000-9 5.7.3: a NULL comment is ignored, the existing comment remains unchanged
            if (!isNullLocalizedText(comment)) {
                branch.setComment(comment);
            }

            const sourceName = "Method/AddComment";

            conditionNode._raiseAuditConditionCommentEvent(sourceName, conditionEventId, comment);

            // raise new event
            stampEventTime(branch);
            conditionNode.raiseConditionEvent(branch, true);

            /**
             * raised when the  branch has been added a comment
             * @event addComment
             * @param  conditionEventId   NodeId|null
             * @param  comment   {LocalizedText}
             * @param  branch    {ConditionSnapshot}
             */
            conditionNode.emit("addComment", conditionEventId, comment, branch);

            return StatusCodes.Good;
        }
    );
}

function sameBuffer(b1: Buffer | null, b2: Buffer | null) {
    if (!b1 && !b2) {
        return true;
    }
    if (b1 && !b2) {
        return false;
    }
    if (!b1 && b2) {
        return false;
    }
    assert(b1 instanceof Buffer);
    assert(b2 instanceof Buffer);
    if (b1?.length !== b2?.length) {
        return false;
    }
    /*
        var bb1 = (Buffer.from(b1)).toString("hex");
        var bb2 = (Buffer.from(b2)).toString("hex");
        return bb1 === bb2;
    */
    const n = b1?.length || 0;
    for (let i = 0; i < n; i++) {
        if (b1?.[i] !== b2?.[i]) {
            return false;
        }
    }
    return true;
}

function _create_new_branch_id() {
    return makeNodeId(randomGuid(), 1);
}

function _install_condition_variable_type<T, DT extends DataType>(node: UAConditionVariable<T, DT>) {
    // from spec 1.03 : 5.3 condition variables
    // However,  a change in their value is considered important and supposed to trigger
    // an Event Notification. These information elements are called ConditionVariables.
    if (node.sourceTimestamp) {
        node.sourceTimestamp.accessLevel = makeAccessLevelFlag("CurrentRead");
    } else {
        console.warn("cannot find node.sourceTimestamp", node.browseName.toString());
    }
    node.accessLevel = makeAccessLevelFlag("CurrentRead");
}

/**
 * @param node {BaseNode}
 * @param key {String}
 * @return {BaseNode}
 * @private
 *
 * @example
 *
 *     var node  = _getComposite(node,"enabledState.id");
 *
 */
function _getCompositeKey(node: BaseNode, key: string): UAVariableImpl {
    let cur: BaseNode = node;
    for (const e of key.split(".")) {
        const next = resolveChildAccessor(cur, e);
        /* c8 ignore start */
        if (!next) {
            throw new Error(` cannot extract '${key}' from ${node.browseName.toString()}`);
        }
        /* c8 ignore stop */
        cur = next;
    }
    return cur as UAVariableImpl;
}

/**
 * verify that the subscription id belongs to the session that make the call.
 * @param subscriptionId {Number}
 * @param context {Object}
 * @private
 */
function _check_subscription_id_is_valid(subscriptionId: number, context: ISessionContext): StatusCode {
    // Part 9 5.5.7: Bad_SubscriptionIdInvalid when the SubscriptionId is not one of the
    // calling Session's. A Subscription of another Session is not reachable from this one
    // (Part 4: SubscriptionIds are Session-scoped), so it gets the same answer.
    const session = context.session;
    if (!session || typeof session.getSubscription !== "function") {
        // no Session behind the call (an in-process caller, a PseudoSession, a unit test):
        // there is nothing to check the argument against
        return StatusCodes.Good;
    }
    return session.getSubscription(subscriptionId) ? StatusCodes.Good : StatusCodes.BadSubscriptionIdInvalid;
}

/**
 * ConditionRefresh2 (Part 9 5.5.8): the MonitoredItemId must name a MonitoredItem of the
 * given Subscription, else Bad_MonitoredItemIdInvalid. Call after
 * _check_subscription_id_is_valid, which has established that the Subscription is ours.
 * @private
 */
function _check_monitored_item_id_is_valid(subscriptionId: number, monitoredItemId: number, context: ISessionContext): StatusCode {
    const session = context.session;
    if (!session || typeof session.getSubscription !== "function") {
        return StatusCodes.Good;
    }
    const subscription = session.getSubscription(subscriptionId);
    if (!subscription) {
        return StatusCodes.BadSubscriptionIdInvalid;
    }
    return subscription.getMonitoredItem(monitoredItemId) ? StatusCodes.Good : StatusCodes.BadMonitoredItemIdInvalid;
}

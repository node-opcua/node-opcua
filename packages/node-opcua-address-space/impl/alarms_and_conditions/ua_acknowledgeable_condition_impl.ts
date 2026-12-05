/**
 * @module node-opcua-address-space.AlarmsAndConditions
 */

import type {
    INamespace,
    ISessionContext,
    ListenerSignature,
    RaiseEventData,
    UAEventType,
    UAMethod
} from "node-opcua-address-space-base";
import { assert } from "node-opcua-assert";
import { coerceLocalizedText, LocalizedText, type LocalizedTextLike } from "node-opcua-data-model";
import { make_debugLog } from "node-opcua-debug";
import { NodeId, sameNodeId } from "node-opcua-nodeid";
import type { UAAcknowledgeableCondition_Base } from "node-opcua-nodeset-ua";
import type { CallMethodResultOptions } from "node-opcua-service-call";
import { type CallbackT, type StatusCode, StatusCodes } from "node-opcua-status-code";
import { DataType, type VariantLike, type VariantOptions } from "node-opcua-variant";
import type { ConditionSnapshot } from "../../api/interfaces/alarms_and_conditions/condition_snapshot.js";
import type { InstantiateAlarmConditionOptions } from "../../api/interfaces/alarms_and_conditions/instantiate_alarm_condition_options.js";
import type { UAAcknowledgeableConditionEx } from "../../api/interfaces/alarms_and_conditions/ua_acknowledgeable_condition_ex.js";
import type { UAConditionEvents } from "../../api/interfaces/alarms_and_conditions/ua_condition_ex.js";
import type { UATwoStateVariableEx } from "../../api/ua_two_state_variable_ex.js";
import type { AddressSpacePrivate } from "../address_space_private.js";
import { _install_TwoStateVariable_machinery } from "../state_machine/ua_two_state_variable.js";
import { ConditionSnapshotImpl } from "./condition_snapshot_impl.js";
import { isNullLocalizedText, stampEventTime, type UAConditionImpl, UAConditionImplBase } from "./ua_condition_impl.js";

const debugLog = make_debugLog("ua_acknowledgeable_condition_impl");
const doDebug = false;

export interface UAAcknowegeableConditionEvents extends UAConditionEvents {
    acknowledged: (eventId: Buffer | null, comment: LocalizedText | null, branch: ConditionSnapshot) => void;
    confirmed: (eventId: Buffer | null, comment: LocalizedText | null, branch: ConditionSnapshot) => void;
}
/** @internal */
export class UAAcknowledgeableConditionImplBase<
        T extends UAAcknowegeableConditionEvents & ListenerSignature<T> = UAAcknowegeableConditionEvents
    >
    extends UAConditionImplBase<T>
    implements UAAcknowledgeableConditionEx<T>
{
    /**
     * Installed as child nodes by the address space, not assigned here - hence `declare`.
     * The event and condition properties come from the base classes.
     */
    declare public readonly ackedState: UATwoStateVariableEx;
    declare public readonly confirmedState?: UATwoStateVariableEx;
    declare public readonly acknowledge: UAMethod;
    declare public readonly confirm?: UAMethod;

    /**
     */

    public static instantiate(
        namespace: INamespace,
        conditionTypeId: UAEventType | NodeId | string,
        options: InstantiateAlarmConditionOptions,
        data?: Record<string, VariantOptions>
    ): UAAcknowledgeableConditionImpl {
        const conditionNode = UAConditionImplBase.instantiate(
            namespace,
            conditionTypeId,
            options,
            data
        ) as UAAcknowledgeableConditionImpl;

        return _initialize_acknowledgeable_condition_node(conditionNode);
    }

    public static install_method_handle_on_type(addressSpace: AddressSpacePrivate): void {
        const acknowledgeableConditionType = addressSpace.findEventType(
            "AcknowledgeableConditionType"
        ) as unknown as UAAcknowledgeableCondition_Base;
        assert(acknowledgeableConditionType !== null);
        acknowledgeableConditionType.acknowledge.bindMethod(_acknowledge_method);
        acknowledgeableConditionType.confirm?.bindMethod(_confirm_method);
    }

    public _raiseAuditConditionAcknowledgeEvent(branch: ConditionSnapshot): void {
        // raise the AuditConditionAcknowledgeEventType
        const eventData: RaiseEventData = {
            actionTimeStamp: { dataType: DataType.DateTime, value: new Date() },
            // xx branchId: branch.branchId.readValue().value,

            // AuditEventType
            clientAuditEntryId: {
                dataType: DataType.Null
            },

            clientUserId: {
                dataType: DataType.Null
            },

            // The ConditionEventId field shall contain the id of the event for which the comment was added
            conditionEventId: { dataType: DataType.ByteString, value: branch.getEventId() },

            // The Comment contains the actual comment that was added
            comment: { dataType: DataType.LocalizedText, value: branch.getComment() },

            inputArguments: {
                dataType: DataType.Null
            },
            methodId: {
                dataType: DataType.Null
            },
            serverId: {
                dataType: DataType.Null
            },
            status: {
                dataType: DataType.StatusCode,
                value: StatusCodes.Good
            }
        };
        this.raiseEvent("AuditConditionAcknowledgeEventType", eventData);
    }

    public _raiseAuditConditionConfirmEvent(branch: ConditionSnapshot): void {
        // raise the AuditConditionConfirmEventType
        const eventData: RaiseEventData = {
            actionTimeStamp: { dataType: DataType.DateTime, value: new Date() },

            // ConditionEventId The ConditionEventId field shall contain the id of the Event that was confirmed
            conditionEventId: { dataType: DataType.ByteString, value: branch.getEventId() },
            // xx branchId: branch.branchId.readValue().value,

            // AuditEventType
            clientAuditEntryId: {
                dataType: DataType.Null
            },
            clientUserId: {
                dataType: DataType.Null
            },
            comment: { dataType: DataType.LocalizedText, value: branch.getComment() },
            inputArguments: {
                dataType: DataType.Null
            },
            methodId: {
                dataType: DataType.Null
            },
            serverId: {
                dataType: DataType.Null
            },
            status: {
                dataType: DataType.StatusCode,
                value: StatusCodes.Good
            }
        };
        this.raiseEvent("AuditConditionConfirmEventType", eventData);
    }

    /**
     * Recompute the Retain flag of a branch once it has been acknowledged or confirmed.
     *
     * OPC 10000-9 5.5.2: Retain is true while the Condition is of interest to a client.
     * - trunk (current branch): retained while the alarm is active or still waits for an
     *   acknowledge or a confirm. Other branches carry their own Retain.
     * - other branches: no longer retained once acknowledged and (if any) confirmed.
     */
    private _updateRetainAfterAckOrConfirm(branch: ConditionSnapshot): void {
        const waitingForConfirm = !!this.confirmedState && !branch.getConfirmedState();
        let retain = waitingForConfirm;
        if (sameNodeId(branch.getBranchId(), NodeId.nullNodeId)) {
            const isActive = !!(this as unknown as { activeState?: unknown }).activeState && branch.getActiveState();
            retain = isActive || !branch.getAckedState() || waitingForConfirm;
        }
        branch.setRetain(retain);
    }

    public _acknowledge_branch(
        conditionEventId: Buffer,
        comment: string | LocalizedTextLike | LocalizedText,
        branch: ConditionSnapshot,
        message: string
    ): StatusCode {
        assert(typeof message === "string");

        const statusCode = (branch as ConditionSnapshotImpl)._setAckedState(true, conditionEventId, comment);
        if (statusCode.isNotGood()) {
            return statusCode;
        }

        if (this.confirmedState) {
            // alarm has a confirmed state !
            // we should be waiting for confirmation now
            branch.setConfirmedState(false);
        }
        this._updateRetainAfterAckOrConfirm(branch);

        // OPC 10000-9 5.7.3: a NULL comment is ignored, the existing comment remains unchanged
        if (!isNullLocalizedText(comment)) {
            branch.setComment(comment);
        }

        stampEventTime(branch);
        this.raiseNewBranchState(branch);

        this._raiseAuditConditionAcknowledgeEvent(branch);

        /**
         * @event acknowledged
         * @param  eventId   {Buffer|null}
         * @param  comment   {LocalizedText}
         * @param  branch    {ConditionSnapshot}
         * raised when the alarm branch has been acknowledged
         */
        (this as UAAcknowledgeableConditionImplBase).emit("acknowledged", conditionEventId, coerceLocalizedText(comment), branch);

        return StatusCodes.Good;
    }

    /**
     * @param conditionEventId The ConditionEventId field shall contain the id of the Event that was conformed
     * @private
     */
    public _confirm_branch(
        conditionEventId: Buffer,
        comment: string | LocalizedTextLike,
        branch: ConditionSnapshot,
        message: string
    ): void {
        assert(typeof message === "string");
        assert(comment instanceof LocalizedText);

        // xx var eventId = branch.getEventId();
        assert(branch.getEventId().toString("hex") === conditionEventId.toString("hex"));
        branch.setConfirmedState(true);

        this._updateRetainAfterAckOrConfirm(branch);
        // OPC 10000-9 5.7.3: a NULL comment is ignored, the existing comment remains unchanged
        if (!isNullLocalizedText(comment)) {
            branch.setComment(comment);
        }

        this._raiseAuditConditionCommentEvent(message, conditionEventId, comment);
        this._raiseAuditConditionConfirmEvent(branch);

        stampEventTime(branch);
        this.raiseNewBranchState(branch);

        /**
         * @event confirmed
         * @param  eventId
         * @param  comment
         * @param  eventId
         * raised when the alarm branch has been confirmed
         */
        (this as UAAcknowledgeableConditionImplBase).emit("confirmed", conditionEventId, coerceLocalizedText(comment), branch);
    }

    /**
     *
     */
    public autoConfirmBranch(branch: ConditionSnapshot, comment: LocalizedTextLike): void {
        assert(branch instanceof ConditionSnapshotImpl);
        if (!this.confirmedState) {
            // no confirmedState => ignoring
            return;
        }
        assert(!branch.getConfirmedState(), "already confirmed ?");
        const conditionEventId = branch.getEventId();

        /* c8 ignore next */
        doDebug && debugLog("autoConfirmBranch getAckedState ", branch.getAckedState());
        this._confirm_branch(conditionEventId, comment, branch, "Server/Confirm");
    }

    /**
     *
     */
    public acknowledgeAndAutoConfirmBranch(branch: ConditionSnapshot, comment: string | LocalizedTextLike | LocalizedText): void {
        comment = LocalizedText.coerce(comment) as LocalizedText;
        const conditionEventId = branch.getEventId();
        branch.setRetain(false);
        this._acknowledge_branch(conditionEventId, comment, branch, "Server/Acknowledge");
        this.autoConfirmBranch(branch, comment);
    }
}

/** @internal */
export type UAAcknowledgeableConditionImpl = UAAcknowledgeableConditionImplBase;
/** @internal */
export const UAAcknowledgeableConditionImpl = UAAcknowledgeableConditionImplBase;

function _acknowledge_method(
    inputArguments: VariantLike[],
    context: ISessionContext,
    callback: CallbackT<CallMethodResultOptions>
) {
    UAConditionImplBase.with_condition_method(
        inputArguments,
        context,
        callback,
        (conditionEventId: Buffer, comment: LocalizedText, branch: ConditionSnapshot, conditionNode: UAConditionImpl) => {
            const ackConditionNode = conditionNode as unknown as UAAcknowledgeableConditionImplBase;
            // precondition checking
            assert(!conditionEventId || conditionEventId instanceof Buffer, "must have a valid eventId or  null");
            assert(comment instanceof LocalizedText, "expecting a comment as LocalizedText");
            assert(conditionNode instanceof UAAcknowledgeableConditionImpl);
            return ackConditionNode._acknowledge_branch(conditionEventId, comment, branch, "Method/Acknowledged");
        }
    );
}

/*
 *
 * param inputArguments {Variant[]}
 * param context        {Object}
 * param callback       {Function}
 *
 * @private
 */
function _confirm_method(inputArguments: VariantLike[], context: ISessionContext, callback: CallbackT<CallMethodResultOptions>) {
    UAConditionImplBase.with_condition_method(
        inputArguments,
        context,
        callback,
        (eventId: Buffer, comment: LocalizedText, branch: ConditionSnapshot, conditionNode: UAConditionImpl) => {
            assert(eventId instanceof Buffer);
            assert(branch.getEventId() instanceof Buffer);
            assert(branch.getEventId().toString("hex") === eventId.toString("hex"));

            const ackConditionNode = conditionNode as unknown as UAAcknowledgeableConditionImplBase;
            if (branch.getConfirmedState()) {
                return StatusCodes.BadConditionBranchAlreadyConfirmed;
            }
            ackConditionNode._confirm_branch(eventId, comment, branch, "Method/Confirm");
            return StatusCodes.Good;
        }
    );
}

/**
 * The acknowledgeable half of a condition's wiring, shared by {@link UAAcknowledgeableConditionImplBase.instantiate}
 * and by the promotion of an existing node, so neither route can drift from the other.
 *
 * @internal
 */
export function _initialize_acknowledgeable_condition_node(
    conditionNode: UAAcknowledgeableConditionImpl
): UAAcknowledgeableConditionImpl {
    Object.setPrototypeOf(conditionNode, UAAcknowledgeableConditionImpl.prototype);

    // ----------------------- Install Acknowledge-able Condition stuff
    // install ackedState - Mandatory
    /**
     * @property ackedState
     * @type TwoStateVariable
     */
    _install_TwoStateVariable_machinery(conditionNode.ackedState, {
        falseState: "Unacknowledged",
        trueState: "Acknowledged"
    });

    /**
     * @property acknowledge
     * @type UAMethod
     */
    conditionNode.acknowledge.bindMethod(_acknowledge_method);

    // install confirmedState - Optional
    /**
     * @property confirmedState
     * @type TwoStateVariable
     */
    if (conditionNode.confirmedState) {
        _install_TwoStateVariable_machinery(conditionNode.confirmedState, {
            falseState: "Unconfirmed",
            trueState: "Confirmed"
        });
    }

    // install confirm Method - Optional
    /**
     * @property confirm
     * @type UAMethod
     */
    if (conditionNode.confirm) {
        conditionNode.confirm.bindMethod(_confirm_method);
    }
    assert(conditionNode instanceof UAAcknowledgeableConditionImpl);
    return conditionNode;
}

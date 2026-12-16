/**
 * @module node-opcua-address-space.AlarmsAndConditions
 */

import { assert } from "node-opcua-assert";
import type { NodeId } from "node-opcua-nodeid";
import type { VariantOptions } from "node-opcua-variant";
import type {
    InstallSetPointOptions,
    SetPointSupport
} from "../../api/interfaces/alarms_and_conditions/install_setpoint_options.js";
import type { InstantiateExclusiveLimitAlarmOptions } from "../../api/interfaces/alarms_and_conditions/instantiate_exclusive_limit_alarm_options.js";
import type { UAExclusiveDeviationAlarmEx } from "../../api/interfaces/alarms_and_conditions/ua_exclusive_deviation_alarm_ex.js";

import type { NamespacePrivate } from "../namespace_private.js";
import { DeviationAlarmMixin } from "./deviation_alarm_base.js";

import { UAExclusiveLimitAlarmImpl, UAExclusiveLimitAlarmImplBase } from "./ua_exclusive_limit_alarm_impl.js";
import { UALimitAlarmImpl } from "./ua_limit_alarm_impl.js";

/** @internal */
export class UAExclusiveDeviationAlarmImplBase
    extends DeviationAlarmMixin(UAExclusiveLimitAlarmImplBase)
    implements UAExclusiveDeviationAlarmEx
{
    public static instantiate(
        namespace: NamespacePrivate,
        type: string | NodeId,
        options: InstantiateExclusiveLimitAlarmOptions & InstallSetPointOptions,
        data?: Record<string, VariantOptions>
    ): UAExclusiveDeviationAlarmImpl {
        const addressSpace = namespace.addressSpace;

        const exclusiveDeviationAlarmType = addressSpace.findEventType("ExclusiveDeviationAlarmType");
        /* c8 ignore start */
        if (!exclusiveDeviationAlarmType) {
            throw new Error("cannot find ExclusiveDeviationAlarmType");
        }
        /* c8 ignore stop */

        assert(type === exclusiveDeviationAlarmType.browseName.toString());

        const alarm = UAExclusiveLimitAlarmImplBase.instantiate(
            namespace,
            type,
            options,
            data
        ) as unknown as UAExclusiveDeviationAlarmImplBase;
        Object.setPrototypeOf(alarm, UAExclusiveDeviationAlarmImpl.prototype);
        assert(alarm instanceof UAExclusiveDeviationAlarmImpl);
        assert(alarm instanceof UAExclusiveLimitAlarmImpl);
        assert(alarm instanceof UALimitAlarmImpl);

        alarm._install_setpoint(options);

        return alarm as UAExclusiveDeviationAlarmImpl;
    }
    public setStateBasedOnInputValue(value: number): void {
        const setpointValue = this.getSetpointValue();
        if (setpointValue === null) {
            return;
        }
        assert(Number.isFinite(setpointValue));
        // call base class implementation
        UAExclusiveLimitAlarmImpl.prototype.setStateBasedOnInputValue.call(this, value - setpointValue);
    }
}
/** @internal */
export type UAExclusiveDeviationAlarmImpl = UAExclusiveDeviationAlarmImplBase;
/** @internal */
export const UAExclusiveDeviationAlarmImpl = UAExclusiveDeviationAlarmImplBase;
export interface UAExclusiveDeviationAlarmHelper extends SetPointSupport {}

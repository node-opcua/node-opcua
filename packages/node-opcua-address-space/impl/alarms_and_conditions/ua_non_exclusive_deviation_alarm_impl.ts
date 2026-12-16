/**
 * @module node-opcua-address-space.AlarmsAndConditions
 */

import type { UAVariableT } from "node-opcua-address-space-base";
import { assert } from "node-opcua-assert";
import type { NodeId } from "node-opcua-nodeid";
import type { DataType, VariantOptions } from "node-opcua-variant";
import type { InstallSetPointOptions } from "../../api/interfaces/alarms_and_conditions/install_setpoint_options.js";
import type { InstantiateLimitAlarmOptions } from "../../api/interfaces/alarms_and_conditions/instantiate_limit_alarm_options.js";
import type { UANonExclusiveDeviationAlarmEx } from "../../api/interfaces/alarms_and_conditions/ua_non_exclusive_deviation_alarm_ex.js";
import type { NamespacePrivate } from "../namespace_private.js";
import { DeviationAlarmMixin } from "./deviation_alarm_base.js";
import { UALimitAlarmImpl } from "./ua_limit_alarm_impl.js";
import { UANonExclusiveLimitAlarmImpl, UANonExclusiveLimitAlarmImplBase } from "./ua_non_exclusive_limit_alarm_impl.js";

/** @internal */
export class UANonExclusiveDeviationAlarmImplBase
    extends DeviationAlarmMixin(UANonExclusiveLimitAlarmImplBase)
    implements UANonExclusiveDeviationAlarmEx
{
    // required here, though the mixin declares it optional
    declare public readonly setpointNodeNode: UAVariableT<number, DataType.Double> | UAVariableT<number, DataType.Float>;

    public static instantiate(
        namespace: NamespacePrivate,
        type: string | NodeId,
        options: InstantiateLimitAlarmOptions & InstallSetPointOptions,
        data?: Record<string, VariantOptions>
    ): UANonExclusiveDeviationAlarmImpl {
        const addressSpace = namespace.addressSpace;

        const nonExclusiveDeviationAlarmType = addressSpace.findEventType("NonExclusiveDeviationAlarmType");
        /* c8 ignore start */
        if (!nonExclusiveDeviationAlarmType) {
            throw new Error("cannot find ExclusiveDeviationAlarmType");
        }
        /* c8 ignore stop */
        assert(type === nonExclusiveDeviationAlarmType.browseName.toString());

        const alarm = UANonExclusiveLimitAlarmImplBase.instantiate(
            namespace,
            type,
            options,
            data
        ) as UANonExclusiveDeviationAlarmImpl;
        Object.setPrototypeOf(alarm, UANonExclusiveDeviationAlarmImpl.prototype);

        assert(alarm instanceof UANonExclusiveDeviationAlarmImpl);
        assert(alarm instanceof UANonExclusiveLimitAlarmImpl);
        assert(alarm instanceof UALimitAlarmImpl);

        alarm._install_setpoint(options);

        return alarm;
    }
    public setStateBasedOnInputValue(value: number): void {
        const setpointValue = this.getSetpointValue();
        if (setpointValue === null) {
            throw new Error("Cannot access setpoint Value");
        }
        assert(Number.isFinite(setpointValue), "expecting a valid setpoint value");
        // call base class implementation
        super.setStateBasedOnInputValue(value - setpointValue);
    }
}

/** @internal */
export type UANonExclusiveDeviationAlarmImpl = UANonExclusiveDeviationAlarmImplBase;
/** @internal */
export const UANonExclusiveDeviationAlarmImpl = UANonExclusiveDeviationAlarmImplBase;

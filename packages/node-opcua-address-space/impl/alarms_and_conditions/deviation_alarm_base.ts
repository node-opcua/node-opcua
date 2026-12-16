/**
 * @module node-opcua-address-space.AlarmsAndConditions
 */

import type { IAddressSpace, UAVariableT } from "node-opcua-address-space-base";
import type { DataValue } from "node-opcua-data-value";
import type { NodeId } from "node-opcua-nodeid";
import type { DataType } from "node-opcua-variant";
import type { DeviationStuff } from "../../api/interfaces/alarms_and_conditions/deviation_stuff.js";
import type { InstallSetPointOptions } from "../../api/interfaces/alarms_and_conditions/install_setpoint_options.js";
import {
    deviationAlarmGetSetpointNodeNode,
    deviationAlarmGetSetpointValue,
    deviationAlarmInstallSetpoint,
    deviationAlarmOnSetpointDataValueChange
} from "./deviation_alarm_helper.js";

// biome-ignore lint/suspicious/noExplicitAny: a TS mixin base must have a single any[] rest constructor
type Constructor<T> = new (...args: any[]) => T;

/** what the deviation helpers need from the limit-alarm base the mixin is applied to */
export interface DeviationAlarmBase {
    readonly addressSpace: IAddressSpace;
    _setStateBasedOnInputValue(value: unknown): void;
    getInputNodeValue(): number | null;
}

/**
 * The members every deviation alarm shares, mixed into the exclusive and non-exclusive limit
 * alarm bases: the setpoint accessors, the value-change hook and the install step. Both
 * deviation alarm classes used to carry this same block; the mixin keeps them in one place.
 */
export function DeviationAlarmMixin<TBase extends Constructor<DeviationAlarmBase>>(Base: TBase) {
    return class extends Base {
        /** installed as child nodes by the address space, not assigned here - hence `declare` */
        declare public readonly setpointNode: UAVariableT<NodeId, DataType.NodeId>;
        declare public readonly setpointNodeNode?: UAVariableT<number, DataType.Double> | UAVariableT<number, DataType.Float>;

        public getSetpointNodeNode(): UAVariableT<number, DataType.Double> | UAVariableT<number, DataType.Float> | undefined {
            return deviationAlarmGetSetpointNodeNode.call(this as unknown as DeviationStuff);
        }

        public getSetpointValue(): number | null {
            return deviationAlarmGetSetpointValue.call(this as unknown as DeviationStuff);
        }

        /**
         * What the alarm does when the value of its setpoint node changes: re-evaluate the state
         * of the alarm against the new setpoint, since the deviation it watches has just moved.
         */
        public onSetpointDataValueChange(dataValue: DataValue): void {
            deviationAlarmOnSetpointDataValueChange.call(this as unknown as DeviationStuff, dataValue);
        }

        /**
         * @deprecated assign {@link onSetpointDataValueChange} instead; this delegates to it.
         */
        public _onSetpointDataValueChange(dataValue: DataValue): void {
            this.onSetpointDataValueChange(dataValue);
        }

        public _install_setpoint(options: InstallSetPointOptions): void {
            deviationAlarmInstallSetpoint.call(this as unknown as DeviationStuff, options);
        }
    };
}

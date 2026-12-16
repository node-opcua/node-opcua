/**
 * @module node-opcua-address-space
 *
 * NamespaceImpl methods moved out of the class as `this:`-typed functions, so the class file
 * keeps only what is genuinely about the node itself. Delegates in the class call these.
 */

import type { UAEventType } from "node-opcua-address-space-base";
import type { NodeId } from "node-opcua-nodeid";
import type { VariantOptions } from "node-opcua-variant";
import type {
    InstantiateAlarmConditionOptions,
    InstantiateLimitAlarmOptions,
    InstantiateOffNormalAlarmOptions
} from "../api/index.js";
import type { InstantiateConditionOptions } from "../api/interfaces/alarms_and_conditions/instantiate_condition_options.js";
import type { InstantiateExclusiveDeviationAlarmOptions } from "../api/interfaces/alarms_and_conditions/instantiate_exclusive_deviation_alarm_options.js";
import type { InstantiateNonExclusiveDeviationAlarmOptions } from "../api/interfaces/alarms_and_conditions/instantiate_non_exclusive_deviation_alarm_options.js";
import type { InstantiateNonExclusiveLimitAlarmOptions } from "../api/interfaces/alarms_and_conditions/instantiate_non_exclusive_limit_alarm_options.js";
import type { UAAlarmConditionEx } from "../api/interfaces/alarms_and_conditions/ua_alarm_condition_ex.js";
import type { UAConditionEx } from "../api/interfaces/alarms_and_conditions/ua_condition_ex.js";
import type { UADiscreteAlarmEx } from "../api/interfaces/alarms_and_conditions/ua_discrete_alarm_ex.js";
import type { UAExclusiveDeviationAlarmEx } from "../api/interfaces/alarms_and_conditions/ua_exclusive_deviation_alarm_ex.js";
import type { UAExclusiveLimitAlarmEx } from "../api/interfaces/alarms_and_conditions/ua_exclusive_limit_alarm_ex.js";
import type { UALimitAlarmEx } from "../api/interfaces/alarms_and_conditions/ua_limit_alarm_ex.js";
import type { UANonExclusiveDeviationAlarmEx } from "../api/interfaces/alarms_and_conditions/ua_non_exclusive_deviation_alarm_ex.js";
import type { UANonExclusiveLimitAlarmEx } from "../api/interfaces/alarms_and_conditions/ua_non_exclusive_limit_alarm_ex.js";
import {
    type UAAcknowledgeableConditionImpl,
    UAAcknowledgeableConditionImplBase,
    UAAlarmConditionImplBase,
    UAConditionImplBase,
    UADiscreteAlarmImplBase
} from "./alarms_and_conditions/index.js";
import { UAExclusiveDeviationAlarmImplBase } from "./alarms_and_conditions/ua_exclusive_deviation_alarm_impl.js";
import { UAExclusiveLimitAlarmImplBase } from "./alarms_and_conditions/ua_exclusive_limit_alarm_impl.js";
import { UALimitAlarmImplBase } from "./alarms_and_conditions/ua_limit_alarm_impl.js";
import { UANonExclusiveDeviationAlarmImplBase } from "./alarms_and_conditions/ua_non_exclusive_deviation_alarm_impl.js";
import { UANonExclusiveLimitAlarmImplBase } from "./alarms_and_conditions/ua_non_exclusive_limit_alarm_impl.js";
import { type UAOffNormalAlarmEx, UAOffNormalAlarmImplBase } from "./alarms_and_conditions/ua_off_normal_alarm_impl.js";
import type { NamespaceImpl } from "./namespace_impl.js";

export function instantiateCondition(
    this: NamespaceImpl,
    conditionTypeId: UAEventType | NodeId | string,
    options: InstantiateConditionOptions,
    data: Record<string, VariantOptions>
): UAConditionEx {
    return UAConditionImplBase.instantiate(this, conditionTypeId, options, data);
}

export function instantiateAcknowledgeableCondition(
    this: NamespaceImpl,
    conditionTypeId: UAEventType | NodeId | string,
    options: InstantiateAlarmConditionOptions,
    data?: Record<string, VariantOptions>
): UAAcknowledgeableConditionImpl {
    return UAAcknowledgeableConditionImplBase.instantiate(this, conditionTypeId, options, data);
}

export function instantiateAlarmCondition(
    this: NamespaceImpl,
    alarmConditionTypeId: UAEventType | NodeId | string,
    options: InstantiateAlarmConditionOptions,
    data?: Record<string, VariantOptions>
): UAAlarmConditionEx {
    return UAAlarmConditionImplBase.instantiate(this, alarmConditionTypeId, options, data);
}

export function instantiateLimitAlarm(
    this: NamespaceImpl,
    limitAlarmTypeId: UAEventType | NodeId | string,
    options: InstantiateLimitAlarmOptions,
    data?: Record<string, VariantOptions>
): UALimitAlarmEx {
    return UALimitAlarmImplBase.instantiate(this, limitAlarmTypeId, options, data);
}

export function instantiateExclusiveLimitAlarm(
    this: NamespaceImpl,
    exclusiveLimitAlarmTypeId: UAEventType | NodeId | string,
    options: InstantiateLimitAlarmOptions,
    data?: Record<string, VariantOptions>
): UAExclusiveLimitAlarmEx {
    return UAExclusiveLimitAlarmImplBase.instantiate(this, exclusiveLimitAlarmTypeId, options, data);
}

export function instantiateExclusiveDeviationAlarm(
    this: NamespaceImpl,
    options: InstantiateExclusiveDeviationAlarmOptions,
    data?: Record<string, VariantOptions>
): UAExclusiveDeviationAlarmEx {
    return UAExclusiveDeviationAlarmImplBase.instantiate(this, "ExclusiveDeviationAlarmType", options, data);
}

export function instantiateNonExclusiveLimitAlarm(
    this: NamespaceImpl,
    nonExclusiveLimitAlarmTypeId: UAEventType | NodeId | string,
    options: InstantiateNonExclusiveLimitAlarmOptions,
    data?: Record<string, VariantOptions>
): UANonExclusiveLimitAlarmEx {
    return UANonExclusiveLimitAlarmImplBase.instantiate(this, nonExclusiveLimitAlarmTypeId, options, data);
}

export function instantiateNonExclusiveDeviationAlarm(
    this: NamespaceImpl,
    options: InstantiateNonExclusiveDeviationAlarmOptions,
    data?: Record<string, VariantOptions>
): UANonExclusiveDeviationAlarmEx {
    return UANonExclusiveDeviationAlarmImplBase.instantiate(this, "NonExclusiveDeviationAlarmType", options, data);
}

export function instantiateDiscreteAlarm(
    this: NamespaceImpl,
    discreteAlarmType: UAEventType | NodeId | string,
    options: InstantiateAlarmConditionOptions,
    data?: Record<string, VariantOptions>
): UADiscreteAlarmEx {
    return UADiscreteAlarmImplBase.instantiate(this, discreteAlarmType, options, data);
}

export function instantiateOffNormalAlarm(
    this: NamespaceImpl,
    options: InstantiateOffNormalAlarmOptions,
    data?: Record<string, VariantOptions>
): UAOffNormalAlarmEx {
    return UAOffNormalAlarmImplBase.instantiate(this, "OffNormalAlarmType", options, data);
}

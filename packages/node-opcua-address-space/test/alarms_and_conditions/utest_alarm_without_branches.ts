import { coerceLocalizedText, type LocalizedText } from "node-opcua-data-model";
import { NodeId } from "node-opcua-nodeid";
import { StatusCodes } from "node-opcua-status-code";
import { DataType, type VariantLike } from "node-opcua-variant";
import should from "should";
import {
    type AddressSpace,
    ConditionInfoImpl,
    SessionContext,
    type UAAlarmConditionEx,
    type UAEventType,
    type UAObject
} from "../../dist/api/index.js";
import type { MochaSuiteEx } from "./test_alarms_and_conditions.js";

/**
 * An alarm created with supportsBranches: false never creates a branch (OPC 10000-9, 5.5.2)
 */
export function utest_alarm_without_branches(test: MochaSuiteEx): void {
    describe("Alarm without branches (supportsBranches: false)", () => {
        let addressSpace: AddressSpace;
        let source: UAObject;
        let counter = 0;
        before(() => {
            addressSpace = test.addressSpace;
            source = test.source;
        });

        function makeAlarm(withConfirm: boolean, supportsBranches?: boolean): UAAlarmConditionEx {
            const alarm = addressSpace.getOwnNamespace().instantiateAlarmCondition("AlarmConditionType", {
                browseName: `NoBranchAlarm${counter++}`,
                componentOf: source,
                conditionSource: source,
                inputNode: new NodeId(),
                optionals: withConfirm ? ["ConfirmedState", "Confirm"] : [],
                ...(supportsBranches === undefined ? {} : { supportsBranches })
            }) as UAAlarmConditionEx;
            let n = 0;
            alarm.calculateConditionInfo = (_state, isActive) =>
                new ConditionInfoImpl({
                    message: `change ${n++}`,
                    severity: 100,
                    quality: StatusCodes.Good,
                    retain: isActive
                });
            return alarm;
        }

        const context = new SessionContext();

        function args(alarm: UAAlarmConditionEx, comment: LocalizedText | string, eventId?: Buffer): VariantLike[] {
            return [
                { dataType: DataType.ByteString, value: eventId || alarm.eventId.readValue().value.value },
                { dataType: DataType.LocalizedText, value: coerceLocalizedText(comment) }
            ];
        }

        interface Snap {
            branchId: string;
            active: boolean;
            acked: boolean;
            retain: boolean;
            enabled: boolean;
        }
        function recorder(alarm: UAAlarmConditionEx): Snap[] {
            const events: Snap[] = [];
            alarm.on("event", (raw) => {
                // the event data carries the event fields by name; IEventData does not declare them
                const eventData = raw as unknown as { eventType?: { value: NodeId }; branchId?: { value: NodeId } };
                // Acknowledge and Confirm also bubble up an Audit event: not an event of the condition
                const eventType = eventData?.eventType && addressSpace.findNode(eventData.eventType.value);
                const auditType = addressSpace.findEventType("AuditEventType");
                if (eventType && auditType && (eventType as unknown as UAEventType).isSubtypeOf(auditType)) {
                    return;
                }
                const b = alarm.currentBranch();
                events.push({
                    branchId: String(eventData.branchId?.value ?? b.getBranchId()),
                    active: b.getActiveState(),
                    acked: b.getAckedState(),
                    retain: b.getRetain(),
                    enabled: alarm.getEnabledState()
                });
            });
            return events;
        }

        /** active, unacknowledged, then inactive. Returns the EventId of the active event. */
        function activeThenInactive(alarm: UAAlarmConditionEx): { activeEventId: Buffer } {
            alarm.signalNewCondition("Active", true, "1");
            const activeEventId = Buffer.from(alarm.eventId.readValue().value.value);
            alarm.signalNewCondition("Inactive", false, "0");
            return { activeEventId };
        }

        const nullBranch = NodeId.nullNodeId.toString();

        it("supportsBranches is true by default and false when set", () => {
            should(makeAlarm(false).supportsBranches).eql(true);
            should(makeAlarm(false, true).supportsBranches).eql(true);
            should(makeAlarm(false, false).supportsBranches).eql(false);
        });

        it("1. active unacknowledged then inactive raises exactly one event, no branch", () => {
            const alarm = makeAlarm(false, false);
            alarm.signalNewCondition("Active", true, "1");
            const events = recorder(alarm);
            alarm.signalNewCondition("Inactive", false, "0");
            should(events.length).eql(1);
            should(events[0]).eql({ branchId: nullBranch, active: false, acked: false, retain: true, enabled: true });
            should(alarm.getBranchCount()).eql(0);
        });

        it("2. Acknowledge with the current EventId is Good, Retain becomes false", async () => {
            const alarm = makeAlarm(false, false);
            activeThenInactive(alarm);
            const events = recorder(alarm);
            const r = await alarm.acknowledge.execute(null, args(alarm, "ack"), context);
            should(r.statusCode).eql(StatusCodes.Good);
            should(events.length).eql(1);
            should(events[0].acked).eql(true);
            should(events[0].retain).eql(false);
            should(alarm.getBranchCount()).eql(0);
        });

        it("3. Acknowledge with the EventId of the earlier active event is BadEventIdUnknown", async () => {
            const alarm = makeAlarm(false, false);
            const { activeEventId } = activeThenInactive(alarm);
            const r = await alarm.acknowledge.execute(null, args(alarm, "ack", activeEventId), context);
            should(r.statusCode).eql(StatusCodes.BadEventIdUnknown);
        });

        it("4. active again before acknowledge: one event, active, unacknowledged, retained, no branch", () => {
            const alarm = makeAlarm(false, false);
            activeThenInactive(alarm);
            const events = recorder(alarm);
            alarm.signalNewCondition("Active", true, "1");
            should(events.length).eql(1);
            should(events[0]).eql({ branchId: nullBranch, active: true, acked: false, retain: true, enabled: true });
            should(alarm.getBranchCount()).eql(0);
        });

        it("5. active, acknowledged, then inactive: one event, acknowledged, not retained", async () => {
            const alarm = makeAlarm(false, false);
            alarm.signalNewCondition("Active", true, "1");
            const r = await alarm.acknowledge.execute(null, args(alarm, "ack"), context);
            should(r.statusCode).eql(StatusCodes.Good);
            const events = recorder(alarm);
            alarm.signalNewCondition("Inactive", false, "0");
            should(events.length).eql(1);
            should(events[0]).eql({ branchId: nullBranch, active: false, acked: true, retain: false, enabled: true });
            should(alarm.getBranchCount()).eql(0);
        });

        it("6. with ConfirmedState: Acknowledge keeps Retain true, Confirm clears it, never a branch", async () => {
            const alarm = makeAlarm(true, false);
            activeThenInactive(alarm);
            const r1 = await alarm.acknowledge.execute(null, args(alarm, "ack"), context);
            should(r1.statusCode).eql(StatusCodes.Good);
            should(alarm.currentBranch().getRetain()).eql(true);
            should(alarm.getBranchCount()).eql(0);
            const r2 = await alarm.confirm!.execute(null, args(alarm, "confirm"), context);
            should(r2.statusCode).eql(StatusCodes.Good);
            should(alarm.currentBranch().getRetain()).eql(false);
            should(alarm.getBranchCount()).eql(0);
        });

        it("7. ConditionRefresh re-sends exactly one event for the retained alarm", () => {
            const alarm = makeAlarm(false, false);
            activeThenInactive(alarm);
            should(alarm.currentBranch().getRetain()).eql(true);
            should(alarm.getBranchCount()).eql(0);
            const events = recorder(alarm);
            // what ConditionRefresh does for each condition of the address space
            const n = (alarm as unknown as { _resend_conditionEvents(): number })._resend_conditionEvents();
            should(n).eql(1);
            should(events.length).eql(1);
            should(events[0].retain).eql(true);
            should(events[0].acked).eql(false);
        });

        it("8. Disable raises one event, with no branch event before it", async () => {
            const alarm = makeAlarm(false, false);
            (alarm as unknown as { evaluateConditionsAfterEnabled: () => void }).evaluateConditionsAfterEnabled = () => {
                /* empty */
            };
            activeThenInactive(alarm);
            const events = recorder(alarm);
            const r = await alarm.disable.execute(null, [], context);
            should(r.statusCode).eql(StatusCodes.Good);
            should(events.length).eql(1);
            should(events[0].enabled).eql(false);
            should(events[0].branchId).eql(nullBranch);
            should(alarm.getBranchCount()).eql(0);
        });

        it("9. without the option: branch event then trunk event, one branch, trunk acknowledged", () => {
            const alarm = makeAlarm(false);
            alarm.signalNewCondition("Active", true, "1");
            const events = recorder(alarm);
            alarm.signalNewCondition("Inactive", false, "0");
            should(events.length).eql(2);
            should(events[0].branchId).not.eql(nullBranch);
            should(events[1].branchId).eql(nullBranch);
            should(events[1].acked).eql(true);
            should(alarm.getBranchCount()).eql(1);
            should(alarm.currentBranch().getAckedState()).eql(true);
        });
    });
}

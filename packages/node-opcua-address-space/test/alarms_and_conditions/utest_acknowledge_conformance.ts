import { coerceLocalizedText, LocalizedText } from "node-opcua-data-model";
import { NodeId } from "node-opcua-nodeid";
import { CallMethodRequest } from "node-opcua-service-call";
import { StatusCodes } from "node-opcua-status-code";
import { DataType, type VariantLike } from "node-opcua-variant";
import should from "should";
import {
    type AddressSpace,
    callMethodHelper,
    SessionContext,
    type UAAlarmConditionEx,
    type UAObject
} from "../../dist/api/index.js";
import type { MochaSuiteEx } from "./test_alarms_and_conditions.js";

/**
 * OPC 10000-9 conformance of the Acknowledge / Confirm / AddComment methods
 */
export function utest_acknowledge_conformance(test: MochaSuiteEx): void {
    describe("Acknowledge / Confirm / AddComment conformance", () => {
        let addressSpace: AddressSpace;
        let source: UAObject;
        let counter = 0;
        before(() => {
            addressSpace = test.addressSpace;
            source = test.source;
        });

        function makeAlarm(withConfirm: boolean): UAAlarmConditionEx {
            const alarm = addressSpace.getOwnNamespace().instantiateAlarmCondition("AlarmConditionType", {
                browseName: `ConformanceAlarm${counter++}`,
                componentOf: source,
                conditionSource: source,
                inputNode: new NodeId(),
                optionals: withConfirm ? ["ConfirmedState", "Confirm"] : []
            }) as UAAlarmConditionEx;
            return alarm;
        }

        const context = new SessionContext();

        function args(alarm: UAAlarmConditionEx, comment: LocalizedText | string): VariantLike[] {
            return [
                { dataType: DataType.ByteString, value: alarm.eventId.readValue().value.value },
                { dataType: DataType.LocalizedText, value: coerceLocalizedText(comment) }
            ];
        }
        const nullComment = new LocalizedText({ locale: "", text: "" });

        function currentComment(alarm: UAAlarmConditionEx): string | null {
            return alarm.comment.readValue().value.value.text;
        }

        it("Acknowledge: a second Acknowledge of the same EventId returns BadConditionBranchAlreadyAcked", async () => {
            const alarm = makeAlarm(false);
            alarm.activateAlarm();
            const r1 = await alarm.acknowledge.execute(null, args(alarm, "ack"), context);
            should(r1.statusCode).eql(StatusCodes.Good);
            // acknowledging raises a new event: use the current EventId of the (already acknowledged) condition
            const r2 = await alarm.acknowledge.execute(null, args(alarm, "ack again"), context);
            should(r2.statusCode).eql(StatusCodes.BadConditionBranchAlreadyAcked);
        });

        it("Confirm: a second Confirm of the same EventId returns BadConditionBranchAlreadyConfirmed", async () => {
            const alarm = makeAlarm(true);
            alarm.activateAlarm();
            await alarm.acknowledge.execute(null, args(alarm, "ack"), context);
            const r1 = await alarm.confirm!.execute(null, args(alarm, "confirm"), context);
            should(r1.statusCode).eql(StatusCodes.Good);
            const r2 = await alarm.confirm!.execute(null, args(alarm, "confirm again"), context);
            should(r2.statusCode).eql(StatusCodes.BadConditionBranchAlreadyConfirmed);
        });

        it("a NULL comment in Acknowledge leaves the existing comment unchanged", async () => {
            const alarm = makeAlarm(false);
            alarm.activateAlarm();
            const r0 = await alarm.addComment.execute(null, args(alarm, "x"), context);
            should(r0.statusCode).eql(StatusCodes.Good);
            should(currentComment(alarm)).eql("x");
            const r = await alarm.acknowledge.execute(null, args(alarm, nullComment), context);
            should(r.statusCode).eql(StatusCodes.Good);
            should(currentComment(alarm)).eql("x");
        });

        it("a NULL comment in Confirm leaves the existing comment unchanged", async () => {
            const alarm = makeAlarm(true);
            alarm.activateAlarm();
            await alarm.acknowledge.execute(null, args(alarm, "ack"), context);
            await alarm.addComment.execute(null, args(alarm, "x"), context);
            should(currentComment(alarm)).eql("x");
            const r = await alarm.confirm!.execute(null, args(alarm, nullComment), context);
            should(r.statusCode).eql(StatusCodes.Good);
            should(currentComment(alarm)).eql("x");
        });

        it("a NULL comment in AddComment leaves the existing comment unchanged", async () => {
            const alarm = makeAlarm(false);
            alarm.activateAlarm();
            await alarm.addComment.execute(null, args(alarm, "x"), context);
            const r = await alarm.addComment.execute(null, args(alarm, nullComment), context);
            should(r.statusCode).eql(StatusCodes.Good);
            should(currentComment(alarm)).eql("x");
        });

        it("Retain: acknowledged active alarm without ConfirmedState keeps Retain true, false once inactive", async () => {
            const alarm = makeAlarm(false);
            alarm.activateAlarm();
            should(alarm.currentBranch().getRetain()).eql(true);
            const r = await alarm.acknowledge.execute(null, args(alarm, "ack"), context);
            should(r.statusCode).eql(StatusCodes.Good);
            should(alarm.currentBranch().getAckedState()).eql(true);
            should(alarm.currentBranch().getActiveState()).eql(true);
            should(alarm.currentBranch().getRetain()).eql(true);
            should(alarm.retain.readValue().value.value).eql(true);

            alarm.deactivateAlarm(false);
            should(alarm.currentBranch().getRetain()).eql(false);
            should(alarm.retain.readValue().value.value).eql(false);
        });

        it("Retain: acknowledged and confirmed while still active keeps Retain true, false once inactive", async () => {
            const alarm = makeAlarm(true);
            alarm.activateAlarm();
            await alarm.acknowledge.execute(null, args(alarm, "ack"), context);
            should(alarm.currentBranch().getRetain()).eql(true);
            const r = await alarm.confirm!.execute(null, args(alarm, "confirm"), context);
            should(r.statusCode).eql(StatusCodes.Good);
            should(alarm.currentBranch().getConfirmedState()).eql(true);
            should(alarm.currentBranch().getActiveState()).eql(true);
            should(alarm.currentBranch().getRetain()).eql(true);

            alarm.deactivateAlarm(false);
            should(alarm.currentBranch().getRetain()).eql(false);
        });

        it("Retain: an inactive alarm acknowledged then confirmed is no longer retained", async () => {
            const alarm = makeAlarm(true);
            alarm.activateAlarm();
            await alarm.acknowledge.execute(null, args(alarm, "ack"), context);
            alarm.deactivateAlarm();
            should(alarm.currentBranch().getRetain()).eql(true);
            await alarm.confirm!.execute(null, args(alarm, "confirm"), context);
            should(alarm.currentBranch().getRetain()).eql(false);
        });

        it("Disable and Enable raise an Event whose Time is the time of the call", async () => {
            const alarm = makeAlarm(false);
            (alarm as unknown as { evaluateConditionsAfterEnabled: () => void }).evaluateConditionsAfterEnabled = () => {
                /* empty */
            };
            alarm.activateAlarm();
            const oldTime = new Date(Date.UTC(2020, 0, 1));
            alarm.setTime(oldTime);
            const eventTimes: Date[] = [];
            alarm.on("event", () => eventTimes.push(alarm.time.readValue().value.value));

            const beforeDisable = new Date();
            const r1 = await alarm.disable.execute(null, [], context);
            should(r1.statusCode).eql(StatusCodes.Good);
            should(eventTimes.length).eql(1);
            should(eventTimes[0].getTime()).be.aboveOrEqual(beforeDisable.getTime());
            should(eventTimes[0]).eql(alarm.enabledState.transitionTime!.readValue().value.value);

            alarm.setTime(oldTime);
            const beforeEnable = new Date();
            const r2 = await alarm.enable.execute(null, [], context);
            should(r2.statusCode).eql(StatusCodes.Good);
            should(eventTimes.length).eql(2);
            should(eventTimes[1].getTime()).be.aboveOrEqual(beforeEnable.getTime());
        });

        async function eventTimeOf(
            alarm: UAAlarmConditionEx,
            action: () => Promise<unknown>
        ): Promise<{ before: Date; time: Date }> {
            alarm.setTime(new Date(Date.UTC(2020, 0, 1)));
            let time: Date | undefined;
            const listener = () => {
                time = alarm.time.readValue().value.value;
            };
            alarm.on("event", listener);
            const before = new Date();
            await action();
            alarm.removeListener("event", listener);
            return { before, time: time as Date };
        }

        it("Acknowledge, Confirm and AddComment raise an Event whose Time is the time of the call", async () => {
            const alarm = makeAlarm(true);
            alarm.activateAlarm();

            const c = await eventTimeOf(alarm, () => alarm.addComment.execute(null, args(alarm, "comment"), context));
            should(c.time.getTime()).be.aboveOrEqual(c.before.getTime());

            const a = await eventTimeOf(alarm, () => alarm.acknowledge.execute(null, args(alarm, "ack"), context));
            should(a.time.getTime()).be.aboveOrEqual(a.before.getTime());

            const k = await eventTimeOf(alarm, () => alarm.confirm!.execute(null, args(alarm, "confirm"), context));
            should(k.time.getTime()).be.aboveOrEqual(k.before.getTime());
        });

        it("Call of Acknowledge with ObjectId = ConditionType returns BadNodeIdInvalid", async () => {
            const conditionType = addressSpace.findObjectType("ConditionType")!;
            should(conditionType.nodeId.toString()).eql("ns=0;i=2782");
            const acknowledgeMethodId = NodeId.resolveNodeId("ns=0;i=9111");
            const request = new CallMethodRequest({
                objectId: conditionType.nodeId,
                methodId: acknowledgeMethodId,
                inputArguments: [
                    { dataType: DataType.ByteString, value: Buffer.alloc(0) },
                    { dataType: DataType.LocalizedText, value: new LocalizedText({ text: "x" }) }
                ]
            });
            const result = await callMethodHelper(context, addressSpace, request);
            should(result.statusCode).eql(StatusCodes.BadNodeIdInvalid);
        });

        it("Call of ConditionRefresh with ObjectId = ConditionType still reaches the Method", async () => {
            const conditionType = addressSpace.findObjectType("ConditionType")!;
            const request = new CallMethodRequest({
                objectId: conditionType.nodeId,
                methodId: NodeId.resolveNodeId("ns=0;i=3875"), // ConditionRefresh
                inputArguments: [{ dataType: DataType.UInt32, value: 1 }]
            });
            const result = await callMethodHelper(context, addressSpace, request);
            should(result.statusCode).not.eql(StatusCodes.BadNodeIdInvalid);
            should(result.statusCode).not.eql(StatusCodes.BadMethodInvalid);
        });
    });
}

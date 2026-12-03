import { coerceLocalizedText, LocalizedText } from "node-opcua-data-model";
import type { DataValue } from "node-opcua-data-value";
import { checkDebugFlag, make_debugLog } from "node-opcua-debug";
import { NodeId } from "node-opcua-nodeid";
import { StatusCodes } from "node-opcua-status-code";
import type { CallMethodResultOptions } from "node-opcua-types";
import { DataType, Variant } from "node-opcua-variant";
import should from "should";
import sinon from "sinon";
import {
    type AddressSpace,
    type BaseNode,
    SessionContext,
    type UAAlarmConditionEx,
    type UAObject,
    type UAVariable
} from "../../dist/api/index.js";
import type { MochaSuiteEx } from "./test_alarms_and_conditions.js";

const debugLog = make_debugLog("TEST");
const doDebug = checkDebugFlag("TEST");

type MochaSuiteExWithEngine = MochaSuiteEx & { engine?: UAObject };

export function utest_alarm_condition(test: MochaSuiteExWithEngine): void {
    describe("AlarmConditionType", () => {
        let addressSpace: AddressSpace;
        let source: UAObject;
        let _engine: UAObject | undefined;
        let variableWithAlarm: UAVariable;
        before(() => {
            addressSpace = test.addressSpace;
            source = test.source;
            _engine = test.engine;
            variableWithAlarm = test.variableWithAlarm;
        });

        it("should instantiate an AlarmConditionType", () => {
            const alarmConditionType = addressSpace.findEventType("AlarmConditionType")!;
            const alarm = alarmConditionType.instantiate({
                browseName: "AlarmCondition1",
                componentOf: source,
                conditionSource: source
            });
            alarm.browseName.toString().should.eql("1:AlarmCondition1");

            should.not.exist((alarm as unknown as { maxTimedShelved?: unknown }).maxTimedShelved);
            should.not.exist((alarm as unknown as { confirmedState?: unknown }).confirmedState);
        });

        it("should instantiate AlarmConditionType (variation 2)", () => {
            const alarm = addressSpace.getOwnNamespace().instantiateAlarmCondition("AlarmConditionType", {
                browseName: "AlarmCondition2",
                componentOf: source,
                conditionSource: source,
                inputNode: variableWithAlarm
            }) as UAAlarmConditionEx;

            alarm.constructor.name.should.eql("UAAlarmConditionImplBase");
            should.not.exist(alarm.maxTimeShelved);
            should.not.exist(alarm.confirmedState);
            // HasTrueSubState and HasFalseSubState relationship must be maintained
            alarm.enabledState.getTrueSubStates().length.should.eql(2);
            alarm.browseName.toString().should.eql("1:AlarmCondition2");

            alarm.inputNode
                .readValue()
                .value.value.should.eql(variableWithAlarm.nodeId, "Input node must have been resolved properly");
        });
        it("should be possible to instantiate a Alarm with a inputNode as Null NodeId (ns=0;i=0)", () => {
            const alarm = addressSpace.getOwnNamespace().instantiateAlarmCondition("AlarmConditionType", {
                browseName: "AlarmCondition3",
                componentOf: source,
                conditionSource: source,
                inputNode: new NodeId()
            });
            alarm.inputNode.readValue().value.value.should.eql(NodeId.nullNodeId);

            should.not.exist(alarm.getInputNodeNode());
            should.not.exist(alarm.getInputNodeValue());

            should.not.exist(alarm.maxTimeShelved);
        });

        it("should be possible to instantiate a Alarm with 'maxTimeShelved' ", () => {
            const alarm = addressSpace.getOwnNamespace().instantiateAlarmCondition("AlarmConditionType", {
                browseName: "AlarmConditionWithMaxTimeShelved",
                componentOf: source,
                conditionSource: source,
                inputNode: new NodeId(),
                maxTimeShelved: 10 * 1000 // 10 minutes
            });
            should.exist(alarm.maxTimeShelved);

            should(alarm.maxTimeShelved?.readValue().value.dataType).eql(DataType.Double);
            should(alarm.maxTimeShelved?.readValue().value.value).eql(10 * 1000);
        });

        describe("should instantiate AlarmConditionType with ConfirmedState", async () => {
            let alarm: UAAlarmConditionEx;
            before(() => {
                alarm = addressSpace.getOwnNamespace().instantiateAlarmCondition(
                    "AlarmConditionType",
                    {
                        browseName: "AlarmCondition4",
                        componentOf: source,
                        conditionSource: source,
                        inputNode: variableWithAlarm,
                        maxTimeShelved: 10 * 1000,
                        optionals: [
                            // optionals from ConditionType
                            "ConfirmedState",
                            // optionals from AlarmConditionType
                            "SuppressedState",
                            "ShelvingState",
                            /// -> not required (because of maxTimeShelved in options) "MaxTimeShelved",
                            // Method
                            "Unshelve"
                        ]
                    },
                    {
                        "enabledState.id": { dataType: DataType.Boolean, value: true }
                    }
                );
            });

            it("checking basic properties", () => {
                alarm.confirmedState?.browseName.toString();
                should(alarm.ackedState.isTrueSubStateOf).eql(alarm.enabledState);
                should(alarm.confirmedState?.isTrueSubStateOf).eql(alarm.enabledState);
                alarm.enabledState.getTrueSubStates().length.should.eql(5);

                alarm.inputNode
                    .readValue()
                    .value.value.should.eql(variableWithAlarm.nodeId, "Input node must have been resolved properly");
            });
            it("checking active state behavior", () => {
                // ---------------------------------------------------------------------------------------------
                // playing with active State
                // ---------------------------------------------------------------------------------------------
                debugLog("xxxx alarm.activeState", alarm.activeState.toString());
                alarm.activeState.setValue(true);
                alarm.activeState.getValueAsString().should.eql("Active");

                alarm.activeState.setValue(false);
                alarm.activeState.getValueAsString().should.eql("Inactive");
            });
            it("checking suppressed state behavior", () => {
                // ---------------------------------------------------------------------------------------------
                // playing with suppressed State
                // ---------------------------------------------------------------------------------------------
                // we can set suppressedState this way ( by setting the id as a boolean)
                should(alarm.suppressedState?.constructor.name).eql("UATwoStateVariableImpl");

                alarm.suppressedState?.setValue(true);
                should(alarm.suppressedState?.getValue()).eql(true);
                should(alarm.suppressedState?.getValueAsString()).eql("Suppressed");

                alarm.suppressedState?.setValue(false);
                should(alarm.suppressedState?.getValue()).eql(false);
                should(alarm.suppressedState?.getValueAsString()).eql("Unsuppressed");
            });

            it("checking shelving state behavior", () => {
                // ---------------------------------------------------------------------------------------------
                // playing with ShelvingState
                // ---------------------------------------------------------------------------------------------

                function getBrowseName(x: BaseNode): string {
                    return x.browseName.toString();
                }

                should(alarm.shelvingState?.getStates().map(getBrowseName)).eql(["Unshelved", "TimedShelved", "OneShotShelved"]);

                alarm.shelvingState?.setState("Unshelved");
                should(alarm.shelvingState?.getCurrentState()).eql("Unshelved");

                alarm.shelvingState?.setState("TimedShelved");
                should(alarm.shelvingState?.getCurrentState()).eql("TimedShelved");

                alarm.shelvingState?.setState("OneShotShelved");
                should(alarm.shelvingState?.getCurrentState()).eql("OneShotShelved");
            });

            it("checking shelving state behavior with automatic unshelving", async () => {
                should(alarm.shelvingState?.constructor.name).eql("UAShelvedStateMachineExImplBase");

                alarm.shelvingState?.setState("Unshelved");
                should(alarm.shelvingState?.getCurrentState()).eql("Unshelved");

                // xx alarm.shelvingState!.maxTimeShelved.setValueFromSource({dataType: "Double",value: 100 });

                // simulate a call to timeshelved

                const timeShelvedDuration = 1500;
                // sample much more often than the shelved duration: the test only needs to witness
                // unshelveTime counting down, and a sampling period close to the duration would make
                // the number of samples depend on event loop jitter
                const samplingInterval = 200;
                const shelvingTime = new Variant({ dataType: DataType.Double, value: timeShelvedDuration });

                const context = new SessionContext();

                const samples: { dataType: DataType | undefined; value: number }[] = [];

                // function calling_timedShelve(callback) {
                const _callMethodResponse1 = await alarm.shelvingState?.timedShelve.execute(null, [shelvingTime], context);

                // note: neither the listener below nor the sampling timer may assert: they run inside a
                // timer callback, where a failing assertion escapes mocha as an uncaught exception and
                // leaves the pending promise unresolved. Everything is verified after the await instead.
                const currentStateChangePromise = new Promise<DataValue>((resolve) => {
                    alarm.shelvingState?.currentState.once("value_changed", (newValue: DataValue) => {
                        debugLog(" alarm.shelvingState.currentState. ", newValue.toString());
                        resolve(newValue);
                    });
                });

                should(alarm.shelvingState?.getCurrentState()).eql("TimedShelved");

                const _timer = setInterval(() => {
                    const variant = alarm.shelvingState?.unshelveTime.readValue().value;
                    samples.push({ dataType: variant?.dataType, value: variant?.value || 0 });
                }, samplingInterval);

                let newValue: DataValue;
                try {
                    newValue = await currentStateChangePromise;
                } finally {
                    clearInterval(_timer);
                }

                /* c8 ignore start */
                if (doDebug) {
                    debugLog(
                        "                     unshelveTime value history = ",
                        samples.map((sample) => sample.value)
                    );
                }
                /* c8 ignore stop */

                should(newValue.value.value.text).eql("Unshelved");
                should(samples.length).be.greaterThan(2);

                let previous = timeShelvedDuration + 1;
                for (const sample of samples) {
                    should(sample.dataType).eql(DataType.Double);
                    should(sample.value < timeShelvedDuration).eql(true);
                    should(sample.value >= 0).eql(true, " unshelveTime must be greater than 0");
                    should(sample.value < previous).eql(true);
                    previous = sample.value;
                }
            });

            it("checking suppressedOrShelved behavior", () => {
                // ---------------------------------------------------------------------------------------------
                // playing with suppressedOrShelved ( automatically updated)
                // ---------------------------------------------------------------------------------------------
                alarm.suppressedOrShelved.constructor.name.should.eql("UAVariableImpl");
                alarm.suppressedOrShelved.dataType.toString().should.eql("ns=0;i=1"); // Boolean

                alarm.shelvingState?.setState("Unshelved");
                alarm.suppressedState?.setValue(true);

                alarm.getSuppressedOrShelved().should.eql(true);

                alarm.suppressedState?.setValue(false);
                alarm.getSuppressedOrShelved().should.eql(false);

                alarm.shelvingState?.setState("Unshelved");
                alarm.suppressedState?.setValue(false);
                alarm.getSuppressedOrShelved().should.eql(false);

                alarm.shelvingState?.setState("OneShotShelved");
                alarm.getSuppressedOrShelved().should.eql(true);
            });

            describe("Testing alarm  ShelvingStateMachine methods", () => {
                beforeEach(() => {
                    alarm.shelvingState?.setState("Unshelved");
                    alarm.suppressedState?.setValue(false);
                });

                const context = new SessionContext();

                it("unshelving an already unshelved alarm should return BadConditionNotShelved", async () => {
                    should(alarm.shelvingState?.getCurrentState()).eql("Unshelved");
                    const callMethodResult = await alarm.shelvingState?.unshelve.execute(null, [], context);
                    should(callMethodResult?.statusCode).eql(StatusCodes.BadConditionNotShelved);
                });
                it("unshelving an TimedShelved  alarm should succeed", async () => {
                    alarm.shelvingState?.setState("TimedShelved");
                    should(alarm.shelvingState?.getCurrentState()).eql("TimedShelved");

                    const callMethodResult = await alarm.shelvingState?.unshelve.execute(null, [], context);
                    should(alarm.shelvingState?.getCurrentState()).eql("Unshelved");
                    should(callMethodResult?.statusCode).eql(StatusCodes.Good);
                });
                it("unshelving an OneShotShelved  alarm should succeed", async () => {
                    alarm.shelvingState?.setState("OneShotShelved");
                    should(alarm.shelvingState?.getCurrentState()).eql("OneShotShelved");
                    const callMethodResult = await alarm.shelvingState?.unshelve.execute(null, [], context);
                    should(alarm.shelvingState?.getCurrentState()).eql("Unshelved");
                    should(callMethodResult?.statusCode).eql(StatusCodes.Good);
                });
                it("timed-shelving an already timed-shelved alarm should return BadConditionAlreadyShelved", async () => {
                    // Duration  20 seconds
                    const shelvingTime = new Variant({ dataType: DataType.Double, value: 20 * 1000 });

                    alarm.shelvingState?.setState("TimedShelved");
                    should(alarm.shelvingState?.getCurrentState()).eql("TimedShelved");

                    const callMethodResult = await alarm.shelvingState?.timedShelve.execute(null, [shelvingTime], context);
                    should(alarm.shelvingState?.getCurrentState()).eql("TimedShelved");
                    should(callMethodResult?.statusCode).eql(StatusCodes.BadConditionAlreadyShelved);
                });
                it("timed-shelving an already oneshot-shelved alarm should return BadConditionAlreadyShelved", async () => {
                    // Duration (ms)
                    const shelvingTime = new Variant({ dataType: DataType.Double, value: 10 });
                    alarm.shelvingState?.setState("OneShotShelved");
                    should(alarm.shelvingState?.getCurrentState()).eql("OneShotShelved");

                    const callMethodResult = await alarm.shelvingState?.timedShelve.execute(null, [shelvingTime], context);
                    should(alarm.shelvingState?.getCurrentState()).eql("OneShotShelved");
                    should(callMethodResult?.statusCode).eql(StatusCodes.BadConditionAlreadyShelved);
                });
                it("timed-shelving an unshelved alarm should return Good when ShelvingTime is OK", async () => {
                    alarm.setMaxTimeShelved(100);

                    // Duration (ms)
                    const shelvingTime = new Variant({ dataType: DataType.Double, value: 10 });
                    should(alarm.shelvingState?.getCurrentState()).eql("Unshelved");
                    const callMethodResult = await alarm.shelvingState?.timedShelve.execute(null, [shelvingTime], context);
                    should(alarm.shelvingState?.getCurrentState()).eql("TimedShelved");
                    should(callMethodResult?.statusCode).eql(StatusCodes.Good);
                });
                it(
                    "timed-shelving an unshelved alarm should return ShelvingTimeOutOfRange" + " when ShelvingTime is out of range",
                    async () => {
                        alarm.setMaxTimeShelved(5 * 1000);

                        const shelvingTime = new Variant({ dataType: DataType.Double, value: 10 * 1000 }); // Duration (ms)
                        should(alarm.shelvingState?.getCurrentState()).eql("Unshelved");

                        const callMethodResult = await alarm.shelvingState?.timedShelve.execute(null, [shelvingTime], context);
                        should(alarm.shelvingState?.getCurrentState()).eql("Unshelved");
                        should(callMethodResult?.statusCode).eql(StatusCodes.BadShelvingTimeOutOfRange);
                    }
                );

                it("one-shot-shelving an already one-shot-shelved alarm should return BadConditionAlreadyShelved", async () => {
                    alarm.shelvingState?.setState("OneShotShelved");
                    should(alarm.shelvingState?.getCurrentState()).eql("OneShotShelved");

                    const callMethodResult = await alarm.shelvingState?.oneShotShelve.execute(null, [], context);
                    should(callMethodResult?.statusCode).eql(StatusCodes.BadConditionAlreadyShelved);
                    should(alarm.shelvingState?.getCurrentState()).eql("OneShotShelved");
                });

                it("one-shot-shelving an unshelved alarm should return Good", async () => {
                    alarm.shelvingState?.setState("Unshelved");
                    should(alarm.shelvingState?.getCurrentState()).eql("Unshelved");

                    const callMethodResult = await alarm.shelvingState?.oneShotShelve.execute(null, [], context);
                    should(callMethodResult?.statusCode).eql(StatusCodes.Good);
                    should(alarm.shelvingState?.getCurrentState()).eql("OneShotShelved");
                });
            });
        });
    });

    describe("AlarmConditionType: Server maintains current state only", () => {
        let addressSpace: AddressSpace;
        let source: UAObject;
        let _engine: UAObject | undefined;
        before(() => {
            addressSpace = test.addressSpace;
            source = test.source;
            _engine = test.engine;
        });

        it("should follow the example opcua 1.03 part 9 - annexe B  B.1.2 ", async () => {
            // case of a Alarm Condition with a (optional) ConfirmedState

            const condition = addressSpace.getOwnNamespace().instantiateAlarmCondition("AlarmConditionType", {
                browseName: "AcknowledgeableCondition4",
                componentOf: source,
                conditionSource: source,
                inputNode: new NodeId(),
                optionals: ["ConfirmedState", "Confirm"]
            }) as UAAlarmConditionEx;

            // confirmed:  --------------+           +-------------------+      +----------------
            //                           +-----------+                   +------+
            //
            // Acked    :  -----+        +-----------------+             +----------------------
            //                  +--------+                 +-------------+
            //
            // Active   :       +-------------+            +------+
            //             -----+             +------------+      +------------------------------
            //
            //                 (1)      (2)  (3)    (4)   (5)    (6)    (7)    (8)
            //
            //

            // HasTrueSubState and HasFalseSubState relationship must be maintained
            should(condition.ackedState.isTrueSubStateOf).eql(condition.enabledState);
            condition.enabledState.getTrueSubStates().length.should.eql(3);
            condition.enabledState.getFalseSubStates().length.should.eql(0);
            condition.browseName.toString().should.eql("1:AcknowledgeableCondition4");

            const branch = condition.currentBranch();

            // preliminary state
            branch.setActiveState(false);

            // sanity check
            branch.getActiveState().should.eql(false);
            should(condition.activeState.readValue().value.value.text).eql("Inactive");

            branch.setAckedState(true);
            branch.getAckedState().should.eql(true);

            branch.setConfirmedState(true);
            branch.setRetain(false);

            branch.getConfirmedState().should.eql(true);
            branch.getAckedState().should.eql(true);
            branch.getRetain().should.eql(false);

            should(condition.findBranchForEventId(null)).eql(branch);

            const acknowledged_spy = sinon.spy();

            condition.on("acknowledged", acknowledged_spy);

            const confirmed_spy = sinon.spy();
            condition.on("confirmed", confirmed_spy);
            //    initial states:
            //    branchId  |  Active  | Acked | Confirmed | Retain |
            // 0) null      |  false   | true  | true      | false  |

            should(condition.branchId.readValue().value.value).eql(NodeId.nullNodeId);
            should(condition.activeState.readValue().value.value.text).eql("Inactive");
            should(condition.ackedState.readValue().value.value.text).eql("Acknowledged");
            should(condition.confirmedState?.readValue().value.value.text).eql("Confirmed");
            should(condition.retain.readValue().value.value).eql(false);

            condition.currentBranch().getBranchId().should.eql(NodeId.nullNodeId);
            condition.currentBranch().getActiveState().should.eql(false);
            condition.currentBranch().getAckedState().should.eql(true);
            condition.currentBranch().getConfirmedState().should.eql(true);
            condition.currentBranch().getRetain().should.eql(false);
            // Step 1 : Alarm goes active
            //    branchId  |  Active  | Acked | Confirmed | Retain |
            // 1) null      |  true    | false | true      | true   |

            condition.activateAlarm();
            should(condition.branchId.readValue().value.value).eql(NodeId.nullNodeId);
            should(condition.activeState.readValue().value.value.text).eql("Active");
            should(condition.ackedState.readValue().value.value.text).eql("Unacknowledged");
            should(condition.confirmedState?.readValue().value.value.text).eql("Confirmed");
            should(condition.retain?.readValue().value.value).eql(true);

            condition.currentBranch().getBranchId().should.eql(NodeId.nullNodeId);
            condition.currentBranch().getActiveState().should.eql(true);
            condition.currentBranch().getAckedState().should.eql(false);
            condition.currentBranch().getConfirmedState().should.eql(true);
            condition.currentBranch().getRetain().should.eql(true);
            //  step2_condition_acknowledged
            {
                // Step 2 : Condition acknowledged :=> Confirmed required
                //    branchId  |  Active  | Acked | Confirmed | Retain |
                // 1) null      |  true    | true  | false      | true   |

                const context = new SessionContext({ object: condition });
                const param = [
                    // the eventId
                    { dataType: DataType.ByteString, value: condition.eventId.readValue().value.value },
                    //
                    { dataType: DataType.LocalizedText, value: coerceLocalizedText("Some message") }
                ];
                condition.acknowledge.execute(
                    null,
                    param,
                    context,
                    (_err: Error | null, callMethodResult?: CallMethodResultOptions) => {
                        should(callMethodResult?.statusCode).equal(StatusCodes.Good);
                    }
                );

                should(condition.branchId.readValue().value.value).eql(NodeId.nullNodeId);
                should(condition.activeState.readValue().value.value.text).eql("Active");
                should(condition.ackedState.readValue().value.value.text).eql("Acknowledged");
                should(condition.confirmedState?.readValue().value.value.text).eql("Unconfirmed");
                should(condition.retain?.readValue().value.value).eql(true);

                condition.currentBranch().getBranchId().should.eql(NodeId.nullNodeId);
                condition.currentBranch().getActiveState().should.eql(true);
                condition.currentBranch().getAckedState().should.eql(true);
                condition.currentBranch().getConfirmedState().should.eql(false);
                condition.currentBranch().getRetain().should.eql(true);

                // --------------------- the 'acknowledge' event must have been raised
                acknowledged_spy.callCount.should.eql(1);
                acknowledged_spy.getCall(0).args.length.should.eql(3);
                should.not.exist(acknowledged_spy.getCall(0).args[0], "eventId is null");
                acknowledged_spy.getCall(0).args[1].should.be.instanceOf(LocalizedText);
                // acknowledged_spy.getCall(0).args[2].should.be.instanceOf(ConditionSnapshot);
                should(acknowledged_spy.thisValues[0]?.nodeId?.toString()).eql(condition.nodeId.toString());
                //  step3_alarm_goes_inactive(callback) {
                // Step 3 : Alarm goes inactive
                //    branchId  |  Active  | Acked | Confirmed | Retain |
                // 1) null      |  False   | true  | false     | true   |
                condition.deactivateAlarm();
                should(condition.branchId.readValue().value.value).eql(NodeId.nullNodeId);
                should(condition.activeState.readValue().value.value.text).eql("Inactive");
                should(condition.ackedState.readValue().value.value.text).eql("Acknowledged");
                should(condition.confirmedState?.readValue().value.value.text).eql("Unconfirmed");
                should(condition.retain?.readValue().value.value).eql(true);

                condition.currentBranch().getBranchId().should.eql(NodeId.nullNodeId);
                condition.currentBranch().getActiveState().should.eql(false);
                condition.currentBranch().getAckedState().should.eql(true);
                condition.currentBranch().getConfirmedState().should.eql(false);
                condition.currentBranch().getRetain().should.eql(true);
            }
            // step4_condition_confirmed
            {
                //    branchId  |  Active  | Acked | Confirmed | Retain |
                //    null      |  False   | true  | true      | false   |

                const context = new SessionContext({ object: condition });

                const param = [
                    // the eventId
                    { dataType: DataType.ByteString, value: condition.eventId.readValue().value.value },
                    //
                    { dataType: DataType.LocalizedText, value: coerceLocalizedText("Some message") }
                ];
                condition.confirm?.execute(
                    null,
                    param,
                    context,
                    (_err: Error | null, callMethodResult?: CallMethodResultOptions) => {
                        should(callMethodResult?.statusCode).equal(StatusCodes.Good);
                    }
                );

                should(condition.branchId.readValue().value.value).eql(NodeId.nullNodeId);
                should(condition.activeState.readValue().value.value.text).eql("Inactive");
                should(condition.ackedState.readValue().value.value.text).eql("Acknowledged");
                should(condition.confirmedState?.readValue().value.value.text).eql("Confirmed");
                should(condition.retain?.readValue().value.value).eql(false);

                condition.currentBranch().getBranchId().should.eql(NodeId.nullNodeId);
                condition.currentBranch().getActiveState().should.eql(false);
                condition.currentBranch().getAckedState().should.eql(true);
                condition.currentBranch().getConfirmedState().should.eql(true);
                condition.currentBranch().getRetain().should.eql(false);

                // --------------------- the 'confirmed' event must have been raised
                confirmed_spy.callCount.should.eql(1);
                confirmed_spy.getCall(0).args.length.should.eql(3);
                confirmed_spy.getCall(0).args[1].should.be.instanceOf(LocalizedText);
                // xx confirmed_spy.getCall(0).args[2].should.be.instanceOf(ConditionSnapshot);
            }
            //    branchId  |  Active  | Acked | Confirmed | Retain |
            //    null      |  true    | false | true      | true   |

            condition.activateAlarm();

            should(condition.branchId.readValue().value.value).eql(NodeId.nullNodeId);
            should(condition.activeState.readValue().value.value.text).eql("Active");
            should(condition.ackedState.readValue().value.value.text).eql("Unacknowledged");
            should(condition.confirmedState?.readValue().value.value.text).eql("Confirmed");
            should(condition.retain?.readValue().value.value).eql(true);

            condition.currentBranch().getBranchId().should.eql(NodeId.nullNodeId);
            condition.currentBranch().getActiveState().should.eql(true);
            condition.currentBranch().getAckedState().should.eql(false);
            condition.currentBranch().getConfirmedState().should.eql(true);
            condition.currentBranch().getRetain().should.eql(true);
            //    branchId  |  Active  | Acked | Confirmed | Retain |
            //    null      |  fals    | false | true      | true   |

            condition.deactivateAlarm();

            should(condition.branchId.readValue().value.value).eql(NodeId.nullNodeId);
            should(condition.activeState.readValue().value.value.text).eql("Inactive");
            should(condition.ackedState.readValue().value.value.text).eql("Unacknowledged");
            should(condition.confirmedState?.readValue().value.value.text).eql("Confirmed");
            should(condition.retain?.readValue().value.value).eql(true);

            condition.currentBranch().getBranchId().should.eql(NodeId.nullNodeId);
            condition.currentBranch().getActiveState().should.eql(false);
            condition.currentBranch().getAckedState().should.eql(false);
            condition.currentBranch().getConfirmedState().should.eql(true);
            condition.currentBranch().getRetain().should.eql(true);
            // step7_condition_acknowledge_confirmed_require(callback)
            {
                //    branchId  |  Active  | Acked | Confirmed | Retain |
                //    null      |  false   | true  | false     | true   |

                const context = new SessionContext({ object: condition });
                const param = [
                    // the eventId
                    { dataType: DataType.ByteString, value: condition.eventId.readValue().value.value },
                    //
                    { dataType: DataType.LocalizedText, value: coerceLocalizedText("Some message") }
                ];
                condition.acknowledge.execute(
                    null,
                    param,
                    context,
                    (_err: Error | null, callMethodResult?: CallMethodResultOptions) => {
                        should(callMethodResult?.statusCode).equal(StatusCodes.Good);
                    }
                );

                should(condition.branchId.readValue().value.value).eql(NodeId.nullNodeId);
                should(condition.ackedState.readValue().value.value.text).eql("Acknowledged");
                should(condition.confirmedState?.readValue().value.value.text).eql("Unconfirmed");
                should(condition.retain?.readValue().value.value).eql(true);

                condition.currentBranch().getBranchId().should.eql(NodeId.nullNodeId);
                condition.currentBranch().getActiveState().should.eql(false);
                condition.currentBranch().getAckedState().should.eql(true);
                condition.currentBranch().getConfirmedState().should.eql(false);
                condition.currentBranch().getRetain().should.eql(true);
            }
            // step8_condition_confirmed(callback)
            {
                //    branchId  |  Active  | Acked | Confirmed | Retain |
                //    null      |  false   | true  | true      | false   |

                const context = new SessionContext({ object: condition });
                const param = [
                    // the eventId
                    { dataType: DataType.ByteString, value: condition.eventId.readValue().value.value },
                    //
                    { dataType: DataType.LocalizedText, value: coerceLocalizedText("Some message") }
                ];
                condition.confirm?.execute(
                    null,
                    param,
                    context,
                    (_err: Error | null, callMethodResult?: CallMethodResultOptions) => {
                        should(callMethodResult?.statusCode).equal(StatusCodes.Good);
                    }
                );

                should(condition.branchId.readValue().value.value).eql(NodeId.nullNodeId);
                should(condition.ackedState.readValue().value.value.text).eql("Acknowledged");
                should(condition.confirmedState?.readValue().value.value.text).eql("Confirmed");
                should(condition.retain?.readValue().value.value).eql(false);

                condition.currentBranch().getBranchId().should.eql(NodeId.nullNodeId);
                condition.currentBranch().getActiveState().should.eql(false);
                condition.currentBranch().getAckedState().should.eql(true);
                condition.currentBranch().getConfirmedState().should.eql(true);
                condition.currentBranch().getRetain().should.eql(false);
            }
        });
    });
}

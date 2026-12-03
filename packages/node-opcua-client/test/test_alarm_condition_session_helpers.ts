import { type AddressSpace, PseudoSession } from "node-opcua-address-space";
import { getMiniAddressSpace } from "node-opcua-address-space/testHelpers.js";
import { acknowledgeCondition, callMethodCondition, confirmCondition, dumpEvent } from "node-opcua-alarm-condition";
import { MethodIds } from "node-opcua-constants";
import { AttributeIds } from "node-opcua-data-model";
import { describeWithLeakDetector as describe } from "node-opcua-leak-detector";
import { coerceNodeId, resolveNodeId } from "node-opcua-nodeid";
import type { ReadValueIdOptions } from "node-opcua-service-read";
import { StatusCodes } from "node-opcua-status-code";
import type { CallMethodRequest, CallMethodRequestOptions } from "node-opcua-types";
import { DataType, Variant } from "node-opcua-variant";
import should from "should";

describe("alarm-condition helpers on a PseudoSession", () => {
    let addressSpace: AddressSpace;
    before(async () => {
        addressSpace = await getMiniAddressSpace();
    });
    after(() => {
        addressSpace.dispose();
    });

    function makeRecordingSession() {
        const session = new PseudoSession(addressSpace);
        const calls: CallMethodRequestOptions[][] = [];
        const originalCall = session.call.bind(session) as (requests: CallMethodRequestOptions[]) => Promise<unknown>;
        session.call = ((requests: CallMethodRequestOptions[]) => {
            calls.push(requests);
            return originalCall(requests);
        }) as typeof session.call;
        return { session, calls };
    }

    // a condition that the server does not expose in its address space (OPC 10000-9 5.7.3)
    const conditionId = coerceNodeId("ns=1;s=UnexposedCondition");
    const eventId = Buffer.from("0102030405", "hex");

    describe("callMethodCondition when the condition is not in the address space", () => {
        it("acknowledgeCondition calls AcknowledgeableConditionType_Acknowledge on the condition id", async () => {
            const { session, calls } = makeRecordingSession();
            const statusCode = await acknowledgeCondition(session, conditionId, eventId, "some comment");
            should(calls.length).eql(1);
            const request = calls[0][0] as CallMethodRequest;
            should(request.methodId.toString()).eql(resolveNodeId(MethodIds.AcknowledgeableConditionType_Acknowledge).toString());
            should(request.objectId.toString()).eql(conditionId.toString());
            should(request.inputArguments?.length).eql(2);
            should(request.inputArguments?.[0].dataType).eql(DataType.ByteString);
            should(request.inputArguments?.[0].value).eql(eventId);
            should(request.inputArguments?.[1].dataType).eql(DataType.LocalizedText);
            should(request.inputArguments?.[1].value.text).eql("some comment");
            // the pseudo session does not know the condition either
            should(statusCode).eql(StatusCodes.BadNodeIdUnknown);
        });

        it("confirmCondition calls AcknowledgeableConditionType_Confirm on the condition id", async () => {
            const { session, calls } = makeRecordingSession();
            const statusCode = await confirmCondition(session, conditionId, eventId, "confirmed");
            should(calls.length).eql(1);
            const request = calls[0][0] as CallMethodRequest;
            should(request.methodId.toString()).eql(resolveNodeId(MethodIds.AcknowledgeableConditionType_Confirm).toString());
            should(request.objectId.toString()).eql(conditionId.toString());
            should(statusCode).eql(StatusCodes.BadNodeIdUnknown);
        });

        it("another method name returns BadNodeIdUnknown without calling the method", async () => {
            const { session, calls } = makeRecordingSession();
            const statusCode = await callMethodCondition(session, "AddComment", conditionId, eventId, "comment");
            should(statusCode).eql(StatusCodes.BadNodeIdUnknown);
            should(calls.length).eql(0);
        });
    });

    describe("dumpEvent", () => {
        it("reads the BrowseName of NodeId fields only, and skips Null fields", async () => {
            const pseudoSession = new PseudoSession(addressSpace);
            const reads: ReadValueIdOptions[] = [];
            const session = {
                read(nodeToRead: ReadValueIdOptions) {
                    reads.push(nodeToRead);
                    return pseudoSession.read(nodeToRead);
                }
            };
            const missingNodeId = coerceNodeId("ns=1;s=NoSuchNode");
            const fields = ["Null", "SourceNode", "Missing", "Severity"];
            const eventFields = [
                new Variant({ dataType: DataType.Null }),
                new Variant({ dataType: DataType.NodeId, value: resolveNodeId("ObjectsFolder") }),
                new Variant({ dataType: DataType.NodeId, value: missingNodeId }),
                new Variant({ dataType: DataType.UInt16, value: 500 })
            ];
            // the read of missingNodeId fails: dumpEvent shows "???" and still resolves
            should((await pseudoSession.read({ nodeId: missingNodeId, attributeId: AttributeIds.BrowseName })).statusCode).eql(
                StatusCodes.BadNodeIdUnknown
            );

            await dumpEvent(session, fields, eventFields);

            should(reads.length).eql(2);
            should(reads.map((r) => r.attributeId)).eql([AttributeIds.BrowseName, AttributeIds.BrowseName]);
            should(reads.map((r) => r.nodeId?.toString())).eql([
                resolveNodeId("ObjectsFolder").toString(),
                missingNodeId.toString()
            ]);
        });
    });
});

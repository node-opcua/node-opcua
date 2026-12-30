import { AttributeIds, DataType, type DataValue, OPCUAClient, StatusCodes, TimestampsToReturn, type UAVariable } from "node-opcua";
import { describeWithLeakDetector as describe } from "node-opcua-leak-detector";
import should from "should";
import { perform_operation_on_subscription_async } from "../../test_helpers/perform_operation_on_client_session.js";
import type { UmbrellaTestContext } from "./_helper_umbrella.js";

const ONE_HOUR = 60 * 60 * 1000;
// the server clock and Date.now() can differ by a few ms; the source clocks used here are one hour off
const TOLERANCE = 1000;
const nodeId = "ns=2;s=Static_Scalar_Double";

export function t(test: UmbrellaTestContext) {
    // the server and the client of this test share one clock: only the source clock is off
    describe("Testing issue #1386 - the server timestamp does not follow the source clock", () => {
        async function readAndMonitor(clockOffset: number) {
            const variable = test.server!.engine.addressSpace!.findNode(nodeId) as UAVariable;
            const initial = variable.readValue().value.clone();
            const setValue = (value: number) => {
                const sourceTimestamp = new Date(Date.now() + clockOffset);
                variable.setValueFromSource({ dataType: DataType.Double, value }, StatusCodes.Good, sourceTimestamp);
                return sourceTimestamp;
            };
            const client = OPCUAClient.create({});
            try {
                return await perform_operation_on_subscription_async(client, test.endpointUrl!, async (session, subscription) => {
                    const monitoredItem = await subscription.monitor(
                        { nodeId, attributeId: AttributeIds.Value },
                        { samplingInterval: 0, discardOldest: false, queueSize: 100 },
                        TimestampsToReturn.Both
                    );
                    const value = 1386;
                    const received = new Promise<DataValue>((resolve) => {
                        monitoredItem.on("changed", (dataValue: DataValue) => {
                            if (dataValue.value.value === value) resolve(dataValue);
                        });
                    });
                    const before = Date.now();
                    const sourceTimestamp = setValue(value);
                    const notified = await received;
                    const read = await session.read({ nodeId, attributeId: AttributeIds.Value }, 0);
                    return { before, after: Date.now(), sourceTimestamp, notified, read };
                });
            } finally {
                variable.setValueFromSource(initial);
            }
        }
        function check(dataValue: DataValue, r: { before: number; after: number; sourceTimestamp: Date }) {
            should(dataValue.sourceTimestamp?.getTime()).eql(r.sourceTimestamp.getTime(), "source timestamp");
            should(dataValue.serverTimestamp?.getTime()).be.within(
                r.before - TOLERANCE,
                r.after + TOLERANCE,
                `server timestamp is ${Number(dataValue.serverTimestamp) - r.before} ms off the server clock`
            );
        }

        for (const [position, clockOffset] of [
            ["behind", -ONE_HOUR],
            ["ahead", ONE_HOUR]
        ] as const) {
            it(`#1386 - source clock ${position} - a subscription reports the time of the server`, async () => {
                const result = await readAndMonitor(clockOffset);
                check(result.notified, result);
            });
            it(`#1386 - source clock ${position} - a Read reports the time of the server`, async () => {
                const result = await readAndMonitor(clockOffset);
                check(result.read, result);
            });
        }
    });
}

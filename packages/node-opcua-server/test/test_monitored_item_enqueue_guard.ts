import { SessionContext } from "node-opcua-address-space";
import { BinaryStream } from "node-opcua-binary-stream";
import { AttributeIds, NodeClass } from "node-opcua-data-model";
import { DataValue } from "node-opcua-data-value";
import { describeWithLeakDetector as describe } from "node-opcua-leak-detector";
import { coerceNodeId, makeNodeId } from "node-opcua-nodeid";
import { TimestampsToReturn } from "node-opcua-service-read";
import { StatusCodes } from "node-opcua-status-code";
import { DataType, encodedVariant, encodeVariant, Variant, VariantArrayType } from "node-opcua-variant";
import should from "should";

import { MonitoredItem, type MonitoredItemOptions } from "../source/index.js";

/**
 * `_enqueue_value` guards against a recycled DataValue being stored as it is in a notification. It
 * asked whether the two values were the same object, which on a Variant kept as its encoding means
 * decoding both of them — on every accepted sample, for a question that cannot come out positive
 * there, since each such Variant decodes a copy of its own bytes. What it asks of those is now
 * whether the same Variant was handed in twice.
 */
describe("MonitoredItem#_enqueue_value and the recycled-value guard", () => {
    const bytesOfUInt64 = (n: number) => {
        const stream = new BinaryStream(32);
        encodeVariant(new Variant({ dataType: DataType.UInt64, arrayType: VariantArrayType.Scalar, value: [0, n] }), stream);
        return new Uint8Array(stream.buffer.subarray(0, stream.length));
    };
    // what the compact store serves a reader on another thread
    const encodedCounter = (n: number) => encodedVariant(bytesOfUInt64(n));

    // `$subscription` and `setNode` want more of the server than this needs, and `_enqueue_value` is
    // private: the item is reached through the shape these tests use.
    type TestItem = Omit<MonitoredItem, "$subscription"> & {
        $subscription: unknown;
        _enqueue_value: (dataValue: DataValue) => void;
        setNode: (node: unknown) => void;
        oldDataValue: DataValue;
    };

    const made: TestItem[] = [];
    afterEach(() => {
        for (const item of made) {
            item.terminate();
            item.dispose();
        }
        made.length = 0;
    });

    const makeItem = (): TestItem => {
        const item = new MonitoredItem({
            clientHandle: 1,
            discardOldest: true,
            queueSize: 1,
            samplingInterval: 100,
            monitoredItemId: 1,
            timestampsToReturn: TimestampsToReturn.Both,
            itemToMonitor: { attributeId: AttributeIds.Value }
        } as unknown as MonitoredItemOptions) as unknown as TestItem;
        item.$subscription = { $session: { sessionContext: SessionContext.defaultContext } };
        item.setNode({
            nodeId: makeNodeId(32),
            browseName: { name: "counter", toString: () => "counter" },
            nodeClass: NodeClass.Variable,
            dataType: coerceNodeId(DataType.UInt64),
            on: () => undefined,
            once: () => undefined,
            addListener: () => undefined,
            removeListener: () => undefined,
            getChildByName: () => null
        });
        made.push(item);
        return item;
    };

    const dataValueOf = (variant: Variant, ms: number) => {
        // assigned, not given to the constructor, which would coerce the encoding away
        const dataValue = new DataValue({
            statusCode: StatusCodes.Good,
            sourceTimestamp: new Date(ms),
            serverTimestamp: new Date(ms)
        });
        dataValue.value = variant;
        return dataValue;
    };

    it("takes two encoded Variants over the same bytes without decoding either", () => {
        const item = makeItem();
        const first = encodedCounter(1);
        const second = encodedCounter(2);
        const firstValue = dataValueOf(first, 1_800_000_000_000);
        item._enqueue_value(firstValue);
        item._enqueue_value(dataValueOf(second, 1_800_000_000_100));
        // the point of the change: the bytes were never decoded on the way through
        should((first as unknown as { _decoded: unknown })._decoded).eql(null);
        should((second as unknown as { _decoded: unknown })._decoded).eql(null);
        should(first.encoded).not.eql(null);
    });

    // `oldDataValue` is normally a clone, and clone() copies the value, so neither case below can be
    // reached by enqueuing twice: the state the guard is there to catch is set up directly.
    it("still refuses the same encoded Variant when oldDataValue aliases it", () => {
        const item = makeItem();
        const recycled = encodedCounter(7);
        item.oldDataValue = dataValueOf(recycled, 1_800_000_000_000);
        should(() => item._enqueue_value(dataValueOf(recycled, 1_800_000_000_100))).throwError(/cannot be the same Variant twice/);
    });

    it("still refuses a recycled value object on Variants that hold their fields", () => {
        const item = makeItem();
        const shared = [1, 2, 3];
        const asVariant = () => {
            const variant = new Variant({ dataType: DataType.Double, arrayType: VariantArrayType.Array, value: [0] });
            variant.value = shared;
            return variant;
        };
        item.oldDataValue = dataValueOf(asVariant(), 1_800_000_000_000);
        // two different Variants, the same array inside them: the case the original guard catches
        should(() => item._enqueue_value(dataValueOf(asVariant(), 1_800_000_000_100))).throwError(
            /cannot be the same object twice/
        );
    });
});

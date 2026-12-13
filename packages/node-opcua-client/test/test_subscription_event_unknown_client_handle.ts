// A NotificationMessage whose event list holds an entry for an unknown clientHandle must not
// reject the promise chain of ClientSubscription#onNotificationMessage, and must still deliver
// the other entries of the list.
import "mocha";
import { describeWithLeakDetector as describe } from "node-opcua-leak-detector";
import { EventFieldList, EventNotificationList, NotificationMessage } from "node-opcua-types";
import { DataType, Variant } from "node-opcua-variant";
import should from "should";
import { ClientSubscriptionImpl } from "../dist/private/client_subscription_impl.js";

describe("ClientSubscription - event notification with an unknown clientHandle", function (this: Mocha.Suite) {
    it("skips the unknown entry, delivers the next one and leaves no unhandled rejection", async () => {
        const rejections: unknown[] = [];
        const spy = (reason: unknown) => rejections.push(reason);
        process.on("unhandledRejection", spy);
        try {
            const fakeSession = { timeout: 60000, createSubscription: () => {} };
            const fakePublishEngine = { session: fakeSession };
            const subscription = new ClientSubscriptionImpl(
                { getPublishEngine: () => fakePublishEngine, timeout: 60000 } as never,
                { requestedPublishingInterval: 100 }
            );
            subscription.subscriptionId = 1;

            const received: Variant[][] = [];
            const item = {
                monitoringParameters: { clientHandle: 7 },
                _notify_event: (fields: Variant[]) => received.push(fields)
            };
            subscription._add_monitored_item(7, item as never);

            const message = new NotificationMessage({
                sequenceNumber: 1,
                publishTime: new Date(),
                notificationData: [
                    new EventNotificationList({
                        events: [
                            new EventFieldList({
                                clientHandle: 99,
                                eventFields: [new Variant({ dataType: DataType.Double, value: 1 })]
                            }),
                            new EventFieldList({
                                clientHandle: 7,
                                eventFields: [new Variant({ dataType: DataType.Double, value: 2 })]
                            })
                        ]
                    })
                ]
            });
            subscription.onNotificationMessage(message);

            await new Promise((resolve) => setTimeout(resolve, 100));

            should(received.length).eql(1);
            should(received[0][0].value).eql(2);
            should(rejections.length).eql(0);
        } finally {
            process.removeListener("unhandledRejection", spy);
        }
    });
});

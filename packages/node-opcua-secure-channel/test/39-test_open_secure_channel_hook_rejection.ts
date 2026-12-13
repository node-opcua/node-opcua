/**
 * When the beforeHandleOpenSecureChannelRequest hook rejects, the OpenSecureChannelRequest is
 * answered with a ServiceFault and no unhandled rejection is left behind.
 */
import { describeWithLeakDetector as describe } from "node-opcua-leak-detector";
import * as fixtures from "node-opcua-transport/testFixtures.js";
import { TransportPairDirect } from "node-opcua-transport/testHelpers.js";
import should from "should";
import {
    MessageSecurityMode,
    SecurityPolicy,
    ServerSecureChannelLayer,
    type ServerSecureChannelParent
} from "../dist/source/index.js";

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

describe("OpenSecureChannelRequest - the pre-handling hook rejects", function (this: Mocha.Suite) {
    this.timeout(30000);

    it("does not leave an unhandled rejection and does not open the channel", async () => {
        const rejections: unknown[] = [];
        const spy = (reason: unknown) => rejections.push(reason);
        process.on("unhandledRejection", spy);
        const savedThrottle = ServerSecureChannelLayer.throttleTime;
        const savedClose = ServerSecureChannelLayer.closeDelayAfterRefusal;
        ServerSecureChannelLayer.throttleTime = 10;
        ServerSecureChannelLayer.closeDelayAfterRefusal = 10;
        const transportPair = new TransportPairDirect();
        const channel = new ServerSecureChannelLayer({ parent: null as unknown as ServerSecureChannelParent });
        try {
            channel.setSecurity(MessageSecurityMode.None, SecurityPolicy.None);
            channel.timeout = 50;
            channel.channelId = 8;
            channel.beforeHandleOpenSecureChannelRequest = async () => {
                throw new Error("hook failed");
            };

            const initPromise = new Promise<void>((resolve, reject) => {
                channel.init(transportPair.server, (err) => (err ? reject(err) : resolve()));
            });
            await pause(10);
            transportPair.client.write(fixtures.helloMessage1);
            await initPromise;
            transportPair.client.write(fixtures.openChannelRequest1);

            await pause(500);

            should(rejections.length).eql(0);
            should(channel.isOpened).eql(false);
        } finally {
            process.removeListener("unhandledRejection", spy);
            ServerSecureChannelLayer.throttleTime = savedThrottle;
            ServerSecureChannelLayer.closeDelayAfterRefusal = savedClose;
            channel.close();
        }
    });
});

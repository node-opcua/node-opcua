/**
 * The helpers that run a session-scoped service do not leave a rejected promise behind when
 * the answer cannot be sent: the failure is logged and the client gets a ServiceFault.
 * The server is created and never started: no port is opened.
 */
import { StatusCodes } from "node-opcua-status-code";
import { BrowseResponse, type ServiceFault } from "node-opcua-types";
import should from "should";
import { OPCUAServer } from "../dist/index.js";

// the server is never started; the constructor needs a port
const port = 26871;

type Applier = {
    _apply_on_SessionObject(responseClass: unknown, message: unknown, channel: unknown, action: () => Promise<void>): void;
    _apply_on_Subscription(responseClass: unknown, message: unknown, channel: unknown, action: () => Promise<void>): void;
};

describe("_apply_on_SessionObject / _apply_on_Subscription - a failing answer", function () {
    this.timeout(30_000);
    let server: OPCUAServer;
    before(() => {
        server = new OPCUAServer({ port });
    });
    after(async () => {
        await server.shutdown(0);
    });

    function setup(failFirstSend: boolean) {
        const sent: { response: ServiceFault }[] = [];
        let calls = 0;
        const channel = {
            send_response: (_type: string, response: ServiceFault) => {
                calls++;
                if (failFirstSend && calls === 1) {
                    throw new Error("cannot send");
                }
                sent.push({ response });
            }
        };
        const session = {
            status: "active",
            keepAlive: () => undefined,
            incrementTotalRequestCount: () => undefined,
            incrementRequestTotalCounter: () => undefined,
            incrementRequestErrorCounter: () => undefined,
            getSubscription: () => null
        };
        const message = {
            session,
            // the session is refused: the helper answers with a fault outside of its try/catch
            session_statusCode: StatusCodes.BadSessionIdInvalid,
            request: { subscriptionId: 1 }
        };
        return { channel, message, sent };
    }

    it("answers BadInternalError, with no unhandled rejection, when sending the response throws", async () => {
        const rejections: unknown[] = [];
        const spy = (reason: unknown) => rejections.push(reason);
        process.on("unhandledRejection", spy);
        try {
            const { channel, message, sent } = setup(true);
            (server as unknown as Applier)._apply_on_SessionObject(BrowseResponse, message, channel, async () => undefined);
            await new Promise((resolve) => setTimeout(resolve, 100));
            should(rejections.length).eql(0);
            should(sent.length).eql(1);
            should(sent[0].response.responseHeader.serviceResult).eql(StatusCodes.BadInternalError);
        } finally {
            process.removeListener("unhandledRejection", spy);
        }
    });

    it("does not reject when the fault itself cannot be sent", async () => {
        const rejections: unknown[] = [];
        const spy = (reason: unknown) => rejections.push(reason);
        process.on("unhandledRejection", spy);
        try {
            const { message } = setup(false);
            const channel = {
                send_response: () => {
                    throw new Error("cannot send");
                }
            };
            (server as unknown as Applier)._apply_on_Subscription(BrowseResponse, message, channel, async () => undefined);
            await new Promise((resolve) => setTimeout(resolve, 100));
            should(rejections.length).eql(0);
        } finally {
            process.removeListener("unhandledRejection", spy);
        }
    });
});

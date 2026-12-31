// A response must carry one result per operation of the request. When it does not, the session method
// gives an error to its caller.
import "mocha";
import { AggregateFunction } from "node-opcua-constants";
import { describeWithLeakDetector as describe } from "node-opcua-leak-detector";
import { coerceExpandedNodeId, NodeId } from "node-opcua-nodeid";
import type { Response } from "node-opcua-secure-channel";
import { BrowseNextResponse, BrowseResponse, BrowseResult } from "node-opcua-service-browse";
import { CallMethodResult, CallResponse } from "node-opcua-service-call";
import { HistoryReadResponse, HistoryReadResult } from "node-opcua-service-history";
import { ReadResponse } from "node-opcua-service-read";
import { RegisterNodesResponse } from "node-opcua-service-register-node";
import {
    CreateMonitoredItemsResponse,
    CreateSubscriptionResponse,
    ModifyMonitoredItemsResponse,
    MonitoredItemCreateResult,
    MonitoredItemModifyResult,
    SetMonitoringModeResponse,
    SetPublishingModeResponse
} from "node-opcua-service-subscription";
import { BrowsePath, BrowsePathResult, TranslateBrowsePathsToNodeIdsResponse } from "node-opcua-service-translate-browse-path";
import { WriteResponse } from "node-opcua-service-write";
import { StatusCodes } from "node-opcua-status-code";
import { DataType } from "node-opcua-variant";
import should from "should";
import { ClientMonitoredItemToolbox } from "../source/client_monitored_item_toolbox.js";
import type { ClientSession } from "../source/client_session.js";
import { ClientSessionImpl } from "../source/private/client_session_impl.js";
import type { IClientBase } from "../source/private/i_private_client.js";
import { readHistoryServerCapabilities } from "../source/tools/read_history_server_capabilities.js";

/** calls back later, as the channel does: what the callback throws is logged, and goes nowhere */
function later<T>(callback: (err: Error | null, result?: T) => void, result: T): void {
    setImmediate(() => {
        try {
            callback(null, result);
        } catch (_err) {
            // logged by the channel
        }
    });
}

/** a session whose requests get the given response, delivered as the channel delivers one: later, with no caller above */
function makeSession(response: Response): ClientSessionImpl {
    const client = {
        _secureChannel: { isOpened: () => true },
        performMessageTransaction: (_request: unknown, callback: (err: Error | null, response?: Response) => void) => {
            later(callback, response);
        }
    } as unknown as IClientBase;
    const session = new ClientSessionImpl(client);
    session.authenticationToken = new NodeId();
    return session;
}

/** the error that the promise gives, or "pending" when it is not settled after a short time */
async function outcomeOf(promise: Promise<unknown>): Promise<Error | "resolved" | "pending"> {
    let timer: NodeJS.Timeout | undefined;
    const pending = new Promise<"pending">((resolve) => {
        timer = setTimeout(() => resolve("pending"), 200);
    });
    const settled = promise.then(
        () => "resolved" as const,
        (err: Error) => err
    );
    try {
        return await Promise.race([settled, pending]);
    } finally {
        clearTimeout(timer);
    }
}

describe("ClientSession - a response with a result count that does not match the request", () => {
    const nodeId = "ns=1;s=SomeNode";
    const writeValue = { nodeId, attributeId: 13, value: { value: { dataType: DataType.Double, value: 1 } } };
    const readValueId = () => ({ nodeId, attributeId: 13 });
    const methodToCall = { objectId: "i=2253", methodId: "i=11492", inputArguments: [] };
    const browsePath = () => new BrowsePath({ startingNode: "i=84", relativePath: { elements: [] } });
    const cases: { what: string; response: Response; call: (session: ClientSessionImpl) => Promise<unknown> }[] = [
        {
            what: "browse, no result",
            response: new BrowseResponse({ results: [] }) as unknown as Response,
            call: (session) => session.browse(nodeId)
        },
        {
            what: "browse, one result for two nodes",
            response: new BrowseResponse({ results: [new BrowseResult({})] }) as unknown as Response,
            call: (session) => session.browse([nodeId, nodeId])
        },
        {
            what: "browseNext, no result",
            response: new BrowseNextResponse({ results: [] }) as unknown as Response,
            call: (session) => session.browseNext(Buffer.from("cp"), false)
        },
        {
            what: "readVariableValue, two results for one node",
            response: new ReadResponse({ results: [{}, {}] }) as unknown as Response,
            call: (session) => session.readVariableValue(nodeId)
        },
        {
            what: "readVariableValue, no result",
            response: new ReadResponse({ results: [] }) as unknown as Response,
            call: (session) => session.readVariableValue([nodeId])
        },
        {
            what: "read, one result for two nodes",
            response: new ReadResponse({ results: [{}] }) as unknown as Response,
            call: (session) => session.read([readValueId(), readValueId()])
        },
        {
            what: "read, two results for one node",
            response: new ReadResponse({ results: [{}, {}] }) as unknown as Response,
            call: (session) => session.read([readValueId()])
        },
        {
            what: "read, no result for a single node",
            response: new ReadResponse({ results: [] }) as unknown as Response,
            call: (session) => session.read(readValueId())
        },
        {
            what: "readHistoryValue, no result",
            response: new HistoryReadResponse({ results: [] }) as unknown as Response,
            call: (session) => (session as ClientSession).readHistoryValue(nodeId, new Date(0), new Date())
        },
        {
            what: "readAggregateValue, two results for one node",
            response: new HistoryReadResponse({
                results: [new HistoryReadResult({}), new HistoryReadResult({})]
            }) as unknown as Response,
            call: (session) => session.readAggregateValue({ nodeId }, new Date(0), new Date(), AggregateFunction.Average, 1000)
        },
        {
            what: "write, no result",
            response: new WriteResponse({ results: [] }) as unknown as Response,
            call: (session) => session.write(writeValue)
        },
        {
            what: "write, two results for one value",
            response: new WriteResponse({ results: [StatusCodes.Good, StatusCodes.Good] }) as unknown as Response,
            call: (session) => session.write([writeValue])
        },
        {
            what: "call, no result for a single method",
            response: new CallResponse({ results: [] }) as unknown as Response,
            call: (session) => session.call(methodToCall)
        },
        {
            what: "call, one result for two methods",
            response: new CallResponse({ results: [new CallMethodResult({})] }) as unknown as Response,
            call: (session) => session.call([methodToCall, methodToCall])
        },
        {
            what: "callWithDiagnostics, one result for two methods",
            response: new CallResponse({ results: [new CallMethodResult({})] }) as unknown as Response,
            call: (session) => session.callWithDiagnostics([methodToCall, methodToCall], 0)
        },
        {
            what: "translateBrowsePath, no result for a single path",
            response: new TranslateBrowsePathsToNodeIdsResponse({ results: [] }) as unknown as Response,
            call: (session) => session.translateBrowsePath(browsePath())
        },
        {
            what: "translateBrowsePath, one result for two paths",
            response: new TranslateBrowsePathsToNodeIdsResponse({ results: [new BrowsePathResult({})] }) as unknown as Response,
            call: (session) => session.translateBrowsePath([browsePath(), browsePath()])
        },
        {
            what: "registerNodes, one node for two nodes",
            response: new RegisterNodesResponse({ registeredNodeIds: ["i=1"] }) as unknown as Response,
            call: (session) => session.registerNodes(["i=1", "i=2"])
        },
        {
            what: "setPublishingMode, no result for a single subscription",
            response: new SetPublishingModeResponse({ results: [] }) as unknown as Response,
            call: (session) => session.setPublishingMode(true, 1)
        },
        {
            what: "setPublishingMode, one result for two subscriptions",
            response: new SetPublishingModeResponse({ results: [StatusCodes.Good] }) as unknown as Response,
            call: (session) => session.setPublishingMode(true, [1, 2])
        }
    ];
    for (const { what, response, call } of cases) {
        it(`gives an error to the caller: ${what}`, async () => {
            const outcome = await outcomeOf(call(makeSession(response)));
            should(outcome).be.instanceOf(Error);
            (outcome as Error).message.should.match(/result\(s\) for \d+ operation\(s\)/);
        });
    }

    it("still gives the results when the count matches", async () => {
        const session = makeSession(new WriteResponse({ results: [StatusCodes.Good] }) as unknown as Response);
        const statusCode = await session.write(writeValue);
        should(statusCode).eql(StatusCodes.Good);
    });

    it("read still gives the values when the count matches", async () => {
        const one = await makeSession(new ReadResponse({ results: [{}] }) as unknown as Response).read(readValueId());
        should(one).not.be.instanceOf(Array);
        should(one.statusCode).eql(StatusCodes.Good);
        const two = await makeSession(new ReadResponse({ results: [{}, {}] }) as unknown as Response).read([
            readValueId(),
            readValueId()
        ]);
        two.length.should.eql(2);
    });
});

describe("ClientSubscription and its items - a response that the client cannot use", () => {
    it("createSubscription2 gives an error when the revised parameters do not fit the session timeout", async () => {
        const response = new CreateSubscriptionResponse({
            subscriptionId: 1,
            revisedPublishingInterval: 4294967295,
            revisedLifetimeCount: 100,
            revisedMaxKeepAliveCount: 10
        });
        const session = makeSession(response as unknown as Response);
        session.timeout = 60000;
        const outcome = await outcomeOf(
            session.createSubscription2({ requestedPublishingInterval: 100, requestedMaxKeepAliveCount: 10 })
        );
        should(outcome).be.instanceOf(Error);
    });

    it("createSubscription2 gives an error when the response has no usable publishing interval", async () => {
        const response = new CreateSubscriptionResponse({
            subscriptionId: 1,
            revisedPublishingInterval: Number.NaN,
            revisedLifetimeCount: 100,
            revisedMaxKeepAliveCount: 10
        });
        const session = makeSession(response as unknown as Response);
        session.timeout = 60000;
        const outcome = await outcomeOf(
            session.createSubscription2({ requestedPublishingInterval: 100, requestedMaxKeepAliveCount: 10 })
        );
        should(outcome).be.instanceOf(Error);
    });

    it("createSubscription2 gives an error when the response has the subscriptionId of another subscription", async () => {
        const response = new CreateSubscriptionResponse({
            subscriptionId: 1,
            revisedPublishingInterval: 100,
            revisedLifetimeCount: 100,
            revisedMaxKeepAliveCount: 10
        });
        const session = makeSession(response as unknown as Response);
        session.timeout = 60000;
        session.getPublishEngine().subscriptionMap[1] = {} as never;
        const outcome = await outcomeOf(
            session.createSubscription2({ requestedPublishingInterval: 100, requestedMaxKeepAliveCount: 10 })
        );
        should(outcome).be.instanceOf(Error);
    });

    function fakeSubscription(session: unknown) {
        return {
            subscriptionId: 1,
            hasSession: true,
            isActive: true,
            session,
            monitoredItems: {},
            _recreationCount: 0,
            _hasBeenRecreatedSince: () => false,
            _noteLostCreations: () => {},
            _deleteOnServer: () => {}
        } as never;
    }

    it("modify gives an error when the response has no result for the item", async () => {
        const session = {
            modifyMonitoredItems: (_request: unknown, callback: (err: Error | null, r?: ModifyMonitoredItemsResponse) => void) =>
                later(callback, new ModifyMonitoredItemsResponse({ results: [] }))
        };
        const item = { monitoredItemId: 5, monitoringParameters: { clientHandle: 1 } } as never;
        const promise = new Promise((resolve, reject) => {
            ClientMonitoredItemToolbox._toolbox_modify(fakeSubscription(session), [item], { samplingInterval: 10 }, 2, (err) =>
                err ? reject(err) : resolve(undefined)
            );
        });
        const outcome = await outcomeOf(promise);
        should(outcome).be.instanceOf(Error);
        (outcome as Error).message.should.match(/0 result\(s\) for 1 operation\(s\)/);
    });

    it("modify still gives the results when the count matches", async () => {
        const session = {
            modifyMonitoredItems: (_request: unknown, callback: (err: Error | null, r?: ModifyMonitoredItemsResponse) => void) =>
                later(callback, new ModifyMonitoredItemsResponse({ results: [new MonitoredItemModifyResult({})] }))
        };
        const item = { monitoredItemId: 5, monitoringParameters: { clientHandle: 1 } } as never;
        const promise = new Promise((resolve, reject) => {
            ClientMonitoredItemToolbox._toolbox_modify(fakeSubscription(session), [item], { samplingInterval: 10 }, 2, (err) =>
                err ? reject(err) : resolve(undefined)
            );
        });
        should(await outcomeOf(promise)).eql("resolved");
    });

    it("setMonitoringMode gives an error, and keeps the mode of the item, when the response has no result", async () => {
        const session = {
            setMonitoringMode: (_request: unknown, callback: (err: Error | null, r?: SetMonitoringModeResponse) => void) =>
                later(callback, new SetMonitoringModeResponse({ results: [] }))
        };
        let mode: unknown = "unchanged";
        const item = {
            monitoredItemId: 5,
            internalSetMonitoringMode: (m: unknown) => {
                mode = m;
            }
        } as never;
        const promise = new Promise((resolve, reject) => {
            ClientMonitoredItemToolbox._toolbox_setMonitoringMode(fakeSubscription(session), [item], 2, (err) =>
                err ? reject(err) : resolve(undefined)
            );
        });
        const outcome = await outcomeOf(promise);
        should(outcome).be.instanceOf(Error);
        (outcome as Error).message.should.match(/0 result\(s\) for 1 operation\(s\)/);
        should(mode).eql("unchanged");
    });

    it("monitor gives an error when the response has more results than items", async () => {
        const session = {
            createMonitoredItems: (_request: unknown, callback: (err: Error | null, r?: CreateMonitoredItemsResponse) => void) =>
                later(
                    callback,
                    new CreateMonitoredItemsResponse({
                        results: [new MonitoredItemCreateResult({}), new MonitoredItemCreateResult({})]
                    })
                )
        };
        let terminatedWith: Error | undefined;
        const item = {
            monitoringParameters: { clientHandle: 1 },
            statusCode: StatusCodes.Good,
            _prepare_for_monitoring: () => ({ itemToMonitor: { nodeId: "i=2258", attributeId: 13 } }),
            _before_create: () => {},
            _after_create: () => {},
            _terminate_and_emit: (err: Error) => {
                terminatedWith = err;
            }
        } as never;
        const promise = new Promise((resolve, reject) => {
            ClientMonitoredItemToolbox._toolbox_monitor(fakeSubscription(session), 2, [item], (err) =>
                err ? reject(err) : resolve(undefined)
            );
        });
        const outcome = await outcomeOf(promise);
        should(outcome).be.instanceOf(Error);
        (outcome as Error).message.should.match(/2 result\(s\) for 1 operation\(s\)/);
        should(terminatedWith).be.instanceOf(Error);
    });

    it("readHistoryServerCapabilities gives an error when the browse path has no target", async () => {
        const session = {
            translateBrowsePath: (_browsePath: unknown, callback: (err: Error | null, r?: BrowsePathResult) => void) =>
                later(callback, new BrowsePathResult({ statusCode: StatusCodes.Good, targets: [] }))
        } as unknown as ClientSession;
        const outcome = await outcomeOf(readHistoryServerCapabilities(session));
        should(outcome).be.instanceOf(Error);
    });

    it("readHistoryServerCapabilities gives an error when the target is another node", async () => {
        const session = {
            translateBrowsePath: (_browsePath: unknown, callback: (err: Error | null, r?: BrowsePathResult) => void) =>
                later(
                    callback,
                    new BrowsePathResult({ statusCode: StatusCodes.Good, targets: [{ targetId: coerceExpandedNodeId("i=85") }] })
                )
        } as unknown as ClientSession;
        const outcome = await outcomeOf(readHistoryServerCapabilities(session));
        should(outcome).be.instanceOf(Error);
    });
});

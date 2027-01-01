/**
 * @module node-opcua-client-private
 */

import chalk from "chalk";
import { assert } from "node-opcua-assert";
import { invalidateExtraDataTypeManager } from "node-opcua-client-dynamic-extension-object";
import { checkDebugFlag, make_debugLog, make_errorLog, make_warningLog } from "node-opcua-debug";
import { TransferSubscriptionsRequest, type TransferSubscriptionsResponse } from "node-opcua-service-subscription";
import { StatusCodes } from "node-opcua-status-code";
import { CloseSessionRequest } from "node-opcua-types";
import type { ClientSessionImpl, Reconnectable } from "../client_session_impl.js";
import type { ClientSubscriptionImpl } from "../client_subscription_impl.js";
import type { IClientBase } from "../i_private_client.js";
import { republish } from "./client_publish_engine_reconnection.js";
import { recreateSubscriptionAndMonitoredItem } from "./client_subscription_reconnection.js";

const debugLog = make_debugLog("RECONNECTION");
const doDebug = checkDebugFlag("RECONNECTION");
const errorLog = make_errorLog("RECONNECTION");
const warningLog = make_warningLog("RECONNECTION");

function _shouldNotContinue3(client: IClientBase) {
    if (!client._secureChannel) {
        return new Error("Failure during reconnection : client or session is not usable anymore");
    }
    return null;
}

export function _shouldNotContinue(session: ClientSessionImpl) {
    if (!session._client || session.hasBeenClosed() || !session._client._secureChannel || session._client.isUnusable()) {
        return new Error("Failure during reconnection : client or session is not usable anymore");
    }
    return null;
}
export function _shouldNotContinue2(subscription: ClientSubscriptionImpl) {
    if (!subscription.hasSession) {
        return new Error("Failure during reconnection : client or session is not usable anymore");
    }
    return _shouldNotContinue(subscription.session);
}

function _throwIfShouldNotContinue(session: ClientSessionImpl): void {
    const err = _shouldNotContinue(session);
    if (err) throw err;
}

//
// a new secure channel has be created, we need to reactivate the corresponding session,
// and reestablish the subscription and restart the publish engine.
//
//
// see OPC UA part 4 ( version 1.03 ) figure 34 page 106
// 6.5 Reestablishing subscription....
//
//
//
//                      +---------------------+
//                      | CreateSecureChannel |
//                      | CreateSession       |
//                      | ActivateSession     |
//                      +---------------------+
//                                |
//                                |
//                                v
//                      +---------------------+
//                      | CreateSubscription  |<-------------------------------------------------------------+
//                      +---------------------+                                                              |
//                                |                                                                         (1)
//                                |
//                                v
//                      +---------------------+
//     (2)------------->| StartPublishEngine  |
//                      +---------------------+
//                                |
//                                V
//                      +---------------------+
//             +------->| Monitor Connection  |
//             |        +---------------------+
//             |                    |
//             |                    v
//             |          Good    /   \
//             +-----------------/ SR? \______Broken_____+
//                               \     /                 |
//                                \   /                  |
//                                                       |
//                                                       v
//                                                 +---------------------+
//                                                 |                     |
//                                                 | CreateSecureChannel |<-----+
//                                                 |                     |      |
//                                                 +---------------------+      |
//                                                         |                    |
//                                                         v                    |
//                                                       /   \                  |
//                                                      / SR? \______Bad________+
//                                                      \     /
//                                                       \   /
//                                                         |
//                                                         |Good
//                                                         v
//                                                 +---------------------+
//                                                 |                     |
//                                                 | ActivateSession     |
//                                                 |                     |
//                                                 +---------------------+
//                                                         |
//                                  +----------------------+
//                                  |
//                                  v                    +-------------------+       +----------------------+
//                                /   \                  | CreateSession     |       |                      |
//                               / SR? \______Bad_____>  | ActivateSession   |----->  | TransferSubscription |
//                               \     /                 |                   |       |                      |       (1)
//                                \   /                  +-------------------+       +----------------------+        ^
//                                  | Good                                                      |                    |
//                                  v   (for each subscription)                                 |                    |
//                          +--------------------+                                            /   \                  |
//                          |                    |                                     OK    / OK? \______Bad________+
//                          | RePublish          |<----------------------------------------- \     /
//                      +-->|                    |                                            \   /
//                      |   +--------------------+
//                      |           |
//                      |           v
//                      | GOOD    /   \
//                      +------  / SR? \______Bad SubscriptionInvalidId______>(1)
// (2)                           \     /
//  ^                             \   /
//  |                               |
//  |                               |
//  |      BadMessageNotAvailable   |
//  +-------------------------------+

function _ask_for_subscription_republish(session: ClientSessionImpl, callback: (err?: Error) => void) {
    // prettier-ignore
    {
        const err = _shouldNotContinue(session);
        if (err) {
            return callback(err);
        }
    }

    doDebug && debugLog(chalk.bgCyan.yellow.bold("_ask_for_subscription_republish "));
    // assert(session.getPublishEngine().nbPendingPublishRequests === 0,
    //   "at this time, publish request queue shall still be empty");

    const engine = session.getPublishEngine();
    republish(engine, (err?: Error) => {
        doDebug && debugLog("_ask_for_subscription_republish :  republish sent");
        // prettier-ignore
        {
            const err = _shouldNotContinue(session);
            if (err) {
                return callback(err);
            }
        }

        doDebug && debugLog(chalk.bgCyan.green.bold("_ask_for_subscription_republish done "), err ? err.message : "OK");
        if (err) {
            warningLog("republish has failed with error :", err.message);
            doDebug && debugLog("_ask_for_subscription_republish has :  recreating subscription");
            if (!session._client) {
                return callback(new Error("_ask_for_subscription_republish: session has no client"));
            }
            return repair_client_session_by_recreating_a_new_session(session._client, session, callback);
        }

        // republish() gives no error when the connection breaks: the repair is not complete in this case
        if (!session.isChannelValid()) {
            return callback(new Error("the connection was lost during Republish"));
        }

        callback();
    });
}

function create_session_and_repeat_if_failed(client: IClientBase, session: ClientSessionImpl): Promise<ClientSessionImpl> {
    return new Promise<ClientSessionImpl>((resolve, reject) => {
        _throwIfShouldNotContinue(session);

        doDebug && debugLog(chalk.bgWhite.red("    => creating a new session ...."));
        // create new session, based on old session,
        // so we can reuse subscriptions data
        client.__createSession_step2(session, (err: Error | null, session1?: ClientSessionImpl) => {
            const abortErr = _shouldNotContinue(session);
            if (abortErr) return reject(abortErr);

            if (!err && session1) {
                assert(session === session1, "session should have been recycled");
                resolve(session);
            } else {
                doDebug && debugLog("Cannot complete subscription republish err = ", err?.message);
                reject(err || new Error("Failed to create session"));
            }
        });
    });
}

function activate_session(client: IClientBase, session: ClientSessionImpl, newSession: ClientSessionImpl): Promise<void> {
    return new Promise<void>((resolve, reject) => {
        _throwIfShouldNotContinue(session);

        doDebug && debugLog(chalk.bgWhite.red("    => activating a new session ...."));

        if (!newSession.userIdentityInfo) {
            reject(new Error("activate_session: newSession has no userIdentityInfo"));
            return;
        }
        client._activateSession(newSession, newSession.userIdentityInfo, (err: Error | null, _session1?: ClientSessionImpl) => {
            /* c8 ignore next */
            doDebug && debugLog("    =>  activating a new session .... Done err=", err ? err.message : "null");
            if (err) {
                doDebug &&
                    debugLog(
                        "reactivation of the new session has failed: let be smart and close it before failing this repair attempt"
                    );
                // but just on the server side, not on the client side
                const closeSessionRequest = new CloseSessionRequest({
                    requestHeader: {
                        authenticationToken: newSession.authenticationToken
                    },
                    deleteSubscriptions: true
                });
                newSession._client?.performMessageTransaction(closeSessionRequest, (err2?: Error | null) => {
                    if (err2) {
                        warningLog("closing session", err2.message);
                    }
                    /* c8 ignore next */
                    doDebug && debugLog("the temporary replacement session is now closed");
                    /* c8 ignore next */
                    doDebug && debugLog(" err ", err.message, "propagated upwards");
                    reject(err);
                });
            } else {
                resolve();
            }
        });
    });
}

async function recreateSubscriptions(
    session: ClientSessionImpl,
    newSession: ClientSessionImpl,
    subscriptionsToRecreate: number[]
): Promise<void> {
    for (const subscriptionId of subscriptionsToRecreate) {
        _throwIfShouldNotContinue(session);

        if (!session.getPublishEngine().hasSubscription(subscriptionId)) {
            doDebug && debugLog(chalk.red("          => CANNOT RECREATE SUBSCRIPTION  "), subscriptionId);
            continue;
        }
        const subscription = session.getPublishEngine().getSubscription(subscriptionId);
        doDebug && debugLog(chalk.red("          => RECREATING SUBSCRIPTION  "), subscriptionId);
        assert(subscription.session === newSession, "must have the new session");

        try {
            await recreateSubscriptionAndMonitoredItem(subscription);
            doDebug &&
                debugLog(
                    chalk.cyan("          => RECREATING SUBSCRIPTION  AND MONITORED ITEM DONE subscriptionId="),
                    subscriptionId
                );
        } catch (err) {
            doDebug && debugLog(`_recreateSubscription failed !${(err as Error).message}`);
        }
    }
    _throwIfShouldNotContinue(session);
}

function attempt_subscription_transfer(
    _client: IClientBase,
    session: ClientSessionImpl,
    newSession: ClientSessionImpl
): Promise<void> {
    return new Promise<void>((resolve, reject) => {
        _throwIfShouldNotContinue(session);

        // the subscriptions of the old session, without those that a previous attempt dealt with
        const engine = session.getPublishEngine();
        const subscriptionsIds = (session._unfinishedRepair?.subscriptionsToTransfer ?? engine.getSubscriptionIds()).filter((id) =>
            engine.hasSubscription(id)
        );

        doDebug && debugLog("  session subscriptionCount = ", newSession.getPublishEngine().subscriptionCount);
        if (subscriptionsIds.length === 0) {
            doDebug && debugLog(" No subscriptions => skipping transfer subscriptions");
            return resolve(); // no need to transfer subscriptions
        }
        doDebug && debugLog("    => asking server to transfer subscriptions = [", subscriptionsIds.join(", "), "]");

        // Transfer subscriptions - ask for initial values....
        const subscriptionsToTransfer = new TransferSubscriptionsRequest({
            sendInitialValues: true,
            subscriptionIds: subscriptionsIds
        });

        if (newSession.getPublishEngine().nbPendingPublishRequests !== 0) {
            warningLog("Warning : we should not be publishing here");
        }
        newSession.transferSubscriptions(
            subscriptionsToTransfer,
            (err: Error | null, transferSubscriptionsResponse?: TransferSubscriptionsResponse) => {
                // may be the connection with server has been disconnected
                const abortErr = _shouldNotContinue(session);
                if (abortErr) return reject(abortErr);

                if (err || !transferSubscriptionsResponse) {
                    warningLog(chalk.bgCyan("May be the server is not supporting this feature"));
                    // when transfer subscription has failed, we have no other choice but
                    // recreate the subscriptions on the server side
                    const subscriptionsToRecreate = [...(subscriptionsToTransfer.subscriptionIds || [])];
                    warningLog(chalk.bgCyan("We need to recreate entirely the subscription"));
                    recreateSubscriptions(session, newSession, subscriptionsToRecreate)
                        .then(() => resolve())
                        .catch((e) => reject(e));
                    return;
                }

                const results = transferSubscriptionsResponse.results || [];
                /* c8 ignore start */
                if (doDebug) {
                    debugLog(
                        chalk.cyan("    =>  transfer subscriptions  done"),
                        results.map((x) => x.statusCode.toString()).join(" ")
                    );
                }
                /* c8 ignore stop */

                const subscriptionsToRecreate = [];

                // some subscriptions may be marked as invalid on the server side ..
                // those one need to be recreated and repaired ....
                for (let i = 0; i < results.length; i++) {
                    const statusCode = results[i].statusCode;
                    if (statusCode.equals(StatusCodes.BadNothingToDo)) {
                        // the subscription belongs to this session already: a previous attempt transferred it,
                        // and the connection broke before the reply. To recreate it would leave a duplicate.
                        doDebug && debugLog("         SUBSCRIPTION ", subscriptionsIds[i], " IS TRANSFERRED ALREADY");
                    } else if (statusCode.isNotGood()) {
                        // the subscription could not be transferred (BadSubscriptionIdInvalid when the
                        // subscription no longer exists, BadUserAccessDenied when the server refuses the
                        // transfer per OPC UA Part 4 §5.13.7, ...). Whatever the reason, recreate it here
                        // directly on the new session instead of relying on the subsequent Republish step
                        // to notice and repair it (which would otherwise cost an extra failed round-trip).
                        doDebug &&
                            debugLog(
                                chalk.red("         WARNING SUBSCRIPTION  "),
                                subscriptionsIds[i],
                                chalk.red(" SHOULD BE RECREATED ("),
                                statusCode.toString(),
                                chalk.red(")")
                            );

                        subscriptionsToRecreate.push(subscriptionsIds[i]);
                    } else {
                        const availableSequenceNumbers = results[i].availableSequenceNumbers;

                        doDebug &&
                            debugLog(
                                chalk.green("         SUBSCRIPTION "),
                                subscriptionsIds[i],
                                chalk.green(" CAN BE REPAIRED AND AVAILABLE "),
                                availableSequenceNumbers
                            );
                        // should be Good.
                    }
                }
                doDebug && debugLog("  new session subscriptionCount = ", newSession.getPublishEngine().subscriptionCount);

                recreateSubscriptions(session, newSession, subscriptionsToRecreate)
                    .then(() => resolve())
                    .catch((e) => reject(e));
            }
        );
    });
}

async function repair_client_session_by_recreating_a_new_session_async(
    client: IClientBase,
    session: ClientSessionImpl
): Promise<void> {
    _throwIfShouldNotContinue(session);

    // As we don't know if server has been rebooted or not,
    // and may be upgraded in between, we have to invalidate the extra data type manager
    invalidateExtraDataTypeManager(session);

    /* c8 ignore start */
    if (doDebug) {
        debugLog(" repairing client session by_recreating a new session for old session ", session.sessionId.toString());
    }
    /* c8 ignore stop */

    const listenerCountBefore = session.listenerCount("");

    // Step 1: create new session
    const newSession = await create_session_and_repeat_if_failed(client, session);
    // from now on ActivateSession can succeed on the new session, and says nothing about its subscriptions
    session._unfinishedRepair = { subscriptionsToTransfer: session.getPublishEngine().getSubscriptionIds() };
    _throwIfShouldNotContinue(session);

    // Step 2: activate new session
    await activate_session(client, session, newSession);
    _throwIfShouldNotContinue(session);

    await repair_subscriptions_on_new_session(client, session, newSession);

    const listenerCountAfter = session.listenerCount("");
    assert(newSession === session);
    doDebug && debugLog("listenerCountBefore =", listenerCountBefore, "listenerCountAfter = ", listenerCountAfter);
}

/**
 * the part of the repair that comes after the activation of the new session.
 * When it fails, the next attempt runs it again from the start, on the same session.
 */
async function repair_subscriptions_on_new_session(
    client: IClientBase,
    session: ClientSessionImpl,
    newSession: ClientSessionImpl
): Promise<void> {
    // Step 3: before subscription repair hook
    if (client.beforeSubscriptionRecreate) {
        const hookErr = await client.beforeSubscriptionRecreate(newSession);
        _throwIfShouldNotContinue(session);
        if (hookErr) {
            throw hookErr;
        }
    }

    // Step 4: attempt subscription transfer
    await attempt_subscription_transfer(client, session, newSession);
    if (session._unfinishedRepair) {
        // each one is transferred, or created again: a subscription that could not be is marked as incomplete,
        // and the Republish step takes care of it
        session._unfinishedRepair.subscriptionsToTransfer = [];
    }
    _throwIfShouldNotContinue(session);

    // Step 5: ask for subscription republish
    await new Promise<void>((resolve, reject) => {
        _ask_for_subscription_republish(newSession, (err) => {
            if (err) {
                warningLog("warning: Subscription republished has failed ", err.message);
                reject(err);
            } else {
                resolve();
            }
        });
    });
    _throwIfShouldNotContinue(session);

    session._unfinishedRepair = undefined;
}

function repair_client_session_by_recreating_a_new_session(
    client: IClientBase,
    session: ClientSessionImpl,
    callback: (err?: Error) => void
) {
    repair_client_session_by_recreating_a_new_session_async(client, session)
        .then(() => callback())
        .catch((err) => {
            doDebug && debugLog("repair_client_session_by_recreating_a_new_session failed with ", err.message);
            callback(err);
        });
}

function _repair_client_session(client: IClientBase, session: ClientSessionImpl, callback: (err?: Error) => void): void {
    const callback2 = (err2?: Error) => {
        doDebug &&
            debugLog("Session repair completed with err: ", err2 ? err2.message : "<no error>", session.sessionId.toString());
        if (!err2) {
            // The only place where a repair resumes the publishing, whichever path it took. The connection break
            // drained the queue of PublishRequests, and this fills it again (issue 1524).
            session.getPublishEngine().suspend(false);
            session.emit("session_repaired");
        } else {
            session.emit("session_repaired_failed", err2);
        }
        callback(err2);
    };

    if (doDebug) {
        doDebug && debugLog(chalk.yellow("  TRYING TO REACTIVATE EXISTING SESSION"), session.sessionId.toString());
        doDebug && debugLog("   SubscriptionIds :", session.getPublishEngine().getSubscriptionIds());
    }

    // prettier-ignore
    {
        const err = _shouldNotContinue(session);
        if (err) {
            callback(err);
            return;
        }
    }

    if (!session.userIdentityInfo) {
        callback(new Error("_repair_client_session: session has no userIdentityInfo"));
        return;
    }
    // No PublishRequest before the end of Republish (OPC 10000-4 6.7). When this attempt fails, the engine
    // stays suspended until an attempt succeeds.
    session.getPublishEngine().suspend(true);

    client._activateSession(session, session.userIdentityInfo, (err: Error | null, _session2?: ClientSessionImpl) => {
        // prettier-ignore
        {
            const err = _shouldNotContinue(session);
            if (err) {
                return callback(err);
            }
        }
        //
        // Note: current limitation :
        //  - The reconnection doesn't work yet, if connection break is caused by a server that crashes and restarts.
        //
        doDebug && debugLog("   ActivateSession : ", err ? chalk.red(err.message) : chalk.green(" SUCCESS !!! "));
        if (err) {
            //  activate old session has failed => let's  recreate a new Channel and transfer the subscription
            return repair_client_session_by_recreating_a_new_session(client, session, callback2);
        } else if (session._unfinishedRepair) {
            // this session replaces a lost one, and a previous attempt failed after its creation: resume at the hook
            repair_subscriptions_on_new_session(client, session, session).then(
                () => callback2(),
                (err2: Error) => callback2(err2)
            );
        } else {
            // activate old session has succeeded => let's call Republish
            return _ask_for_subscription_republish(session, callback2);
        }
    });
}

type EmptyCallback = (err?: Error) => void;

export function repair_client_session(client: IClientBase, session: ClientSessionImpl, callback: EmptyCallback): void {
    if (!client) {
        doDebug && debugLog("Aborting reactivation of old session because user requested session to be close");
        callback();
        return;
    }
    doDebug && debugLog(chalk.yellow("Starting client session repair"));

    const privateSession = session as unknown as Reconnectable;
    privateSession._reconnecting = privateSession._reconnecting || {
        reconnecting: false,
        pendingCallbacks: [],
        pendingTransactions: []
    };

    if (session.hasBeenClosed()) {
        privateSession._reconnecting.reconnecting = false;
        doDebug && debugLog("Aborting reactivation of old session because session has been closed");
        session.flushPendingTransactions(new Error("Session has been closed while the transaction was waiting for reconnection"));
        callback();
        return;
    }
    if (privateSession._reconnecting.reconnecting) {
        doDebug && debugLog(chalk.bgCyan("Reconnection is already happening for session"), session.sessionId.toString());
        privateSession._reconnecting.pendingCallbacks.push(callback);
        return;
    }

    privateSession._reconnecting.reconnecting = true;

    const repeatedAction = (callback: EmptyCallback) => {
        // prettier-ignore
        {
            const err = _shouldNotContinue(session);
            if (err) {
                return callback(err);
            }
        }

        _repair_client_session(client, session, (err) => {
            // prettier-ignore
            {
                const err = _shouldNotContinue(session);
                if (err) {
                    return callback(err);
                }
            }

            if (err) {
                errorLog(
                    chalk.red("session restoration has failed! err ="),
                    err.message,
                    session.sessionId.toString(),
                    " => Let's retry"
                );
                if (!session.hasBeenClosed()) {
                    const delay = 2000;
                    errorLog(chalk.red(`... will retry session repair... in ${delay} ms`));
                    setTimeout(() => {
                        {
                            const err = _shouldNotContinue(session);
                            if (err) {
                                warningLog("cancelling session repair");
                                return callback(err);
                            }
                        }
                        errorLog(chalk.red("Retrying session repair..."));
                        repeatedAction(callback);
                    }, delay);
                    return;
                } else {
                    errorLog(chalk.red("session restoration should be interrupted because session has been closed forcefully"));
                }
                // session does not need to be repaired anymore
                callback();
                return;
            }

            /* c8 ignore next */
            doDebug && debugLog(chalk.yellow("session has been restored"), session.sessionId.toString());
            session.emit("session_restored");
            for (const subscription of Object.values(session.getPublishEngine().subscriptionMap)) {
                (subscription as ClientSubscriptionImpl)._settleLostRequests();
            }
            callback(err);
        });
    };
    repeatedAction((err) => {
        privateSession._reconnecting.reconnecting = false;
        const otherCallbacks = privateSession._reconnecting.pendingCallbacks.splice(0);

        otherCallbacks.forEach((c: EmptyCallback) => {
            c(err);
        });
        callback(err);

        // Resolve what the application asked for while the channel was down - after the repair
        // callbacks have run, so the session is fully usable by the time anything is replayed.
        // On failure they are failed rather than held across the client's retry delay: a caller
        // waiting without bound is worse than an error it can act on.
        session.flushPendingTransactions(err ?? null);
    });
}

export async function repair_client_sessions(client: IClientBase, callback: (err?: Error) => void): Promise<void> {
    // repair session
    const sessions = client.getSessions();
    doDebug && debugLog(chalk.red.bgWhite(" Starting sessions reactivation", sessions.length));

    const allErrors: (Error | undefined)[] = [];
    for (const session of sessions) {
        await new Promise<void>((resolve) => {
            repair_client_session(client, session as ClientSessionImpl, (err) => {
                allErrors.push(err);
                resolve();
            });
        });
    }

    // prettier-ignore
    {
        const err = _shouldNotContinue3(client);
        if (err) {
            return callback(err);
        }
    }

    const firstError = allErrors.find((e) => e != null);
    callback(firstError);
}

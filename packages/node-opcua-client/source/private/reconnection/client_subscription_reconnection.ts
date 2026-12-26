import { promisify } from "node:util";
import assert from "node-opcua-assert";
import { TimestampsToReturn } from "node-opcua-data-value";
import { checkDebugFlag, make_debugLog, make_warningLog } from "node-opcua-debug";
import {
    createMonitoredItemsLimit,
    type IBasicSessionReadAsync,
    type IBasicSessionWithSubscription,
    readOperationLimits
} from "node-opcua-pseudo-session";
import {
    CreateMonitoredItemsRequest,
    type CreateMonitoredItemsResponse,
    type MonitoredItemCreateRequestOptions
} from "node-opcua-types";
import type { ClientMonitoredItemBaseMap, ClientSubscription } from "../../client_subscription.js";
import type { ClientMonitoredItemImpl } from "../client_monitored_item_impl.js";
import { __create_subscription, type ClientSubscriptionImpl } from "../client_subscription_impl.js";
import { _shouldNotContinue } from "./reconnection.js";

const debugLog = make_debugLog("RECONNECTION");
const doDebug = checkDebugFlag("RECONNECTION");
const warningLog = make_warningLog("RECONNECTION");

async function createMonitoredItemsAndRespectOperationalLimits(
    session: IBasicSessionReadAsync & IBasicSessionWithSubscription,
    createMonitorItemsRequest: CreateMonitoredItemsRequest
): Promise<CreateMonitoredItemsResponse> {
    const operationalLimits = await readOperationLimits(session);
    const createMonitoredItemResponse = await createMonitoredItemsLimit(
        operationalLimits.maxMonitoredItemsPerCall || 0,
        session,
        createMonitorItemsRequest
    );
    return createMonitoredItemResponse;
}

async function adjustMonitoredItemNodeIds(_subscription: ClientSubscription, _oldMonitoredItems: ClientMonitoredItemBaseMap) {
    // to Do
}
/**
 *  utility function to recreate new subscription

 */
export async function recreateSubscriptionAndMonitoredItem(subscription: ClientSubscription): Promise<void> {
    const subscriptionImpl = subscription as ClientSubscriptionImpl;
    const isIncomplete = subscriptionImpl._isRecreationIncomplete;
    await subscriptionImpl._trackRecreation(async () => {
        if (isIncomplete) {
            await _deleteIncompleteSubscription(subscriptionImpl);
        }
        await _recreate(subscription);
    });
}

/**
 * The previous attempt was interrupted: nobody knows which items the server has. Delete the subscription
 * and start again. This leaves no duplicate, and needs no optional service of the server.
 */
async function _deleteIncompleteSubscription(subscription: ClientSubscriptionImpl): Promise<void> {
    if (!subscription.isActive) return;
    // the result does not matter: BadSubscriptionIdInvalid means that the server has nothing to delete
    await subscription.session.deleteSubscriptions({ subscriptionIds: [subscription.subscriptionId] });
}

async function _recreate(_subscription: ClientSubscription): Promise<void> {
    /* c8 ignore next */
    doDebug && debugLog("recreateSubscriptionAndMonitoredItem", _subscription.subscriptionId.toString());

    const subscription = _subscription as ClientSubscriptionImpl;
    if (!subscription.isActive) {
        /* c8 ignore next */
        doDebug && debugLog("Subscription is not in a valid state");
        return;
    }

    const oldMonitoredItems = subscription.monitoredItems;
    const oldSubscriptionId = subscription.subscriptionId;

    subscription.publishEngine.unregisterSubscription(oldSubscriptionId);

    try {
        await promisify(__create_subscription)(subscription);
    } catch (err) {
        // keep the subscription in the engine, or no repair would find it any more
        if (subscription.subscriptionId === oldSubscriptionId) {
            subscription.publishEngine.restoreSubscription(oldSubscriptionId, subscription);
        }
        throw err;
    }
    // no request can start between this line and the list of the items to create: all the awaits are
    // on resolved promises. An item is then either in the list, or requested on the new subscription.
    subscription._forgetPreviousSubscription(oldSubscriptionId);

    const _err = _shouldNotContinue(subscription.session);
    if (_err) {
        throw _err;
    }

    if (subscription.subscriptionId !== oldSubscriptionId) {
        subscription.emit("subscriptionId_changed", subscription.subscriptionId, oldSubscriptionId);
    }

    const _test = subscription.publishEngine.getSubscription(subscription.subscriptionId);

    /* c8 ignore next */
    doDebug && debugLog("recreating ", Object.keys(oldMonitoredItems).length, " monitored Items");
    // re-create monitored items
    const itemsToCreate: MonitoredItemCreateRequestOptions[] = [];

    await adjustMonitoredItemNodeIds(subscription, oldMonitoredItems);

    for (const monitoredItem of Object.values(oldMonitoredItems)) {
        assert(monitoredItem.monitoringParameters.clientHandle > 0);
        itemsToCreate.push({
            itemToMonitor: monitoredItem.itemToMonitor,
            monitoringMode: monitoredItem.monitoringMode,
            requestedParameters: monitoredItem.monitoringParameters
        });
    }

    const createMonitorItemsRequest = new CreateMonitoredItemsRequest({
        itemsToCreate,
        subscriptionId: subscription.subscriptionId,
        timestampsToReturn: TimestampsToReturn.Both // this.timestampsToReturn,
    });

    const session = subscription.session;
    /* c8 ignore start */
    if (!session) {
        throw new Error("no session");
    }
    /* c8 ignore stop */

    /* c8 ignore next */
    doDebug && debugLog("Recreating ", itemsToCreate.length, " monitored items");

    const response = await createMonitoredItemsAndRespectOperationalLimits(session, createMonitorItemsRequest);
    const monitoredItemResults = response.results || [];

    const terminatedMeanwhile: { monitoredItemId?: number }[] = [];
    let _errCount = 0;
    monitoredItemResults.forEach((monitoredItemResult, index) => {
        const itemToCreate = itemsToCreate[index];
        /* c8 ignore start */
        if (!itemToCreate?.requestedParameters) {
            _errCount++;
            return;
        }
        /* c8 ignore stop */
        const clientHandle = itemToCreate.requestedParameters.clientHandle;
        /* c8 ignore start */
        if (!clientHandle) {
            _errCount++;
            return;
        }
        /* c8 ignore stop */
        const monitoredItem = subscription.monitoredItems[clientHandle] as ClientMonitoredItemImpl;
        if (monitoredItem) {
            monitoredItem._applyResult(monitoredItemResult);
        } else if (monitoredItemResult.statusCode.isGood()) {
            terminatedMeanwhile.push(monitoredItemResult);
        }
    });
    subscription._deleteOnServer(terminatedMeanwhile);
    if (_errCount > 0) {
        warningLog("Warning: some monitored items have not been recreated properly");
    }
}

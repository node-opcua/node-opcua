/**
 * @module node-opcua-client
 */
import chalk from "chalk";

import { assert } from "node-opcua-assert";
import type { UInt32 } from "node-opcua-basic-types";
import type { TimestampsToReturn } from "node-opcua-data-value";
import { checkDebugFlag, make_debugLog } from "node-opcua-debug";
import type { ExtensionObject } from "node-opcua-extension-object";
import {
    CreateMonitoredItemsRequest,
    type CreateMonitoredItemsResponse,
    ModifyMonitoredItemsRequest,
    ModifyMonitoredItemsResponse,
    MonitoredItemModifyRequest,
    type MonitoredItemModifyResult,
    type MonitoringMode,
    type SetMonitoringModeResponse
} from "node-opcua-service-subscription";
import type { Callback, ErrorCallback, StatusCode } from "node-opcua-status-code";
import type { MonitoredItemCreateRequestOptions, MonitoringParametersOptions } from "node-opcua-types";
import type { ClientMonitoredItemBase } from "./client_monitored_item_base.js";
import type { SetMonitoringModeRequestLike } from "./client_session.js";
import type { ClientSubscription } from "./client_subscription.js";
import type { ClientMonitoredItemImpl } from "./private/client_monitored_item_impl.js";
import type { ClientSessionImpl } from "./private/client_session_impl.js";
import type { ClientSubscriptionImpl } from "./private/client_subscription_impl.js";
import { resultCountMismatch } from "./private/result_count_mismatch.js";

const debugLog = make_debugLog("client_monitored_item_toolbox");
const doDebug = checkDebugFlag("client_monitored_item_toolbox");

export interface ClientMonitoredItemBaseEx extends ClientMonitoredItemBase {
    internalSetMonitoringMode(monitoringMode: MonitoringMode): void;
}

/** true when the server answered: an error without a response means that nobody knows what the server did */
export function hasServerAnswered(err: Error): boolean {
    return !!(err as { response?: unknown }).response;
}

/**
 * @internal
 */
export namespace ClientMonitoredItemToolbox {
    export function _toolbox_monitor(
        subscription: ClientSubscription,
        timestampsToReturn: TimestampsToReturn,
        monitoredItems: ClientMonitoredItemBase[],
        done: ErrorCallback
    ): void {
        assert(typeof done === "function");

        // we expect subscription to be valid and have a valid session
        if (!subscription.hasSession) {
            const err0 = new Error("Invalid subscription");
            done(err0);
            return;
        }

        // may be the subscription has been terminated or is not fully initialize, in the meantime
        if (!subscription.isActive) {
            const err1 = new Error("Subscription has been terminated or is not fully initialized");
            done(err1);
            return;
        }

        const itemsToCreate: MonitoredItemCreateRequestOptions[] = [];
        for (const monitoredItem of monitoredItems) {
            const monitoredItemI = monitoredItem as ClientMonitoredItemImpl;
            const itemToCreate = monitoredItemI._prepare_for_monitoring();
            if (typeof itemToCreate.error === "string") {
                done(new Error(itemToCreate.error));
                return;
            }
            itemsToCreate.push(itemToCreate as MonitoredItemCreateRequestOptions);
        }

        const createMonitorItemsRequest = new CreateMonitoredItemsRequest({
            itemsToCreate,
            subscriptionId: subscription.subscriptionId,
            timestampsToReturn
        });

        for (let i = 0; i < monitoredItems.length; i++) {
            const monitoredItem = monitoredItems[i] as ClientMonitoredItemImpl;
            monitoredItem._before_create();
        }

        const session = subscription.session as ClientSessionImpl;
        assert(session, "expecting a valid session attached to the subscription ");

        const subscriptionImpl = subscription as ClientSubscriptionImpl;
        const items = monitoredItems as ClientMonitoredItemImpl[];
        const isKnown = (item: ClientMonitoredItemImpl) =>
            subscriptionImpl.monitoredItems[item.monitoringParameters.clientHandle] === item;
        const recreationCount = subscriptionImpl._recreationCount;

        const onError = (err: Error) => {
            /* c8 ignore start */
            doDebug &&
                debugLog(chalk.red("ClientMonitoredItemBase#_toolbox_monitor:  ERROR in createMonitoredItems ", err.message));
            /* c8 ignore stop */

            if (subscriptionImpl._recreation) {
                // the items may be on their way to the new subscription: the outcome is not known yet
                const retry = () => onError(err);
                subscriptionImpl._recreation.then(retry, retry);
                return;
            }
            if (subscriptionImpl._hasBeenRecreatedSince(recreationCount)) {
                // the request was for the previous subscription. The items have been created with the new one.
                for (const item of items.filter(isKnown)) {
                    item._notify_creation();
                }
                done();
                return;
            }
            for (const item of items) {
                item._terminate_and_emit(err);
            }
            if (!hasServerAnswered(err)) {
                subscriptionImpl._noteLostCreations(items);
            }
            done(err);
        };

        session.createMonitoredItems(createMonitorItemsRequest, (err?: Error | null, response?: CreateMonitoredItemsResponse) => {
            if (err) {
                onError(err);
            } else {
                /* c8 ignore start */
                if (!response) {
                    return done(new Error("Internal Error"));
                }
                /* c8 ignore stop */

                response.results = response.results || [];
                if (response.results.length !== monitoredItems.length) {
                    return onError(resultCountMismatch("CreateMonitoredItems", monitoredItems.length, response.results.length));
                }

                for (let i = 0; i < response.results.length; i++) {
                    const monitoredItemResult = response.results[i];
                    const monitoredItem = monitoredItems[i] as ClientMonitoredItemImpl;
                    monitoredItem._after_create(monitoredItemResult);
                }
                // an item that was terminated before the server answered had no identifier to delete it with
                subscriptionImpl._deleteOnServer(items.filter((item) => item.statusCode.isGood() && !isKnown(item)));
                done();
            }
        });
    }

    export function _toolbox_modify(
        subscription: ClientSubscription,
        monitoredItems: ClientMonitoredItemBase[],
        parameters: MonitoringParametersOptions,
        timestampsToReturn: TimestampsToReturn,
        callback: Callback<MonitoredItemModifyResult[]>
    ): void {
        assert(callback === undefined || typeof callback === "function");

        const itemsToModify = monitoredItems.map((monitoredItem: ClientMonitoredItemBase) => {
            const clientHandle = monitoredItem.monitoringParameters.clientHandle;
            assert(clientHandle !== 4294967295);
            return new MonitoredItemModifyRequest({
                monitoredItemId: monitoredItem.monitoredItemId,
                requestedParameters: {
                    ...parameters,
                    clientHandle
                }
            });
        });
        const modifyMonitoredItemsRequest = new ModifyMonitoredItemsRequest({
            itemsToModify,
            subscriptionId: subscription.subscriptionId,
            timestampsToReturn
        });

        const session = subscription.session as ClientSessionImpl;
        assert(session, "expecting a valid session attached to the subscription ");

        session.modifyMonitoredItems(modifyMonitoredItemsRequest, (err: Error | null, response?: ModifyMonitoredItemsResponse) => {
            /* c8 ignore start */
            if (err) {
                callback(err);
                return;
            }
            /* c8 ignore stop */
            if (!response || !(response instanceof ModifyMonitoredItemsResponse)) {
                callback(new Error("internal error"));
                return;
            }

            response.results = response.results || [];
            if (response.results.length !== monitoredItems.length) {
                callback(resultCountMismatch("ModifyMonitoredItems", monitoredItems.length, response.results.length));
                return;
            }

            const res = response.results[0];
            if (parameters.filter) {
                // also for a modification that is refused: it tells which select clauses are not valid
                for (const [i, monitoredItem] of monitoredItems.entries()) {
                    (monitoredItem as { filterResult?: ExtensionObject }).filterResult =
                        response.results[i].filterResult || undefined;
                }
            }

            /* c8 ignore start */
            if (response.results.length === 1 && res.statusCode.isNotGood()) {
                callback(new Error(`Error${res.statusCode.toString()}`));
                return;
            }
            /* c8 ignore stop */
            callback(null, response.results);
        });
    }

    export function _toolbox_setMonitoringMode(
        subscription: ClientSubscription,
        monitoredItems: ClientMonitoredItemBaseEx[],
        monitoringMode: MonitoringMode,
        callback: Callback<StatusCode[]>
    ): void {
        const monitoredItemIds = monitoredItems.map((monitoredItem) => monitoredItem.monitoredItemId as UInt32);

        const setMonitoringModeRequest: SetMonitoringModeRequestLike = {
            monitoredItemIds,
            monitoringMode,
            subscriptionId: subscription.subscriptionId
        };

        const session = subscription.session as ClientSessionImpl;
        assert(session, "expecting a valid session attached to the subscription ");

        session.setMonitoringMode(setMonitoringModeRequest, (err: Error | null, response?: SetMonitoringModeResponse) => {
            if (err) {
                callback(err);
                return;
            }
            if (!response) {
                callback(new Error("internal error"));
                return;
            }
            response.results = response.results || [];
            if (monitoredItems.length !== response.results.length) {
                callback(resultCountMismatch("SetMonitoringMode", monitoredItems.length, response.results.length));
                return;
            }
            monitoredItems.forEach((monitoredItem) => {
                monitoredItem.internalSetMonitoringMode(monitoringMode);
            });
            callback(null, response.results);
        });
    }
}

/**
 * @module node-opcua-client
 */
import { ObjectIds } from "node-opcua-constants";
import { AttributeIds } from "node-opcua-data-model";
import type { DataValue } from "node-opcua-data-value";
import { NodeId } from "node-opcua-nodeid";
import type { ReadValueIdOptions } from "node-opcua-service-read";
import { type BrowsePath, type BrowsePathResult, makeBrowsePath } from "node-opcua-service-translate-browse-path";
import { lowerFirstLetter } from "node-opcua-utils";
import type { Variant } from "node-opcua-variant";

import type { ClientSession } from "../client_session.js";

export interface HistoryServerCapabilities {
    [key: string]: Variant;
}

export function readHistoryServerCapabilities(session: ClientSession): Promise<HistoryServerCapabilities>;
export function readHistoryServerCapabilities(
    session: ClientSession,
    callback: (err: Error | null, capabilities?: HistoryServerCapabilities) => void
): void;
export function readHistoryServerCapabilities(
    session: ClientSession,
    callback?: (err: Error | null, capabilities?: HistoryServerCapabilities) => void
): unknown {
    if (!callback) {
        return new Promise<HistoryServerCapabilities>((resolve, reject) => {
            readHistoryServerCapabilities(session, (err, capabilities) => {
                if (err) {
                    return reject(err);
                }
                if (!capabilities) {
                    return reject(new Error("readHistoryServerCapabilities: internal error - no capabilities"));
                }
                resolve(capabilities);
            });
        });
    }
    // display HistoryCapabilities of server
    const browsePath: BrowsePath = makeBrowsePath(ObjectIds.ObjectsFolder, "/Server/ServerCapabilities.HistoryServerCapabilities");

    return session.translateBrowsePath(browsePath, (err: Error | null, result?: BrowsePathResult) => {
        if (err) {
            return callback(err);
        }
        /* c8 ignore start */
        if (!result) {
            return callback(new Error("Internal Error"));
        }
        /* c8 ignore stop */
        if (result.statusCode.isNotGood()) {
            return callback(new Error(`StatusCode = ${result.statusCode.toString()}`));
        }

        const historyServerCapabilitiesNodeId = result.targets?.[0]?.targetId;
        // (should be ns=0;i=11192)
        if (historyServerCapabilitiesNodeId?.toString() !== "ns=0;i=11192") {
            return callback(new Error("readHistoryServerCapabilities: the server did not give the HistoryServerCapabilities node"));
        }

        // -------------------------
        const properties = [
            "AccessHistoryDataCapability",
            "AccessHistoryEventsCapability",

            "DeleteAtTimeCapability",
            "DeleteRawCapability",
            "DeleteEventCapability",

            "InsertAnnotationCapability",
            "InsertDataCapability",
            "InsertEventCapability",

            "ReplaceDataCapability",
            "ReplaceEventCapability",

            "UpdateDataCapability",
            "UpdateEventCapability",

            "MaxReturnDataValues",
            "MaxReturnEventValues",

            "AggregateFunctions/AnnotationCount",
            "AggregateFunctions/Average",
            "AggregateFunctions/Count",
            "AggregateFunctions/Delta",
            "AggregateFunctions/DeltaBounds",
            "AggregateFunctions/DurationBad",
            "AggregateFunctions/DurationGood",
            "AggregateFunctions/DurationStateNonZero"
            // etc....
        ];
        const browsePaths = properties.map((prop: string) => makeBrowsePath(historyServerCapabilitiesNodeId, `.${prop}`));

        session.translateBrowsePath(browsePaths, (innerErr: Error | null, results?: BrowsePathResult[]) => {
            if (innerErr) {
                return callback(innerErr);
            }
            /* c8 ignore start */
            if (!results) {
                return callback(new Error("Internal Error"));
            }
            /* c8 ignore stop */

            const nodeIds = results.map((innerResult: BrowsePathResult) =>
                innerResult.statusCode.isGood() && innerResult.targets ? innerResult.targets[0].targetId : new NodeId()
            );

            const nodesToRead: ReadValueIdOptions[] = nodeIds.map((nodeId: NodeId) => ({
                attributeId: AttributeIds.Value,
                nodeId /*: coerceNodeId(nodeId)*/
            }));

            const data: HistoryServerCapabilities = {};

            session.read(nodesToRead, (err2: Error | null, dataValues?: DataValue[]) => {
                if (err2) {
                    return callback(err2);
                }
                /* c8 ignore start */
                if (!dataValues) {
                    return callback(new Error("Internal Error"));
                }
                /* c8 ignore stop */

                for (let i = 0; i < dataValues.length; i++) {
                    const propName = lowerFirstLetter(properties[i]);
                    data[propName] = dataValues[i].value as Variant;
                }
                callback(null, data);
            });
        });
    });
}

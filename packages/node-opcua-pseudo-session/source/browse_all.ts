/**
 * @module node-opcua-pseudo-session
 */
import { assert } from "node-opcua-assert";
import { AttributeIds } from "node-opcua-basic-types";
import { VariableIds } from "node-opcua-constants";
import { checkDebugFlag, make_debugLog } from "node-opcua-debug";
import { resolveNodeId } from "node-opcua-nodeid";
import type { BrowseDescriptionOptions, BrowseResult } from "node-opcua-service-browse";
import { type StatusCode, StatusCodes } from "node-opcua-status-code";
import type {
    BrowseDescriptionLike,
    IBasicSessionBrowseAsyncMultiple,
    IBasicSessionBrowseNextAsyncMultiple,
    IBasicSessionReadAsyncMultiple
} from "./basic_session_interface.js";

const debugLog = make_debugLog("browse_all");
const doDebug = checkDebugFlag("browse_all");

async function readLimits(session: IBasicSessionReadAsyncMultiple) {
    const dataValues = await session.read([
        { nodeId: VariableIds.Server_ServerCapabilities_MaxBrowseContinuationPoints, attributeId: AttributeIds.Value },
        { nodeId: VariableIds.Server_ServerCapabilities_OperationLimits_MaxNodesPerBrowse, attributeId: AttributeIds.Value }
    ]);
    const maxBrowseContinuationPoints = (dataValues[0].value.value as number) || 10;
    const maxNodesPerBrowse = (dataValues[1].value.value as number) || 10;
    return { maxBrowseContinuationPoints, maxNodesPerBrowse };
}

function coerceToBrowseDescription(nodeToBrowse: BrowseDescriptionLike): BrowseDescriptionOptions {
    if (typeof nodeToBrowse === "string") {
        return <BrowseDescriptionOptions>{
            nodeId: resolveNodeId(nodeToBrowse)
        };
    } else {
        return nodeToBrowse as BrowseDescriptionOptions;
    }
}
export type ISessionForBrowseAll = IBasicSessionBrowseAsyncMultiple &
    IBasicSessionBrowseNextAsyncMultiple &
    IBasicSessionReadAsyncMultiple;

/** 0: Good, 1: Uncertain, 2: Bad (the two severity bits of the status code) */
const severity = (statusCode: StatusCode) => statusCode.value >>> 30;

/**
 * Browses one or several nodes and follows the continuation points until every reference is received.
 *
 * The nodes are sent in batches that respect the limits of the server (`MaxNodesPerBrowse` and
 * `MaxBrowseContinuationPoints`).
 *
 * There is one result per node, in the order of the nodes:
 *
 * - `statusCode` is the first Bad status that the server gave on any page of this node. If no page is Bad, it is
 *   the first Uncertain one, for instance `UncertainNotAllNodesAvailable`. If not, it is the status of the first page.
 * - `references` holds all the references received. **The list is complete only when `statusCode` is Good**: with a
 *   Bad status, it can hold the references of the pages received before the failure.
 * - `continuationPoint` is always empty.
 *
 * A node that the server refuses does not change the results of the other nodes. An error of the request itself,
 * for instance a lost connection, is thrown.
 */
export async function browseAll(session: ISessionForBrowseAll, nodeToBrowse: BrowseDescriptionLike): Promise<BrowseResult>;
/** Same contract, with one result per node in the order of the nodes. */
export async function browseAll(session: ISessionForBrowseAll, nodesToBrowse: BrowseDescriptionLike[]): Promise<BrowseResult[]>;
export async function browseAll(
    session: ISessionForBrowseAll,
    nodesToBrowse: BrowseDescriptionLike[] | BrowseDescriptionLike
): Promise<BrowseResult | BrowseResult[]> {
    if (!Array.isArray(nodesToBrowse)) {
        return (await browseAll(session, [nodesToBrowse]))[0];
    }
    const { maxBrowseContinuationPoints, maxNodesPerBrowse } = await readLimits(session);
    const maxNodesToBrowse = Math.min(maxNodesPerBrowse, maxBrowseContinuationPoints);
    const tmp = nodesToBrowse.map(coerceToBrowseDescription);
    let nodesToBrowse1 = tmp.splice(0, maxNodesToBrowse);
    let browseResults: BrowseResult[] = [];
    while (nodesToBrowse1.length) {
        const partialBrowseResult = await browseAll2(session, nodesToBrowse1);
        browseResults = [...browseResults, ...partialBrowseResult];
        nodesToBrowse1 = tmp.splice(0, maxNodesToBrowse);
    }
    assert(browseResults.length === nodesToBrowse.length, "browseResults must have same length as nodesToBrowse");
    return browseResults;
}

/**
 * Same as {@link browseAll}, with the same contract for the results, but in one batch: it does not read the limits of
 * the server.
 *
 * When the server has no continuation point left for some nodes of the batch, these nodes are browsed again after the
 * others. When this occurs for all the nodes of the batch, they keep their Bad status.
 */
export async function browseAll2(
    session: IBasicSessionBrowseAsyncMultiple & IBasicSessionBrowseNextAsyncMultiple,
    nodesToBrowse: BrowseDescriptionOptions[]
): Promise<BrowseResult[]> {
    if (nodesToBrowse.length === 0) {
        return [];
    }
    const browseResults = await session.browse(nodesToBrowse);

    const browseToRedo = [];
    const browseToContinue: { result: BrowseResult; continuationPoint: Buffer }[] = [];
    for (let i = 0; i < browseResults.length; i++) {
        const result = browseResults[i];
        if (
            result.statusCode.equals(StatusCodes.BadNoContinuationPoints) ||
            result.statusCode.equals(StatusCodes.BadContinuationPointInvalid)
        ) {
            // there was not enough continuation points
            /* c8 ignore next */
            doDebug && debugLog("There is not enough browse continuation points");
            // we will have to re-inject this browse to a new browse command
            browseToRedo.push({ index: i, nodeToBrowse: nodesToBrowse[i] });
            continue;
        }
        const continuationPoint = result.continuationPoint;
        result.continuationPoint = Buffer.alloc(0);
        if (continuationPoint && continuationPoint.length > 0) {
            browseToContinue.push({ result, continuationPoint });
        }
    }
    // resolve continuationPoints
    while (browseToContinue.length) {
        const tmp = [...browseToContinue];
        const continuationPoints = tmp.map((e) => e.continuationPoint);
        browseToContinue.splice(0);
        const browseNextResults = await session.browseNext(continuationPoints, false);
        assert(
            continuationPoints.length === browseNextResults.length,
            "browseNextResults length should eql continuationPoints.length"
        );
        for (let i = 0; i < browseNextResults.length; i++) {
            const browseResult = browseNextResults[i];
            const result = tmp[i].result;
            if (browseResult.references?.length) {
                result.references = result.references || [];
                result.references.push(...browseResult.references);
            }
            // the first status of the worst severity wins, so that a cut list does not look complete
            if (severity(browseResult.statusCode) > severity(result.statusCode)) {
                result.statusCode = browseResult.statusCode;
            }
            const continuationPoint = browseResult.continuationPoint;
            // a Bad page ends the list, and a null or empty continuation point means that there is no more data
            if (!browseResult.statusCode.isBad() && continuationPoint && continuationPoint.length > 0) {
                browseToContinue.push({ result, continuationPoint });
            }
        }
    }

    // resolve to redo
    if (browseToRedo.length && nodesToBrowse.length !== browseToRedo.length) {
        const nodesToBrowse2 = browseToRedo.map((e) => e.nodeToBrowse);
        const results2 = await browseAll2(session, nodesToBrowse2);
        for (let i = 0; i < browseToRedo.length; i++) {
            browseResults[browseToRedo[i].index] = results2[i];
        }
        browseToRedo.splice(0);
    }
    browseResults.forEach((b) => {
        b.continuationPoint = Buffer.alloc(0);
    });
    return browseResults;
}

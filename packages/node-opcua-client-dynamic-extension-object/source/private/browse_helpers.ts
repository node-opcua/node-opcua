/**
 * @module node-opcua-client-dynamic-extension-object
 */
import {
    type BrowseDescriptionLike,
    browseAll,
    type IBasicSessionAsync2,
    type IBasicSessionBrowseAsync,
    type IBasicSessionBrowseNextAsync,
    type ISessionForBrowseAll
} from "node-opcua-pseudo-session";
import { type BrowseDescriptionOptions, BrowseResult } from "node-opcua-service-browse";
import { hasBoostedSession } from "../get_extra_data_type_manager.js";

export type SessionForBrowseOne = IBasicSessionBrowseAsync & IBasicSessionBrowseNextAsync;

/**
 * Browses one node and follows the continuation points until every reference is returned.
 *
 * Unlike browseAll, it does not read the server limits first: one Browse is one call,
 * and a BrowseNext is sent only when the server asks for it. When a BrowseNext fails, the
 * references gathered so far are returned with the status code of that failure.
 */
export async function browseOne(session: SessionForBrowseOne, nodeToBrowse: BrowseDescriptionOptions): Promise<BrowseResult> {
    const first = await session.browse(nodeToBrowse);
    let continuationPoint = first.continuationPoint;
    if (!continuationPoint || continuationPoint.length === 0) {
        return first;
    }
    const references = [...(first.references || [])];
    let statusCode = first.statusCode;
    while (continuationPoint && continuationPoint.length > 0) {
        const next: BrowseResult = await session.browseNext(continuationPoint, false);
        if (!next.statusCode.isGood()) {
            // the references gathered so far are kept, with the status that stopped the paging
            statusCode = next.statusCode;
            break;
        }
        references.push(...(next.references || []));
        continuationPoint = next.continuationPoint;
    }
    return new BrowseResult({ statusCode, references });
}

/**
 * Browses several nodes.
 *
 * A boosted session receives one independent call per node, that it groups itself.
 * Any other session goes through browseAll, which slices the list by the server limits.
 */
export async function browseMany(
    session: SessionForBrowseOne & ISessionForBrowseAll,
    nodesToBrowse: BrowseDescriptionLike[]
): Promise<BrowseResult[]> {
    if (nodesToBrowse.length === 0) {
        return [];
    }
    if (hasBoostedSession(session as unknown as IBasicSessionAsync2)) {
        return await Promise.all(nodesToBrowse.map((n) => browseOne(session, n as BrowseDescriptionOptions)));
    }
    return await browseAll(session, nodesToBrowse);
}

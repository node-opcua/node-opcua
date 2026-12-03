/**
 * @module node-opcua-address-space
 */
import type { BrowseDirection } from "node-opcua-data-model";

export function adjustBrowseDirection(
    browseDirection: BrowseDirection | null | undefined,
    defaultValue: BrowseDirection
): BrowseDirection {
    /* c8 ignore start */
    if (browseDirection === null || browseDirection === undefined) {
        return defaultValue;
    }
    /* c8 ignore stop */
    return browseDirection;
}

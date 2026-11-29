/**
 * @module node-opcua-address-space
 */
import path from "node:path";

const here = import.meta.dirname;

/** the folder of the small nodesets that this package ships, found when a function is called */
function sampleNodesetsFolder(): string {
    return path.join(here, "..", "nodesets");
}

/** an incomplete but sufficient nodeset file, for a small server or a test */
export function get_mini_nodeset_filename(): string {
    return path.join(sampleNodesetsFolder(), "mini.Nodeset2.xml");
}

/** a nodeset file with no node */
export function get_empty_nodeset_filename(): string {
    return path.join(sampleNodesetsFolder(), "fixture_empty_nodeset2.xml");
}

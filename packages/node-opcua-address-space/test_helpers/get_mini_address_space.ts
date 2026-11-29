/**
 * @module node-opcua-address-space
 */
import { assert } from "node-opcua-assert";

import { AddressSpace } from "../dist/api/index.js";
import { generateAddressSpace, get_mini_nodeset_filename } from "../nodeJS.js";

export const mini_nodeset = "mini.Nodeset2.xml";
export const empty_nodeset = "fixture_empty_nodeset2.xml";

// production code uses these two, so they live in the nodeJS entry point
export { get_empty_nodeset_filename, get_mini_nodeset_filename } from "../nodeJS.js";

export async function getMiniAddressSpace(): Promise<AddressSpace> {
    const addressSpace = AddressSpace.create();

    // register namespace 1 (our namespace);
    const serverNamespace = addressSpace.registerNamespace("http://MYNAMESPACE");
    assert(serverNamespace.index === 1);

    await generateAddressSpace(addressSpace, get_mini_nodeset_filename(), {});
    return addressSpace;
}

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AddressSpace, type UAVariable } from "node-opcua-address-space";
import { generateAddressSpace } from "node-opcua-address-space/nodeJS.js";
import { nodesets } from "node-opcua-nodesets";
import should from "should";

import { build_address_space_for_conformance_testing, setConformanceTestingDataFolder } from "../dist/index.js";

describe("the data folder of the conformance-testing address space can be given by the application", function () {
    this.timeout(60_000);

    const image = Buffer.from("an image that the application gives");
    let folder: string;
    let addressSpace: AddressSpace;

    before(async () => {
        // a folder elsewhere, as an application bundled into one file has
        folder = fs.mkdtempSync(path.join(os.tmpdir(), "ctt-data-"));
        for (const name of ["tux.png", "image.bmp", "gif-anime.gif", "tiger.jpg"]) {
            fs.writeFileSync(path.join(folder, name), image);
        }
        setConformanceTestingDataFolder(folder);

        addressSpace = AddressSpace.create();
        await generateAddressSpace(addressSpace, [nodesets.standard]);
        addressSpace.registerNamespace("urn:test");
        await build_address_space_for_conformance_testing(addressSpace, {});
    });
    after(async () => {
        setConformanceTestingDataFolder(undefined);
        await addressSpace.shutdown();
        addressSpace.dispose();
        fs.rmSync(folder, { recursive: true, force: true });
    });

    function imageOf(nodeId: string): Buffer {
        const ns = addressSpace.getNamespaceIndex("urn://node-opcua-simulator");
        const node = addressSpace.findNode(`ns=${ns};${nodeId}`) as UAVariable | null;
        should.exist(node, `expected a node ${nodeId}`);
        return (node as UAVariable).readValue().value.value as Buffer;
    }

    it("the images are read from the given folder", () => {
        should(imageOf("s=Static_Scalar_ImagePNG").toString()).eql(image.toString());
        should(imageOf("s=CTT/Static/All Profiles/Scalar/Image").toString()).eql(image.toString());
    });
});

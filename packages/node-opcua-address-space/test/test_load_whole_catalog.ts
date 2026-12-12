import { constructNodesetFilename, nodesetCatalog } from "node-opcua-nodesets";
import should from "should";
import { AddressSpace } from "../dist/api/index.js";
import { generateAddressSpace } from "../distNodeJS/index.js";

// Every catalog nodeset in one address space, as the nodeset-to-typescript converter loads them:
// the data type extraction then runs over a long chain of namespaces. Each catalog test loads one
// entry with its dependencies only, which never builds such a chain.
describe("the whole nodeset catalog in one address space", function (this: Mocha.Suite) {
    // a few seconds; a lookup that is exponential in the number of namespaces never ends
    this.timeout(60_000);

    it("loads, and its structures have constructors", async () => {
        const addressSpace = AddressSpace.create();
        try {
            await generateAddressSpace(
                addressSpace,
                nodesetCatalog.map((meta) => constructNodesetFilename(meta.xmlFile))
            );
            should(addressSpace.getNamespaceArray().length).be.greaterThan(30);
            const di = addressSpace.getNamespaceIndex("http://opcfoundation.org/UA/DI/");
            const dataType = addressSpace.findDataType("TransferResultDataDataType", di);
            if (!dataType) {
                throw new Error("TransferResultDataDataType is missing from the DI namespace");
            }
            const extensionObject = addressSpace.constructExtensionObject(dataType, {});
            should(extensionObject.constructor.name).eql("TransferResultDataDataType");
        } finally {
            addressSpace.dispose();
        }
    });
});

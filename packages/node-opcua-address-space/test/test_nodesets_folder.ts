import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { constructNodesetFilename, getNodesetsFolder, nodesetImages, nodesets, setNodesetsFolder } from "node-opcua-nodesets";
import { setEnv } from "node-opcua-test-helpers";
import should from "should";

describe("the folder of the nodesets can be given by the application", () => {
    const standardFile = "Opc.Ua.NodeSet2.xml";
    let packageFile: string;
    let folder: string;
    let otherFolder: string;
    let restoreEnv: () => void;

    before(() => {
        restoreEnv = setEnv("NODE_OPCUA_NODESETS_DIR", undefined);
        setNodesetsFolder(undefined);
        packageFile = nodesets.standard;
        // two folders that hold a file with the name of the standard nodeset, and nothing else
        folder = fs.mkdtempSync(path.join(os.tmpdir(), "nodesets-a-"));
        otherFolder = fs.mkdtempSync(path.join(os.tmpdir(), "nodesets-b-"));
        fs.writeFileSync(path.join(folder, standardFile), "<UANodeSet/>");
        fs.writeFileSync(path.join(otherFolder, standardFile), "<UANodeSet/>");
    });
    afterEach(() => {
        setNodesetsFolder(undefined);
        setEnv("NODE_OPCUA_NODESETS_DIR", undefined);
    });
    after(() => {
        restoreEnv();
        fs.rmSync(folder, { recursive: true, force: true });
        fs.rmSync(otherFolder, { recursive: true, force: true });
    });

    it("with no setting, a nodeset is found in the package", () => {
        should(getNodesetsFolder()).eql(undefined);
        should(fs.existsSync(packageFile)).eql(true);
        should(path.dirname(packageFile)).not.eql(folder);
    });

    it("a folder set with setNodesetsFolder wins, also when it is set after the import", () => {
        setNodesetsFolder(folder);
        should(constructNodesetFilename(standardFile)).eql(path.join(folder, standardFile));
        should(nodesets.standard).eql(path.join(folder, standardFile));
        should(nodesetImages.standard).eql(path.join(folder, "Opc.Ua.NodeSet2.ndjson.gz"));
    });

    it("the environment variable NODE_OPCUA_NODESETS_DIR wins over the package folder", () => {
        setEnv("NODE_OPCUA_NODESETS_DIR", folder);
        should(nodesets.standard).eql(path.join(folder, standardFile));
    });

    it("setNodesetsFolder wins over the environment variable", () => {
        setEnv("NODE_OPCUA_NODESETS_DIR", folder);
        setNodesetsFolder(otherFolder);
        should(nodesets.standard).eql(path.join(otherFolder, standardFile));
    });

    it("a nodeset that the given folder does not hold still comes from the package", () => {
        setNodesetsFolder(folder);
        should(fs.existsSync(nodesets.di)).eql(true);
        should(path.dirname(nodesets.di)).eql(path.dirname(packageFile));
    });

    it("removing the setting restores the package folder", () => {
        setNodesetsFolder(folder);
        setNodesetsFolder(undefined);
        should(nodesets.standard).eql(packageFile);
    });

    it("the map keeps the shape of a plain record", () => {
        should(Object.keys(nodesets)).containEql("standard");
        should({ ...nodesets }.standard).eql(packageFile);
        should(JSON.parse(JSON.stringify(nodesets)).standard).eql(packageFile);
        // a value that the caller assigns replaces the computed one
        const copy = Object.create(null, Object.getOwnPropertyDescriptors(nodesets)) as typeof nodesets;
        copy.standard = "elsewhere.xml";
        should(copy.standard).eql("elsewhere.xml");
    });
});

import fs from "node:fs";
import path from "node:path";
import { fileAccessAtLoad } from "node-opcua-test-helpers";
import should from "should";

import { packageVersion } from "../source/package_version.js";

const packageRoot = path.join(import.meta.dirname, "..");

describe("the version that the server advertises", function () {
    this.timeout(60_000);

    it("is the version of package.json", () => {
        const manifest = JSON.parse(fs.readFileSync(path.join(packageRoot, "package.json"), "utf8")) as { version: string };
        should(packageVersion).eql(manifest.version);
    });

    it("needs no file beside the code: loading the package reads nothing", () => {
        // an application bundled into one file has no package.json and no nodesets folder beside it
        const accesses = fileAccessAtLoad(path.join(packageRoot, "dist", "index.js"));
        should(accesses).eql([]);
    });
});

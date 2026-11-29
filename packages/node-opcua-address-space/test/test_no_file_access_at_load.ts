import fs from "node:fs";
import path from "node:path";
import { fileAccessAtLoad } from "node-opcua-test-helpers";
import should from "should";

import { addressSpacePackageVersion, get_empty_nodeset_filename, get_mini_nodeset_filename } from "../nodeJS.js";
import { getAddressSpaceFixture } from "../testHelpers.js";

const packageRoot = path.join(import.meta.dirname, "..");
const packagesFolder = path.join(packageRoot, "..");

function readManifest(folder: string): { version: string; files?: string[]; private?: boolean } {
    return JSON.parse(fs.readFileSync(path.join(folder, "package.json"), "utf8"));
}

describe("node-opcua-address-space needs no file beside its code when it loads", function () {
    this.timeout(60_000);

    for (const entryPoint of ["dist/api/index.js", "nodeJS.js", "testHelpers.js"]) {
        it(`loading ${entryPoint} reads nothing`, () => {
            should(fileAccessAtLoad(path.join(packageRoot, entryPoint))).eql([]);
        });
    }

    it("the fixture helper finds its folders when it is called", () => {
        should(fs.existsSync(getAddressSpaceFixture("mini.Nodeset2.xml"))).eql(true);
        should(() => getAddressSpaceFixture("no_such_fixture.xml")).throw(/cannot find fixture/);
    });

    it("the sample nodesets are files that the package ships", () => {
        const shipped = readManifest(packageRoot).files ?? [];
        for (const file of [get_mini_nodeset_filename(), get_empty_nodeset_filename()]) {
            should(fs.existsSync(file)).eql(true, file);
            should(shipped).containEql(path.relative(packageRoot, file).split(path.sep)[0]);
        }
    });

    it("the version in an image header is the version of package.json", () => {
        should(addressSpacePackageVersion()).eql(readManifest(packageRoot).version);
    });
});

describe("production source does not import test helpers", () => {
    // the folders that hold the source of what a package publishes; examples and tests are not production code
    const sourceFolders = ["source", "source_nodejs", "src", "api", "impl", "lib"];
    const helperNames = ["testHelpers", "test_helpers", "distHelpers", "testFixtures"];

    /** the module names that a line imports or re-exports */
    function importedModules(line: string): string[] {
        const modules: string[] = [];
        for (const match of line.matchAll(/(?:from|import)[ (]*"([^"]+)"/g)) {
            modules.push(match[1]);
        }
        return modules;
    }

    function sourceFiles(folder: string): string[] {
        const files: string[] = [];
        for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
            if (entry.name === "node_modules" || entry.name.startsWith("dist")) continue;
            const full = path.join(folder, entry.name);
            if (entry.isDirectory()) files.push(...sourceFiles(full));
            else if (/[.](ts|mts|js|mjs)$/.test(entry.name) && !entry.name.endsWith(".d.ts")) files.push(full);
        }
        return files;
    }

    it("recognizes an import of a helper entry point", () => {
        should(importedModules('import { a } from "node-opcua-address-space/testHelpers.js";')).eql([
            "node-opcua-address-space/testHelpers.js"
        ]);
        should(importedModules('export { b } from "../test_helpers/b.js";')).eql(["../test_helpers/b.js"]);
        should(importedModules('const c = await import("x/distHelpers/c.js");')).eql(["x/distHelpers/c.js"]);
        should(importedModules("// read the testHelpers documentation")).eql([]);
    });

    it("no source file of a published package imports a test helper entry point", () => {
        const offenders: string[] = [];
        let scanned = 0;
        for (const name of fs.readdirSync(packagesFolder)) {
            const packageFolder = path.join(packagesFolder, name);
            if (!fs.existsSync(path.join(packageFolder, "package.json"))) continue;
            // a private package is a tool or a test suite of the monorepo: an application does not import it
            if (readManifest(packageFolder).private) continue;
            for (const sourceFolder of sourceFolders) {
                const folder = path.join(packageFolder, sourceFolder);
                if (!fs.existsSync(folder)) continue;
                for (const file of sourceFiles(folder)) {
                    scanned++;
                    fs.readFileSync(file, "utf8")
                        .split("\n")
                        .forEach((line, index) => {
                            if (importedModules(line).some((module) => helperNames.some((helper) => module.includes(helper)))) {
                                offenders.push(`${path.relative(packagesFolder, file)}:${index + 1}: ${line.trim()}`);
                            }
                        });
                }
            }
        }
        should(scanned).be.greaterThan(500);
        should(offenders).eql([]);
    });
});

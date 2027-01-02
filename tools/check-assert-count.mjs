// Count of assert( calls in the packages that read the messages of a peer.
//
// In these packages an assert is not the correct tool: a value of a peer is refused with a status code, and an
// error must reach a handler. The existing calls are in the baseline below. This check fails when a package
// GROWS its count, so new code does not add one.
//
// When you remove an assert, lower the baseline: run with --update (never commit an --update that raises a
// number).
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const baselineFile = path.join(repoRoot, "tools", "assert-count-baseline.json");
const packages = ["node-opcua-transport", "node-opcua-secure-channel", "node-opcua-client", "node-opcua-server"];

/** the assert( calls of a source text; a call in a line comment does not count */
export function countAsserts(text) {
    let count = 0;
    for (const line of text.split("\n")) {
        const code = line.replace(/^\s*(\/\/|\*|\/\*).*$/, "");
        count += (code.match(/(?<![.\w])assert\(/g) ?? []).length;
    }
    return count;
}

function countInDir(dir) {
    let count = 0;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const entryPath = path.join(dir, entry.name);
        if (entry.isDirectory()) {
            count += countInDir(entryPath);
        } else if (entry.name.endsWith(".ts")) {
            count += countAsserts(fs.readFileSync(entryPath, "utf8"));
        }
    }
    return count;
}

function main() {
    const counts = {};
    for (const pkg of packages) {
        counts[pkg] = countInDir(path.join(repoRoot, "packages", pkg, "source"));
    }
    if (process.argv.includes("--update")) {
        fs.writeFileSync(baselineFile, `${JSON.stringify(counts, null, 4)}\n`);
        console.log("assert count baseline updated:", counts);
        return 0;
    }
    const baseline = JSON.parse(fs.readFileSync(baselineFile, "utf8"));
    let failed = false;
    for (const [pkg, count] of Object.entries(counts)) {
        const allowed = baseline[pkg] ?? 0;
        if (count > allowed) {
            failed = true;
            console.error(
                `ERROR: ${pkg} has ${count} assert( calls in source/ (baseline: ${allowed}).\n` +
                    "  Do not add an assert here. Refuse a value of a peer with a status code, and throw an Error with a\n" +
                    "  message for a wrong use of the API."
            );
        } else if (count < allowed) {
            console.log(`note: ${pkg} is below the baseline (${count} < ${allowed}): lower it with: node tools/check-assert-count.mjs --update`);
        }
    }
    if (failed) {
        return 1;
    }
    console.log("assert count: OK");
    return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    process.exit(main());
}

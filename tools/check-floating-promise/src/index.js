#!/usr/bin/env node
/**
 * check-floating-promise - command line around src/rule.js.
 *
 * Usage:
 *     node tools/check-floating-promise.mjs
 *     node tools/check-floating-promise.mjs --package node-opcua-client
 */

import process from "node:process";
import { analyze, exitCode, formatReport } from "./rule.js";

function valueOf(argv, flag) {
    const i = argv.indexOf(flag);
    return i === -1 ? undefined : argv[i + 1];
}

function main() {
    const argv = process.argv.slice(2);
    const result = analyze({
        repoRoot: valueOf(argv, "--root") ?? ".",
        packageFilter: valueOf(argv, "--package")
    });
    console.log(formatReport(result));
    return exitCode(result);
}

process.exit(main());

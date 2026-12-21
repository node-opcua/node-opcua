#!/usr/bin/env node
/**
 * check-release-checkout - command line around src/rule.js.
 *
 * Usage:
 *     node tools/check-release-checkout.mjs      # exit 0 fit, 1 not fit, 2 the remote did not answer
 *
 * `pnpm run version:lerna` runs it first. It reads the checkout and fetches the release branch; it
 * changes no file, no branch and no tag.
 */

import { execFileSync } from "node:child_process";
import process from "node:process";
import { analyze, exitCode, formatReport, RELEASE_BRANCH, REMOTE } from "./rule.js";

function git(...args) {
    return execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trimEnd();
}

function readState() {
    const branch = git("branch", "--show-current");
    // a line is "XY path", and X can be a space: the two letters and the space are cut, not trimmed
    const modified = git("status", "--porcelain", "--untracked-files=no")
        .split("\n")
        .filter((line) => line.length > 0)
        .map((line) => line.slice(3));
    let behind = null;
    let ahead = null;
    if (branch === RELEASE_BRANCH) {
        try {
            // the answer of the remote now, not the last one this checkout saw
            git("fetch", "--quiet", REMOTE, RELEASE_BRANCH);
            const [left, right] = git("rev-list", "--left-right", "--count", "FETCH_HEAD...HEAD").split(/\s+/);
            behind = Number(left);
            ahead = Number(right);
        } catch {
            // behind and ahead stay null: the rule reports that the remote did not answer
        }
    }
    return { branch, modified, behind, ahead };
}

const problems = analyze(readState());
const report = formatReport(problems);
if (problems.length === 0) {
    console.log(report);
} else {
    console.error(report);
}
process.exit(exitCode(problems));

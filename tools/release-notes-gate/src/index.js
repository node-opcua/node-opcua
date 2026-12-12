#!/usr/bin/env node
/**
 * release-notes-gate - command line around src/rule.js and src/fragments.js.
 *
 * A pull request writes its note in its own file under changes/. The release assembles those files.
 *
 * Wired into the ROOT package's npm lifecycle scripts, which lerna runs:
 *
 *   preversion -> `check`     refuse the release while there is no fragment and no `Unreleased`
 *                             bullet, before lerna writes anything
 *   version    -> `promote`   write the `Release X.Y.Z` section after lerna has written lerna.json,
 *                             delete the fragments, and stage both so they land in lerna's own
 *                             release commit; a prerelease (X.Y.Z-rc.N) changes nothing
 *
 * And into CI:
 *
 *   check --format            (lint:ci) the file and the fragments are well formed. It never asks
 *                             for content.
 *   check --base <ref>        (pull requests) a change to the sources of a package adds a fragment,
 *                             or the description says `Release note: none (<reason>)`.
 *
 * The version comes from lerna.json, because lerna writes it there and does not bump the root
 * package.json.
 *
 * Usage:
 *     node tools/release-notes-gate.mjs check [--format | --base origin/master]
 *     node tools/release-notes-gate.mjs preview
 *     node tools/release-notes-gate.mjs promote [--no-stage]
 *     node tools/release-notes-gate.mjs --root ../other-workspace check
 */

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import {
    assemble,
    checkFragments,
    checkReleasableWithFragments,
    exemptionReason,
    FRAGMENT_DIR,
    noteRequirement,
    promoteWithFragments
} from "./fragments.js";
import { checkFormat, formatProblems, parseSections, promote, UNRELEASED, versionFromLerna } from "./rule.js";

const FILE = "RELEASE_NOTES.md";

function valueOf(argv, flag) {
    const i = argv.indexOf(flag);
    return i === -1 ? undefined : argv[i + 1];
}

function read(file) {
    if (!fs.existsSync(file)) {
        console.error(`release refused: ${FILE} does not exist`);
        process.exit(1);
    }
    return fs.readFileSync(file, "utf8");
}

/** Every file of changes/ but its README: a misnamed one must be reported, not lost. */
function readFragments(root) {
    const dir = path.join(root, FRAGMENT_DIR);
    if (!fs.existsSync(dir)) {
        return [];
    }
    return fs
        .readdirSync(dir, { withFileTypes: true })
        .filter((e) => e.name !== "README.md")
        .map((e) => ({
            name: e.name,
            text: e.isFile() ? fs.readFileSync(path.join(dir, e.name), "utf8") : ""
        }));
}

function git(root, ...args) {
    return execFileSync("git", args, { cwd: root, encoding: "utf8" });
}

/** What the branch and the working tree change, since the branch left `base`. */
function changesSince(root, base) {
    const from = git(root, "merge-base", base, "HEAD").trim();
    const diff = git(root, "diff", "--name-status", "--no-renames", "-z", from).split("\0");
    const changes = [];
    for (let i = 0; i + 1 < diff.length; i += 2) {
        changes.push({ status: diff[i], file: diff[i + 1] });
    }
    for (const file of git(root, "ls-files", "--others", "--exclude-standard", "-z").split("\0")) {
        if (file) {
            changes.push({ status: "A", file });
        }
    }
    return changes;
}

/** The description of the pull request, as GitHub Actions saw it when the run started. */
function pullRequestDescription() {
    const eventPath = process.env.GITHUB_EVENT_PATH;
    if (!eventPath || !fs.existsSync(eventPath)) {
        return undefined;
    }
    return JSON.parse(fs.readFileSync(eventPath, "utf8")).pull_request?.body ?? undefined;
}

function checkPullRequest(root, base) {
    const { required, added } = noteRequirement(changesSince(root, base));
    if (required.length === 0 || added) {
        console.log(added ? "the change has its release-note fragment" : "no package source changed: no note needed");
        return 0;
    }
    const reason = exemptionReason(pullRequestDescription());
    if (reason) {
        console.log(`no release note: ${reason}`);
        return 0;
    }
    const some = required.slice(0, 5).join("\n  ");
    console.log(
        `ERROR: ${required.length} package source file(s) changed and no release note was added:\n  ${some}\n\n` +
            `Add ${FRAGMENT_DIR}/<branch-or-topic>.md (see ${FRAGMENT_DIR}/README.md), or write\n` +
            `"Release note: none (<reason>)" in the description of the pull request.\n` +
            "After you edit the description, push a commit: a re-run keeps the old description."
    );
    return 1;
}

function check(root, argv) {
    const text = read(path.join(root, FILE));
    const fragments = readFragments(root);
    const format = argv.includes("--format");
    const base = valueOf(argv, "--base");
    const problems = format || base ? [...checkFormat(text), ...checkFragments(fragments)] : checkReleasableWithFragments(text, fragments);
    console.log(formatProblems(problems, `${FILE} and ${FRAGMENT_DIR}/`));
    if (problems.length > 0) {
        if (!format && !base) {
            console.log(`\nAdd a fragment under ${FRAGMENT_DIR}/, then release again.`);
        }
        return 1;
    }
    return base ? checkPullRequest(root, base) : 0;
}

function preview(root) {
    const fragments = readFragments(root);
    const problems = checkFragments(fragments);
    if (problems.length > 0) {
        console.log(formatProblems(problems, FRAGMENT_DIR));
        return 1;
    }
    const text = read(path.join(root, FILE));
    const pending = parseSections(text)[0]?.title === UNRELEASED;
    if (fragments.length === 0 && !pending) {
        console.log("the next release has no note yet");
        return 0;
    }
    const result = assemble(text, UNRELEASED, fragments);
    if (result.error) {
        console.error(`cannot preview: ${result.error}`);
        return 1;
    }
    console.log(result.section);
    return 0;
}

function doPromote(root, argv) {
    const notes = path.join(root, FILE);
    const lernaPath = path.join(root, "lerna.json");
    if (!fs.existsSync(lernaPath)) {
        console.error(`cannot promote: ${lernaPath} does not exist`);
        return 1;
    }
    const { version, error } = versionFromLerna(fs.readFileSync(lernaPath, "utf8"));
    if (error) {
        console.error(`cannot promote: ${error}`);
        return 1;
    }
    const text = read(notes);
    const fragments = readFragments(root);
    // promote() also validates the version and knows a prerelease, so it goes first
    let result = promote(text, version);
    if (result.prerelease) {
        console.log(`${version} is a prerelease: the notes stay for the release`);
        return 0;
    }
    const badVersion = result.error?.startsWith("not a version");
    if (fragments.length > 0 && !badVersion) {
        result = { ...promoteWithFragments(text, version, fragments), changed: true };
    }
    if (result.error) {
        console.error(`cannot promote ${FILE}: ${result.error}`);
        return 1;
    }
    if (!result.changed) {
        console.log(`${FILE} already reads "${result.from}", nothing to promote`);
        return 0;
    }
    fs.writeFileSync(notes, result.text);
    const files = fragments.map((f) => `${FRAGMENT_DIR}/${f.name}`);
    for (const file of files) {
        fs.rmSync(path.join(root, file));
    }
    console.log(`${FILE}: "${result.to}" written, ${files.length} fragment(s) consumed`);
    if (!argv.includes("--no-stage")) {
        git(root, "add", "--", FILE);
        if (files.length > 0) {
            git(root, "rm", "--cached", "--quiet", "--ignore-unmatch", "--", ...files);
        }
    }
    return 0;
}

function main() {
    const argv = process.argv.slice(2);
    const root = valueOf(argv, "--root") ?? ".";
    const values = [valueOf(argv, "--root"), valueOf(argv, "--base")];
    const command = argv.find((a) => !a.startsWith("--") && !values.includes(a)) ?? "check";

    if (command === "check") {
        return check(root, argv);
    }
    if (command === "preview") {
        return preview(root);
    }
    if (command === "promote") {
        return doPromote(root, argv);
    }
    console.error(`unknown command "${command}": use check, preview or promote`);
    return 1;
}

process.exit(main());

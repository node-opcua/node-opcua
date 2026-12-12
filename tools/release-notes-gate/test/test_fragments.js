/**
 * Tests for the release-note fragments: the pure rules, then the command line on a throwaway
 * git repository, because `check --base` and `promote` are about what git sees.
 */
import assert from "node:assert";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
    assemble,
    checkFragment,
    checkReleasableWithFragments,
    exemptionReason,
    isPackageSource,
    noteRequirement,
    promoteWithFragments
} from "../src/fragments.js";

const cli = fileURLToPath(new URL("../src/index.js", import.meta.url));

const fragment = (name, ...lines) => ({ name, text: `${lines.join("\n")}\n` });

const RELEASED = "## Release 2.194.0\n\n  - something older. (#1)\n";
const PENDING = `## Unreleased\n\n  - server: written the old way. (#10)\n\n${RELEASED}`;

// ── one fragment ────────────────────────────────────────────────────────────────

test("accepts one to three lines that end with their pull requests", () => {
    assert.deepEqual(checkFragment(fragment("a.md", "server: a thing. (#12)")), []);
    assert.deepEqual(checkFragment(fragment("a.md", "**api** server: a thing", "and more", "and more. (#12, #13)")), []);
});

for (const [why, lines, message] of [
    ["an empty file", [""], /empty/],
    ["a heading", ["## Fixes", "server: a thing. (#12)"], /no heading/],
    ["a setext heading", ["Fixes", "=====", "a thing. (#12)"], /no heading/],
    ["a dash", ["- server: a thing. (#12)"], /without its "- "/],
    ["two bullets", ["server: a thing", "- and another. (#12)"], /not a list/],
    ["an empty line", ["server: a thing", "", "more. (#12)"], /no empty line/],
    ["four lines", ["a", "b", "c", "d (#12)"], /maximum is 3/],
    ["an unknown marker", ["**Breaking** a thing. (#12)"], /unknown marker/],
    ["no pull request", ["server: a thing."], /end the fragment/],
    ["a pull request in the middle", ["server: a thing (#12) and more."], /end the fragment/]
]) {
    test(`refuses ${why}`, () => {
        const problems = checkFragment(fragment("a.md", ...lines));
        assert.ok(problems.some((p) => message.test(p)), problems.join("\n"));
    });
}

test("refuses a file that is not a fragment, so that no note is lost", () => {
    assert.match(checkFragment(fragment("note.txt", "a thing. (#12)"))[0], /only fragments/);
});

// ── the next section ────────────────────────────────────────────────────────────

const FRAGMENTS = [
    fragment("z.md", "server: unmarked, older. (#20)"),
    fragment("y.md", "**api** server: api. (#24)"),
    fragment("x.md", "server: unmarked, newer. (#30)"),
    fragment("w.md", "**behaviour change** server: behaviour,", "on two lines. (#23)"),
    fragment("v.md", "**breaking** server: breaking. (#25)")
];

test("keeps the Unreleased bullets first, then the fragments with the markers first", () => {
    const { text } = promoteWithFragments(PENDING, "2.195.0", FRAGMENTS);
    assert.equal(
        text,
        [
            "## Release 2.195.0",
            "",
            "  - server: written the old way. (#10)",
            "  - **breaking** server: breaking. (#25)",
            "  - **behaviour change** server: behaviour,",
            "    on two lines. (#23)",
            "  - **api** server: api. (#24)",
            "  - server: unmarked, older. (#20)",
            "  - server: unmarked, newer. (#30)",
            "",
            RELEASED
        ].join("\n")
    );
});

test("opens a new section above the last release when there is no Unreleased", () => {
    const { text } = promoteWithFragments(RELEASED, "2.195.0", [fragment("a.md", "a thing. (#12)")]);
    assert.equal(text, `## Release 2.195.0\n\n  - a thing. (#12)\n\n${RELEASED}`);
});

test("never adds to a released section", () => {
    const result = promoteWithFragments(RELEASED, "2.194.0", [fragment("a.md", "a thing. (#12)")]);
    assert.match(result.error, /exists already/);
});

test("refuses to assemble a fragment that is not well formed", () => {
    assert.match(promoteWithFragments(RELEASED, "2.195.0", [fragment("a.md", "a thing.")]).error, /changes\/a\.md/);
});

test("refuses a file whose Unreleased section is not first", () => {
    assert.match(assemble(`${RELEASED}\n## Unreleased\n`, "Release 2.195.0", []).error, /not the first/);
});

// ── releasable ──────────────────────────────────────────────────────────────────

test("a fragment or an Unreleased bullet is enough for a release", () => {
    assert.deepEqual(checkReleasableWithFragments(RELEASED, [fragment("a.md", "a thing. (#12)")]), []);
    assert.deepEqual(checkReleasableWithFragments(PENDING, []), []);
});

test("refuses a release with no fragment and no Unreleased bullet", () => {
    assert.ok(checkReleasableWithFragments(RELEASED, []).length > 0);
    assert.ok(checkReleasableWithFragments(`## Unreleased\n\n${RELEASED}`, []).length > 0);
});

// ── the pull request rule ───────────────────────────────────────────────────────

test("asks for a note for sources, not for tests, documents or settings", () => {
    for (const file of [
        "packages/node-opcua-server/source/base_server.ts",
        "packages_extra/a/index.js",
        "packages/node-opcua-nodesets/nodesets/Opc.Ua.Di.NodeSet2.xml"
    ]) {
        assert.equal(isPackageSource(file), true, file);
    }
    for (const file of [
        "packages/a/test/test_thing.ts",
        "packages/a/test_helpers/x.ts",
        "packages/a/test-fixtures/x.xml",
        "packages/a/source/thing.test.ts",
        "packages/a/testHelpers.js",
        "packages/a/README.md",
        "packages/a/package.json",
        "packages/a/tsconfig.test.json",
        "packages/a/.mocharc.cjs",
        "tools/x/src/index.js",
        "package.json"
    ]) {
        assert.equal(isPackageSource(file), false, file);
    }
});

test("an added or extended fragment answers the requirement, a deleted one does not", () => {
    const source = { status: "M", file: "packages/a/source/x.ts" };
    const note = (status, file = "changes/a.md") => noteRequirement([source, { status, file }]).added;
    assert.equal(note("A"), true);
    assert.equal(note("M"), true);
    assert.equal(note("D"), false);
    assert.equal(note("M", "changes/README.md"), false);
});

test("reads the reason of an exemption from the description", () => {
    assert.equal(exemptionReason("Text.\r\n\r\nRelease note: none (tests only)\r\n"), "tests only");
    assert.equal(exemptionReason("`Release note: none (CI (lint) only)`"), "CI (lint) only");
    for (const body of [
        undefined,
        "",
        "Release note: none",
        "Release note: none ()",
        "Release note: none (<reason>)",
        "<!-- Release note: none (x) -->",
        "Do not write Release note: none (x) here"
    ]) {
        assert.equal(exemptionReason(body), undefined, String(body));
    }
});

// ── the command line ────────────────────────────────────────────────────────────

function repository() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "release-notes-"));
    const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8" });
    const write = (file, text) => {
        fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
        fs.writeFileSync(path.join(root, file), text);
    };
    const commit = () => {
        git("add", "-A");
        git("commit", "-qm", "step");
    };
    git("init", "-q", "-b", "master");
    git("config", "user.name", "test");
    git("config", "user.email", "test@example.com");
    git("config", "commit.gpgsign", "false");
    write("RELEASE_NOTES.md", RELEASED);
    write("lerna.json", '{"version":"2.195.0"}');
    write("changes/README.md", "rules\n");
    commit();
    git("switch", "-qc", "topic");
    const run = (args, env = {}) =>
        spawnSync(process.execPath, [cli, "--root", root, ...args], {
            encoding: "utf8",
            env: { ...process.env, GITHUB_EVENT_PATH: "", ...env }
        });
    return { root, git, write, commit, run, remove: () => fs.rmSync(root, { recursive: true, force: true }) };
}

test("check --base: a source change needs a fragment or a reason", (t) => {
    const repo = repository();
    t.after(repo.remove);
    repo.write("packages/a/source/x.ts", "export {};\n");
    repo.commit();

    const refused = repo.run(["check", "--base", "master"]);
    assert.equal(refused.status, 1, refused.stdout);
    assert.match(refused.stdout, /packages\/a\/source\/x\.ts/);

    repo.write("event.tmp", JSON.stringify({ pull_request: { body: "Release note: none (refactor)" } }));
    const exempt = repo.run(["check", "--base", "master"], { GITHUB_EVENT_PATH: path.join(repo.root, "event.tmp") });
    assert.equal(exempt.status, 0, exempt.stdout);

    repo.write("changes/topic.md", "a thing. (#12)\n");
    repo.commit();
    assert.equal(repo.run(["check", "--base", "master"]).status, 0);
});

test("check --base: a change to tests only needs nothing", (t) => {
    const repo = repository();
    t.after(repo.remove);
    repo.write("packages/a/test/test_x.ts", "export {};\n");
    repo.commit();
    assert.equal(repo.run(["check", "--base", "master"]).status, 0);
});

test("check refuses a release with nothing to say, preview shows what it would say", (t) => {
    const repo = repository();
    t.after(repo.remove);
    assert.equal(repo.run(["check"]).status, 1);
    repo.write("changes/topic.md", "a thing. (#12)\n");
    assert.equal(repo.run(["check"]).status, 0);
    const preview = repo.run(["preview"]);
    assert.equal(preview.stdout.trim(), "## Unreleased\n\n  - a thing. (#12)");
    assert.equal(fs.readFileSync(path.join(repo.root, "RELEASE_NOTES.md"), "utf8"), RELEASED);
});

test("promote stages the section and the deletion of the fragments, for the release commit", (t) => {
    const repo = repository();
    t.after(repo.remove);
    repo.write("changes/topic.md", "a thing. (#12)\n");
    repo.commit();

    const result = repo.run(["promote"]);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(repo.git("status", "--porcelain").trim().split("\n"), ["M  RELEASE_NOTES.md", "D  changes/topic.md"]);
    assert.ok(fs.readFileSync(path.join(repo.root, "RELEASE_NOTES.md"), "utf8").startsWith("## Release 2.195.0\n"));
});

test("promote keeps the fragments for a prerelease", (t) => {
    const repo = repository();
    t.after(repo.remove);
    repo.write("lerna.json", '{"version":"2.195.0-rc.0"}');
    repo.write("changes/topic.md", "a thing. (#12)\n");
    repo.commit();
    assert.equal(repo.run(["promote"]).status, 0);
    assert.equal(repo.git("status", "--porcelain"), "");
});

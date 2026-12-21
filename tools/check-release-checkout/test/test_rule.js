/**
 * Unit tests for the release-checkout rule.
 *
 * The state of the checkout is given to the rule, so these run without git and without network.
 *
 * Run: node test/test_rule.js
 */

import assert from "node:assert/strict";
import test from "node:test";

import { analyze, exitCode, formatReport } from "../src/rule.js";

const fit = { branch: "master", modified: [], behind: 0, ahead: 0 };
const codes = (state) => analyze(state).map((problem) => problem.code);

test("a clean master in step with the remote can make a release", () => {
    assert.deepEqual(analyze(fit), []);
    assert.equal(exitCode(analyze(fit)), 0);
    assert.match(formatReport(analyze(fit)), /on master, clean, in step with origin\/master/);
});

test("another branch is refused, and names the branch and the command", () => {
    const problems = analyze({ ...fit, branch: "feat/some-work" });
    assert.deepEqual(
        problems.map((problem) => problem.code),
        ["branch"]
    );
    assert.match(problems[0].message, /"feat\/some-work"/);
    assert.equal(problems[0].fix, "git switch master");
    assert.equal(exitCode(problems), 1);
});

test("another branch reports only the branch, whatever the rest of the state", () => {
    assert.deepEqual(codes({ branch: "feat/some-work", modified: ["a.ts"], behind: null, ahead: null }), ["branch"]);
});

test("a detached HEAD is refused", () => {
    const problems = analyze({ ...fit, branch: "" });
    assert.deepEqual(
        problems.map((problem) => problem.code),
        ["branch"]
    );
    assert.match(problems[0].message, /detached/);
});

test("a master behind the remote is refused, with the number of commits", () => {
    const problems = analyze({ ...fit, behind: 29 });
    assert.deepEqual(
        problems.map((problem) => problem.code),
        ["behind"]
    );
    assert.match(problems[0].message, /29 commit\(s\) behind origin\/master/);
    assert.equal(problems[0].fix, "git pull --ff-only origin master");
    assert.equal(exitCode(problems), 1);
});

test("a master with a commit that the remote has not is refused", () => {
    assert.deepEqual(codes({ ...fit, ahead: 1 }), ["ahead"]);
});

test("a master that is behind and ahead reports the two", () => {
    assert.deepEqual(codes({ ...fit, behind: 2, ahead: 1 }), ["behind", "ahead"]);
});

test("a tracked file with a change is refused, and the report names at most five files", () => {
    const modified = ["a", "b", "c", "d", "e", "f", "g"];
    const problems = analyze({ ...fit, modified });
    assert.deepEqual(
        problems.map((problem) => problem.code),
        ["modified"]
    );
    assert.match(problems[0].message, /7 tracked file\(s\).*a, b, c, d, e and 2 more/);
});

test("when the remote does not answer the exit code is 2, not 1", () => {
    const problems = analyze({ ...fit, behind: null, ahead: null });
    assert.deepEqual(
        problems.map((problem) => problem.code),
        ["remote"]
    );
    assert.equal(exitCode(problems), 2);
});

test("a change that is not committed and no answer of the remote give the exit code 1", () => {
    const problems = analyze({ ...fit, modified: ["a"], behind: null, ahead: null });
    assert.deepEqual(
        problems.map((problem) => problem.code),
        ["modified", "remote"]
    );
    assert.equal(exitCode(problems), 1);
});

test("the report gives one line for each problem and one for what to do", () => {
    const report = formatReport(analyze({ ...fit, behind: 3 }));
    assert.match(report, /this checkout cannot make a release/);
    assert.match(report, / {2}- master is 3 commit/);
    assert.match(report, / {6}do: git pull --ff-only origin master/);
});

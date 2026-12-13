/**
 * Tests for the scheduling logic of tools/ci-checks.mjs, with fake checks that only sleep.
 *
 * They pin what makes the parallel runner safe: the pool is never over-booked, a multi-threaded
 * check runs alone, the slowest start first, every failure is reported unless --bail asks for less.
 */
import assert from "node:assert";
import test from "node:test";
import { CHECKS, parseArgs, releaseNoteCheck } from "../../ci-checks.mjs";
import { formatReport, orderChecks, runAll, runCommand, slotsOf } from "../src/scheduler.js";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** a fake runner: records how many slots are in use at every start, and the start order */
function fakeRunner({ ms = 20, failing = [] } = {}) {
    const state = { used: 0, peak: 0, started: [], runningAtStart: {}, poolSize: 0 };
    const run = async (check) => {
        const need = slotsOf(check, state.poolSize);
        state.used += need;
        state.peak = Math.max(state.peak, state.used);
        state.started.push(check.name);
        state.runningAtStart[check.name] = state.used;
        await sleep(check.ms ?? ms);
        state.used -= need;
        return { code: failing.includes(check.name) ? 1 : 0, output: `output of ${check.name}\n` };
    };
    return { state, run };
}

const fake = (names, extra = {}) => names.map((name) => ({ name, cmd: name, ...extra }));

// ── slots ───────────────────────────────────────────────────────────────────────

test("slotsOf: default 1, a number is clamped to the pool, all is the pool", () => {
    assert.equal(slotsOf({}, 4), 1);
    assert.equal(slotsOf({ slots: 2 }, 4), 2);
    assert.equal(slotsOf({ slots: 9 }, 4), 4);
    assert.equal(slotsOf({ slots: "all" }, 4), 4);
    assert.equal(slotsOf({ slots: 0 }, 4), 1);
});

test("the slot limit is never exceeded", async () => {
    const { state, run } = fakeRunner();
    state.poolSize = 3;
    const checks = [...fake(["a", "b", "c", "d", "e", "f", "g"]), { name: "w", cmd: "w", slots: 2 }];
    const { results } = await runAll(checks, { poolSize: 3, run });
    assert.equal(results.length, 8);
    assert.ok(state.peak <= 3, `peak ${state.peak} over a pool of 3`);
    assert.equal(state.peak, 3, "and the pool is used");
});

test("a slots: all check runs alone", async () => {
    const { state, run } = fakeRunner();
    state.poolSize = 4;
    const checks = [...fake(["a", "b", "c"]), { name: "big", cmd: "big", slots: "all" }, ...fake(["d", "e"])];
    await runAll(checks, { poolSize: 4, run });
    assert.equal(state.runningAtStart.big, 4, "nothing else was running when it started");
    assert.equal(state.peak, 4);
    // and nothing started while it ran: everything that started after it started after it ended
    const after = state.started.slice(state.started.indexOf("big") + 1);
    for (const name of after) assert.ok(state.runningAtStart[name] <= 4);
});

test("a slots: all check is not starved by small checks behind it", async () => {
    const { state, run } = fakeRunner({ ms: 10 });
    state.poolSize = 2;
    const checks = [...fake(["a", "b"]), { name: "big", cmd: "big", slots: "all" }, ...fake(["c", "d", "e", "f"])];
    await runAll(checks, { poolSize: 2, run });
    assert.ok(state.started.indexOf("big") <= 2, `big started at position ${state.started.indexOf("big")}: ${state.started}`);
});

test("a pool of one runs the checks one after the other", async () => {
    const { state, run } = fakeRunner({ ms: 5 });
    state.poolSize = 1;
    await runAll(fake(["a", "b", "c"]), { poolSize: 1, run });
    assert.equal(state.peak, 1);
});

// ── order ───────────────────────────────────────────────────────────────────────

test("longest first from the timings; unknown first in table order; ties keep table order", () => {
    const checks = fake(["a", "b", "c", "d", "e"]);
    const names = orderChecks(checks, { a: 100, b: 900, c: 100, e: 500 }).map((c) => c.name);
    assert.deepEqual(names, ["d", "b", "e", "a", "c"]);
});

test("with no cache entry the ms of the entry is used; the cache wins when there is one", () => {
    const checks = [
        { name: "a", cmd: "a", ms: 100 },
        { name: "b", cmd: "b", ms: 900 },
        { name: "c", cmd: "c" },
        { name: "d", cmd: "d", ms: 500 },
    ];
    assert.deepEqual(orderChecks(checks, {}).map((c) => c.name), ["c", "b", "d", "a"]);
    assert.deepEqual(orderChecks(checks, { a: 5000 }).map((c) => c.name), ["c", "a", "b", "d"]);
});

test("every slots: all check comes first, whatever its time, then the rest longest first", () => {
    const checks = [
        { name: "a", cmd: "a", ms: 900 },
        { name: "big1", cmd: "big1", slots: "all", ms: 10 },
        { name: "b", cmd: "b", ms: 100 },
        { name: "big2", cmd: "big2", slots: "all", ms: 5000 },
    ];
    assert.deepEqual(orderChecks(checks, {}).map((c) => c.name), ["big2", "big1", "a", "b"]);
    assert.deepEqual(orderChecks(checks, { b: 99999 }).map((c) => c.name), ["big2", "big1", "b", "a"]);
});

test("every entry of the table has a baseline ms", () => {
    for (const c of CHECKS) assert.ok(Number.isFinite(c.ms) && c.ms > 0, `${c.name} has no ms`);
    assert.ok(Number.isFinite(releaseNoteCheck("HEAD^1").ms));
});

test("without timings the table order is kept", () => {
    assert.deepEqual(orderChecks(fake(["x", "y", "z"]), {}).map((c) => c.name), ["x", "y", "z"]);
});

test("the checks start in the order of the timings", async () => {
    const { state, run } = fakeRunner();
    state.poolSize = 1;
    await runAll(fake(["a", "b", "c"]), { poolSize: 1, run, timings: { a: 1, b: 3, c: 2 } });
    assert.deepEqual(state.started, ["b", "c", "a"]);
});

test("after: a check waits for the checks it names", async () => {
    const { state, run } = fakeRunner({ ms: 30 });
    state.poolSize = 4;
    const checks = [{ name: "late", cmd: "late", after: ["slow"] }, { name: "slow", cmd: "slow", ms: 60 }, ...fake(["other"])];
    const { results } = await runAll(checks, { poolSize: 4, run, timings: { late: 9999 } });
    const order = results.map((r) => r.name);
    assert.ok(order.indexOf("slow") < order.indexOf("late"));
    assert.ok(state.started.indexOf("late") > state.started.indexOf("slow"));
});

test("after: an unknown name is an error, a cycle leaves the checks unstarted", async () => {
    await assert.rejects(() => runAll([{ name: "a", cmd: "a", after: ["zzz"] }], { poolSize: 2, run: async () => ({ code: 0, output: "" }) }));
    const checks = [
        { name: "a", cmd: "a", after: ["b"] },
        { name: "b", cmd: "b", after: ["a"] },
    ];
    const { results, skipped } = await runAll(checks, { poolSize: 2, run: async () => ({ code: 0, output: "" }) });
    assert.equal(results.length, 0);
    assert.deepEqual(skipped.sort(), ["a", "b"]);
});

// ── failures ────────────────────────────────────────────────────────────────────

test("without --bail every check runs and every failure is collected", async () => {
    const { state, run } = fakeRunner({ ms: 5, failing: ["b", "d"] });
    state.poolSize = 2;
    const { results, skipped } = await runAll(fake(["a", "b", "c", "d", "e"]), { poolSize: 2, run });
    assert.equal(results.length, 5);
    assert.deepEqual(skipped, []);
    assert.deepEqual(results.filter((r) => r.code !== 0).map((r) => r.name).sort(), ["b", "d"]);
});

test("--bail starts nothing new after the first failure, and lets the running ones finish", async () => {
    const { state, run } = fakeRunner({ ms: 20, failing: ["a"] });
    state.poolSize = 1;
    const { results, skipped } = await runAll(fake(["a", "b", "c", "d"]), { poolSize: 1, run, bail: true });
    assert.deepEqual(results.map((r) => r.name), ["a"]);
    assert.deepEqual(skipped.sort(), ["b", "c", "d"]);

    const second = fakeRunner({ ms: 30, failing: ["a"] });
    second.state.poolSize = 2;
    second.state.started.length = 0;
    const out = await runAll([{ name: "a", cmd: "a", ms: 5 }, { name: "b", cmd: "b", ms: 40 }, ...fake(["c", "d"])], {
        poolSize: 2,
        run: second.run,
        bail: true,
        timings: { a: 9, b: 8, c: 1, d: 0 },
    });
    assert.ok(out.results.some((r) => r.name === "b"), "the check that was running is kept");
    assert.ok(out.skipped.length >= 1);
});

test("a runner that throws is a failed check, not a crashed run", async () => {
    const { results } = await runAll(fake(["a", "b"]), {
        poolSize: 2,
        run: async (c) => {
            if (c.name === "a") throw new Error("boom");
            return { code: 0, output: "" };
        },
    });
    assert.equal(results.find((r) => r.name === "a").code, 1);
    assert.match(results.find((r) => r.name === "a").output, /boom/);
});

// ── report and real commands ────────────────────────────────────────────────────

test("the report lists every check, then the output of the failed ones only", () => {
    const report = formatReport(
        [
            { name: "ok", cmd: "ok-cmd", code: 0, output: "quiet success\n", ms: 1200 },
            { name: "bad", cmd: "bad-cmd", code: 1, output: "the reason\n", ms: 300 },
        ],
        ["later"],
    );
    assert.match(report, /ok\s+PASS\s+1\.2/);
    assert.match(report, /bad\s+FAIL\s+0\.3/);
    assert.match(report, /later\s+SKIPPED/);
    assert.match(report, /FAILED: bad/);
    assert.match(report, /the reason/);
    assert.doesNotMatch(report, /quiet success/);
});

test("runCommand buffers stdout and stderr together and returns the exit code", async () => {
    const ok = await runCommand(`node -e "console.log('out'); console.error('err')"`);
    assert.equal(ok.code, 0);
    assert.match(ok.output, /out/);
    assert.match(ok.output, /err/);
    const bad = await runCommand(`node -e "process.exit(3)"`);
    assert.equal(bad.code, 3);
});

test("two real commands overlap in time on a pool of two", async () => {
    // each command prints its own start and end; the intervals must overlap. Comparing the
    // times the commands report, not the wall time of the test, keeps this true on a loaded machine.
    const cmd = `node -e "console.log(Date.now()); setTimeout(() => console.log(Date.now()), 3000)"`;
    const { results } = await runAll(
        [
            { name: "a", cmd },
            { name: "b", cmd },
        ],
        { poolSize: 2 },
    );
    assert.deepEqual(results.map((r) => r.code), [0, 0]);
    const [x, y] = results.map((r) => r.output.trim().split(/\s+/).map(Number));
    assert.ok(x[0] < y[1] && y[0] < x[1], `intervals ${x} and ${y} do not overlap`);
});

// ── the table ───────────────────────────────────────────────────────────────────

test("the table has unique names, a command each, and valid after/slots", () => {
    const names = CHECKS.map((c) => c.name);
    assert.equal(new Set(names).size, names.length, "duplicate check name");
    for (const c of CHECKS) {
        assert.ok(c.cmd && typeof c.cmd === "string", c.name);
        assert.ok(c.slots === undefined || c.slots === "all" || Number.isInteger(c.slots), c.name);
        for (const dep of c.after ?? []) assert.ok(names.includes(dep), `${c.name} after ${dep}`);
    }
    assert.ok(names.includes("ci-checks-test"), "the runner tests itself");
});

test("the release-note check exists only with --base, and the ref is quoted", () => {
    assert.ok(!CHECKS.some((c) => c.name === "releasenotes-pr"));
    assert.match(releaseNoteCheck("HEAD^1").cmd, /check --base "HEAD\^1"$/);
    assert.throws(() => releaseNoteCheck("x; rm -rf /"));
});

test("parseArgs", () => {
    assert.deepEqual(parseArgs(["--jobs", "3", "--only", "a,b", "--bail", "--base", "origin/master", "--verbose"]), {
        base: "origin/master",
        jobs: 3,
        only: ["a", "b"],
        bail: true,
        verbose: true,
        list: false,
    });
    assert.throws(() => parseArgs(["--jobs", "0"]));
    assert.throws(() => parseArgs(["--nope"]));
    assert.throws(() => parseArgs(["--base"]));
});

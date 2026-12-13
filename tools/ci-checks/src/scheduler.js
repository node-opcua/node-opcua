/**
 * Scheduling logic of tools/ci-checks.mjs, kept free of the check list so it can be tested
 * with fake checks.
 *
 * A check is `{ name, cmd, ms?, slots?, after?, why? }`. `slots` is the share of the pool the check
 * holds while it runs: a number (default 1), or "all" for a check that is already multi-threaded
 * (it holds the whole pool, so it runs alone). The sum of the slots of the running checks never
 * exceeds the pool size.
 */
import { spawn } from "node:child_process";

/** slots a check holds, clamped to 1..poolSize */
export function slotsOf(check, poolSize) {
    if (check.slots === "all") return poolSize;
    const n = Number.isInteger(check.slots) ? check.slots : 1;
    return Math.max(1, Math.min(n, poolSize));
}

/**
 * Start order. Every `slots: "all"` check comes first: it needs the whole pool, so it runs alone
 * while the pool is still empty instead of draining it mid-run. The rest go longest first, by the
 * time of the last run (the cache), else the `ms` of the table entry, else unknown. Unknown ones
 * keep table order and go before the known ones (their cost is unknown, so start them early).
 * Stable.
 */
export function orderChecks(checks, timings = {}) {
    const known = (t) => typeof t === "number";
    const timeOf = (check) => (known(timings[check.name]) ? timings[check.name] : check.ms);
    return checks
        .map((check, index) => ({ check, index, time: timeOf(check), all: check.slots === "all" }))
        .sort((a, b) => {
            if (a.all !== b.all) return a.all ? -1 : 1;
            if (!known(a.time) && !known(b.time)) return a.index - b.index;
            if (!known(a.time)) return -1;
            if (!known(b.time)) return 1;
            return b.time - a.time || a.index - b.index;
        })
        .map((x) => x.check);
}

/** run a shell command, buffering stdout and stderr together */
export function runCommand(cmd, { cwd, env } = {}) {
    return new Promise((resolve) => {
        const chunks = [];
        const child = spawn(cmd, { shell: true, cwd, env, stdio: ["ignore", "pipe", "pipe"] });
        child.stdout.on("data", (d) => chunks.push(d));
        child.stderr.on("data", (d) => chunks.push(d));
        child.on("error", (err) => {
            chunks.push(Buffer.from(`failed to start: ${err.message}\n`));
            resolve({ code: 1, output: Buffer.concat(chunks).toString("utf8") });
        });
        child.on("close", (code, signal) => {
            resolve({ code: code ?? (signal ? 1 : 0), output: Buffer.concat(chunks).toString("utf8") });
        });
    });
}

/**
 * Run the checks on a pool of `poolSize` slots.
 *
 * @param {object[]} checks
 * @param {object} options
 * @param {number} options.poolSize
 * @param {object} [options.timings] name -> ms of the last run
 * @param {boolean} [options.bail] stop starting checks after the first failure
 * @param {(check, cwd) => Promise<{code:number, output:string}>} [options.run] defaults to runCommand
 * @param {(result) => void} [options.onResult] called as each check completes
 * @returns {Promise<{results: object[], skipped: string[]}>} results in completion order
 */
export async function runAll(checks, { poolSize, timings = {}, bail = false, run, cwd, onResult } = {}) {
    const exec = run ?? ((check) => runCommand(check.cmd, { cwd }));
    const names = new Set(checks.map((c) => c.name));
    for (const check of checks) {
        for (const dep of check.after ?? []) {
            if (!names.has(dep)) throw new Error(`check "${check.name}" runs after unknown check "${dep}"`);
        }
    }
    const pending = orderChecks(checks, timings);
    const done = new Set();
    const results = [];
    let used = 0;
    let running = 0;
    let failed = false;

    return new Promise((resolve) => {
        const launch = () => {
            if (!(bail && failed)) {
                // start the first eligible check that fits, repeat until nothing fits
                for (let i = 0; i < pending.length; ) {
                    const check = pending[i];
                    const need = slotsOf(check, poolSize);
                    const ready = (check.after ?? []).every((d) => done.has(d));
                    // "all" must wait for an empty pool; a smaller check never jumps ahead of a
                    // waiting "all" check, or the big one would starve
                    if (ready && used + need <= poolSize) {
                        pending.splice(i, 1);
                        used += need;
                        running += 1;
                        const started = Date.now();
                        Promise.resolve(exec(check, cwd))
                            .catch((err) => ({ code: 1, output: `runner error: ${err?.stack ?? err}\n` }))
                            .then(({ code, output }) => {
                                const result = { name: check.name, cmd: check.cmd, code, output, ms: Date.now() - started };
                                results.push(result);
                                done.add(check.name);
                                used -= need;
                                running -= 1;
                                if (code !== 0) failed = true;
                                onResult?.(result);
                                launch();
                            });
                    } else if (!ready) {
                        i += 1;
                    } else {
                        // ready but does not fit now: keep the order, stop filling so that it is not starved
                        break;
                    }
                }
            }
            // nothing running after the fill loop means nothing more can start: whatever is left
            // was cut by --bail, or waits for a check that never runs (a cycle in `after`)
            if (running === 0) resolve({ results, skipped: pending.map((c) => c.name) });
        };
        launch();
    });
}

/** format the summary table, then the output of each failed check */
export function formatReport(results, skipped = []) {
    const width = Math.max(4, ...results.map((r) => r.name.length), ...skipped.map((n) => n.length));
    const sorted = [...results].sort((a, b) => a.name.localeCompare(b.name));
    const lines = [`${"check".padEnd(width)}  result  seconds`];
    for (const r of sorted) {
        lines.push(`${r.name.padEnd(width)}  ${r.code === 0 ? "PASS  " : "FAIL  "}  ${(r.ms / 1000).toFixed(1).padStart(6)}`);
    }
    for (const name of skipped) lines.push(`${name.padEnd(width)}  SKIPPED`);
    const failed = sorted.filter((r) => r.code !== 0);
    lines.push("", `${results.length - failed.length} passed, ${failed.length} failed${skipped.length ? `, ${skipped.length} not started` : ""}`);
    for (const r of failed) {
        lines.push("", `===== FAILED: ${r.name} (exit ${r.code}) =====`, `$ ${r.cmd}`, r.output.trimEnd());
    }
    return lines.join("\n");
}

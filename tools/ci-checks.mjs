#!/usr/bin/env node
/**
 * The one list of the checks that gate a change, run in parallel.
 *
 *   node tools/ci-checks.mjs [--base <ref>] [--jobs N] [--only a,b] [--bail] [--verbose] [--list]
 *
 * `pnpm run lint:ci` and the `lint` job of .github/workflows/workflow.yml both call this file, so
 * a local run and CI cannot drift apart. No check needs a build: the CI job installs with
 * `--ignore-scripts` and builds nothing.
 *
 *   --base <ref>  also run the release-note check against <ref> (pull requests only; `lint:pr`)
 *   --jobs N      size of the pool, default os.availableParallelism()
 *   --only a,b    run only the named checks (see --list)
 *   --bail        start no new check after the first failure (default: run all, report all)
 *   --verbose     print the output of each check as it completes (default: failures only, at the end)
 *   --list        print the check names and exit
 *
 * Order: the `slots: "all"` checks first, then longest first. The time of a check is the one of the
 * last run, kept in node_modules/.cache/ci-checks/timings.json, else its `ms` below (measured serially;
 * CI starts with no cache). A check that is already multi-threaded declares `slots: "all"` and runs alone. The scheduling logic lives in tools/ci-checks/src/scheduler.js.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { formatReport, runAll } from "./ci-checks/src/scheduler.js";

const repoRoot = path.dirname(fileURLToPath(import.meta.url)).replace(/[\\/]tools$/, "");

/** a gate (`pnpm run check:x`) and the unit tests of its rule are separate entries, so they overlap */
const test = (name, file, ms) => ({ name: `${name}-test`, cmd: `node tools/${file}`, ms });

export const CHECKS = [
    // biome starts several threads itself, so it takes the whole pool rather than competing for it
    { name: "biome", cmd: "pnpm run lint", ms: 3989, slots: "all", why: "formatting and lint rules (biome check .)" },

    {
        name: "mocharc",
        cmd: "pnpm run check:mocharc", ms: 1539,
        why:
            "Every package's mocha config must stay on the one shape that survives pnpm's layout: spread " +
            "packages/.mocharc.js, override only what differs, never write a relative path into `require`. " +
            "Cheap to check here, and the alternative is finding out from a package that will not start.",
    },

    {
        name: "shipped-dirs-test",
        cmd: "node tools/shared/test/test_shipped_dirs.js", ms: 1200,
        why:
            "Which directories each gate looks at, derived from what each package publishes rather than a " +
            "hardcoded source/src. That assumption had already cost coverage twice: source_nodejs was never " +
            "scanned, and renaming a package's trees to api/impl dropped 151 files out of every gate at once, " +
            "all of which kept reporting clean.",
    },

    {
        name: "tla",
        cmd: "pnpm run check:tla", ms: 8208,
        why:
            "Module-scope await anywhere in the graph makes `require(\"node-opcua\")` throw " +
            "ERR_REQUIRE_ASYNC_MODULE, which is how every CommonJS consumer loads us. The test suite would not " +
            "notice: it loads packages with `import`, where top-level await is legal. Only a consumer's " +
            "application finds out.",
    },
    test("tla", "check-no-tla/test/test_detector.js", 957),

    {
        name: "debugname",
        cmd: "pnpm run check:debugname", ms: 10591,
        why:
            "The logger factories take a module-name literal, never __filename. Those globals do not exist in " +
            "ESM or in a browser bundle, and the value was only ever reduced to a basename anyway - so the " +
            "literal is what the DEBUG env var already matches on. Gated because 207 call sites drifted into " +
            "the old shape once already.",
    },
    test("debugname", "check-debug-name/test/test_rule.js", 282),

    {
        name: "importext",
        cmd: "pnpm run check:importext", ms: 9213,
        why:
            "ESM has no extension search and no directory resolution, so every relative specifier must name " +
            "the emitted file. CommonJS tolerates both forms, which is why ~4900 extensionless ones " +
            "accumulated and why they could all be written before any package flips. Gated so they cannot " +
            "come back.",
    },
    test("importext", "check-import-extension/test/test_rule.js", 1398),

    {
        name: "cycles",
        cmd: "pnpm run check:cycles", ms: 4137,
        why:
            "Circular imports that would throw under ESM. It classifies rather than counts: a cycle only fails " +
            "here when a member uses a cyclic binding while its own body runs (a class heritage clause, a " +
            "module-scope initializer). Of the 14 cycles this repo had, 11 were harmless and flagging those " +
            "would have made the gate noise.",
    },
    test("cycles", "check-import-cycles/test/test_rule.js", 814),

    {
        name: "ctorcast",
        cmd: "pnpm run check:ctorcast", ms: 2598,
        why:
            "A class published as `X as unknown as new () => X` asserts something the compiler cannot check, " +
            "so the class and the interface it claims drift. Address-space had 15, and behind them a " +
            "Transition typed as a bare BaseNode rather than the UAObject it is, an alarm requiring a property " +
            "its own interface made optional, and a method returning a wider type than promised. One " +
            "documented exemption remains.",
    },
    test("ctorcast", "check-construction-cast/test/test_rule.js", 579),

    {
        name: "engines",
        cmd: "pnpm run check:engines", ms: 511,
        why:
            "The root has required node >=22.13 since 18/20 were dropped from CI, but the root is private and " +
            "never published: the umbrella still said >=18 and 110 packages said nothing, so a consumer on an " +
            "unsupported Node was never warned. It matters more at 3.0, where require() of an ES module needs " +
            "22.12 and below that fails hard.",
    },
    test("engines", "check-engines/test/test_rule.js", 311),

    {
        name: "dirname",
        cmd: "pnpm run check:dirname", ms: 1360,
        why:
            "Neither __dirname nor __filename exists in an ES module or a browser bundle. FEAT-1 gave each " +
            "module a single anchor line to change at the flip and asserted the tree was clean; nothing gated " +
            "it, and four raw uses had reappeared by the time the migration resumed, two in packages written " +
            "after FEAT-1 closed.",
    },
    test("dirname", "check-dirname/test/test_rule.js", 499),

    { name: "cjsglobals", cmd: "pnpm run check:cjsglobals", ms: 5559, why: "no CommonJS-only globals in sources that must load as ESM" },
    test("cjsglobals", "check-cjs-globals/test/test_rule.js", 1158),

    { name: "c8ignore", cmd: "pnpm run check:c8ignore", ms: 5571, why: "coverage-ignore comments stay in the form the coverage tool reads" },
    test("c8ignore", "check-c8-ignore/test/test_rule.js", 465),

    { name: "erasable", cmd: "pnpm run check:erasable", ms: 1854, why: "TypeScript syntax that type stripping cannot erase stays out of the sources" },
    test("erasable", "check-erasable/test/test_rule.js", 538),

    test("esm-convert", "esm-convert/test/test_rule.js", 1400),

    { name: "identity", cmd: "pnpm run check:identity", ms: 2232, why: "module identity: one package, one copy of each module" },

    { name: "buildgraph", cmd: "pnpm run check:buildgraph", ms: 547, why: "the build graph (tsconfig references) matches the package dependencies" },
    test("buildgraph", "check-build-graph/test/test_rule.js", 297),

    {
        name: "entrypoints",
        cmd: "pnpm run check:entrypoints", ms: 7243,
        why:
            "A package's types must describe the module its main loads. When the two named different modules, " +
            "node-opcua-address-space came to declare twelve names its main did not export: they compiled and " +
            "were undefined at run time, for every consumer of the published API. Absolute; the internal-tag " +
            "half of the rule is a baseline.",
    },
    test("entrypoints", "check-entry-points/test/test_rule.js", 677),

    { name: "nodeset-images", cmd: "pnpm run check:nodeset-images", ms: 500, why: "Catalog images match their NodeSet2 files" },

    {
        name: "shortcircuit",
        cmd: "pnpm run check:shortcircuit", ms: 3644,
        why:
            "`a?.b.should.eql(x)` short-circuits the whole chain, so a null skips the assertion and the test " +
            "passes having checked nothing. 1441 were reaching their subject through `?.` or `!`; they now " +
            "pass it to should(), which asserts on undefined instead of skipping or throwing a bare TypeError.",
    },
    test("shortcircuit", "check-short-circuit-assertion/test/test_rule.js", 565),

    {
        name: "privatekey",
        cmd: "pnpm run check:privatekey", ms: 626,
        why:
            "Raw private-key access is being migrated to the opaque key-operations path (HSM/KMS capable); the " +
            "baseline ratchet only ever tightens, so a new .getPrivateKey( call site fails here instead of " +
            "slipping in.",
    },

    {
        name: "assertcount",
        cmd: "pnpm run check:assertcount", ms: 90,
        why:
            "In the transport, secure-channel, client and server sources an assert is not the correct tool: a " +
            "wrong value is refused with a status code. The count of each package can only become smaller.",
    },

    {
        name: "protopollution",
        cmd: "pnpm run check:protopollution", ms: 3634,
        why:
            "obj[key] = value does not write a data property when key is \"__proto__\" - it invokes " +
            "[[SetPrototypeOf]]. GHSA-vjmq-2f58-rg3x was exactly this: a StructureField name taken from " +
            "wire/nodeset data used as a dynamic key with no check. Syntactic, so it flags every unguarded " +
            "computed-key write and leans on a baseline (any already-reviewed finding) to keep the gate to " +
            "just what's new.",
    },
    test("protopollution", "check-proto-pollution/test/test_rule.js", 543),

    { name: "childprocess", cmd: "pnpm run check:childprocess", ms: 1082, why: "no child_process call that starts a shell on text it did not build" },
    test("childprocess", "check-child-process/test/test_rule.js", 491),

    // check:published itself is not in the list (it needs a registry); only its rule is tested
    test("published", "check-published/test/test_rule.js", 247),
    // check:releasecheckout itself is not in the list (it fails on the branch of a pull request, as it must)
    test("releasecheckout", "check-release-checkout/test/test_rule.js", 150),

    { name: "experimental", cmd: "pnpm run check:experimental", ms: 876, why: "features marked Experimental are marked the same way everywhere" },
    test("experimental", "check-experimental/test/test_rule.js", 196),

    {
        name: "releasenotes-format",
        cmd: "pnpm run check:releasenotes", ms: 396,
        why: "every fragment under changes/ has the right form (the check against a base is `releasenotes-pr`)",
    },
    test("releasenotes", "release-notes-gate/test/test_rule.js", 116),
    test("releasenotes-fragments", "release-notes-gate/test/test_fragments.js", 6232),

    {
        name: "packageversion",
        cmd: "pnpm run check:packageversion", ms: 475,
        why:
            "A package that needs its own version imports a generated constant and does not read package.json " +
            "at load. This keeps each generated file equal to its package.json.",
    },

    { name: "floatingpromise", cmd: "pnpm run check:floatingpromise", ms: 1957, why: "no promise left floating (neither awaited nor handled)" },
    test("floatingpromise", "check-floating-promise/test/test_rule.js", 443),

    // The test of the scheduler itself.
    test("ci-checks", "ci-checks/test/test_runner.js", 1460),
];

/** only with --base: a change to the sources of a package adds its release note under changes/ */
export function releaseNoteCheck(base) {
    if (!/^[\w./^~@{}-]+$/.test(base)) throw new Error(`--base: not a plausible git ref: ${base}`);
    return {
        name: "releasenotes-pr",
        // quoted: cmd.exe treats ^ (as in HEAD^1) as its escape character
        cmd: `node tools/release-notes-gate.mjs check --base "${base}"`,
        ms: 300,
        why:
            "A change to the sources of a package adds its release note as a file under changes/, or says " +
            "`Release note: none (<reason>)` in the description (read from the event payload). On a pull " +
            "request HEAD is the merge commit: HEAD^1, the base, is enough to diff.",
    };
}

export function parseArgs(argv) {
    const opts = { base: undefined, jobs: undefined, only: undefined, bail: false, verbose: false, list: false };
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        const value = () => {
            if (i + 1 >= argv.length) throw new Error(`${arg} needs a value`);
            return argv[++i];
        };
        if (arg === "--base") opts.base = value();
        else if (arg === "--jobs") {
            opts.jobs = Number(value());
            if (!Number.isInteger(opts.jobs) || opts.jobs < 1) throw new Error("--jobs needs a positive integer");
        } else if (arg === "--only") opts.only = value().split(",").map((s) => s.trim()).filter(Boolean);
        else if (arg === "--bail") opts.bail = true;
        else if (arg === "--verbose") opts.verbose = true;
        else if (arg === "--list") opts.list = true;
        else throw new Error(`unknown argument: ${arg}`);
    }
    return opts;
}

const timingsFile = path.join(repoRoot, "node_modules", ".cache", "ci-checks", "timings.json");

function readTimings() {
    try {
        return JSON.parse(fs.readFileSync(timingsFile, "utf8"));
    } catch {
        return {};
    }
}

function writeTimings(previous, results) {
    // a failed check often stops early: its time says nothing about its cost
    const next = { ...previous };
    for (const r of results) if (r.code === 0) next[r.name] = r.ms;
    try {
        fs.mkdirSync(path.dirname(timingsFile), { recursive: true });
        fs.writeFileSync(timingsFile, `${JSON.stringify(next, null, 2)}\n`);
    } catch {
        // the cache is an optimisation: never fail a run for it
    }
}

async function main() {
    let opts;
    try {
        opts = parseArgs(process.argv.slice(2));
    } catch (err) {
        console.error(`ci-checks: ${err.message}`);
        return 2;
    }
    let checks = opts.base ? [...CHECKS, releaseNoteCheck(opts.base)] : CHECKS;
    if (opts.list) {
        console.log(checks.map((c) => c.name).join("\n"));
        return 0;
    }
    if (opts.only) {
        const known = new Set([...CHECKS, releaseNoteCheck("HEAD^1")].map((c) => c.name));
        const missing = opts.only.filter((n) => !checks.some((c) => c.name === n));
        if (missing.length) {
            const hint = missing.some((n) => known.has(n)) ? " (releasenotes-pr needs --base <ref>)" : "";
            console.error(`ci-checks: no such check: ${missing.join(", ")}${hint}; see --list`);
            return 2;
        }
        checks = checks.filter((c) => opts.only.includes(c.name));
    }

    const poolSize = opts.jobs ?? os.availableParallelism();
    const timings = readTimings();
    const started = Date.now();
    console.log(`ci-checks: ${checks.length} checks, pool of ${poolSize}`);

    const { results, skipped } = await runAll(checks, {
        poolSize,
        timings,
        bail: opts.bail,
        cwd: repoRoot,
        onResult: opts.verbose
            ? (r) => console.log(`\n--- ${r.code === 0 ? "PASS" : "FAIL"} ${r.name} (${(r.ms / 1000).toFixed(1)}s)\n${r.output.trimEnd()}`)
            : undefined,
    });
    writeTimings(timings, results);

    console.log(`\n${formatReport(results, skipped)}`);
    console.log(`\nwall time ${((Date.now() - started) / 1000).toFixed(1)}s`);
    const failed = results.some((r) => r.code !== 0);
    // checks left unstarted for a reason other than --bail (a cycle in `after`) are a failure too
    return failed || (skipped.length > 0 && !opts.bail) ? 1 : 0;
}

// importable for tests without running
if (path.resolve(process.argv[1] ?? "") === fileURLToPath(import.meta.url)) {
    process.exitCode = await main();
}

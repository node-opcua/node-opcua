/**
 * Tests for the check-c8-ignore rule.
 *
 * The "does not flag" cases pin the shapes a plain text substitution would get wrong: the
 * hint inside a string, inside a template literal, and inside a block comment that documents
 * the convention (this repository's own tooling does exactly that).
 */
import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { analyze, exitCode, findViolations, fixText, formatReport, IF_ELSE_REASON, IGNORE_MARKER } from "../src/rule.js";

function withTree(files, fn) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "check-c8-ignore-"));
    try {
        for (const [rel, contents] of Object.entries(files)) {
            const full = path.join(root, rel);
            fs.mkdirSync(path.dirname(full), { recursive: true });
            fs.writeFileSync(full, contents);
        }
        fn(root);
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
}

// ── what it flags ───────────────────────────────────────────────────────────────

test("flags // c8 ignore next", () => {
    const v = findViolations("// c8 ignore next\nif (never) { boom(); }\n");
    assert.equal(v.length, 1);
    assert.equal(v[0].line, 1);
});

test("flags the counted and bracketing forms", () => {
    const v = findViolations("// c8 ignore next 3\na();\n// c8 ignore start\nb();\n// c8 ignore stop\n");
    assert.equal(v.length, 3);
});

test("flags the older v8 spelling, which c8 also reads", () => {
    assert.equal(findViolations("// v8 ignore next\n").length, 1);
});

test("finds a hint after a template literal with a substitution", () => {
    // the raw scanner reads the `}` closing `${x}` as a brace, and the next backtick then
    // opens a template that swallows the rest of the file
    const v = findViolations("const a = `<${x}>`;\n// c8 ignore next\nf();\nconst b = `${y}`;\n// c8 ignore next\ng();\n");
    assert.deepEqual(
        v.map((x) => x.line),
        [2, 5]
    );
});

test("finds a hint inside a nested template substitution", () => {
    const v = findViolations("const a = `${`${x}`}`;\nfunction f() {\n    // c8 ignore next\n    g();\n}\n");
    assert.deepEqual(
        v.map((x) => x.line),
        [3]
    );
});

test("finds a hint in a .tsx file", () => {
    const v = findViolations("const e = <div>{`${x}`}</div>;\n// c8 ignore next\nf();\n", "file.tsx");
    assert.equal(v.length, 1);
});

test("flags a trailing hint on a line of code", () => {
    const v = findViolations("const x = compute(); // c8 ignore next\n");
    assert.equal(v.length, 1);
});

// ── block forms that are equally inert ──────────────────────────────────────────
//
// Checked against a fixture in which every spelling guards an uncalled function: a block
// comment with no directive, and one saying `end` rather than `stop`, are both ignored by
// c8 and the guarded line is reported uncovered.

test("accepts a trailing reason after the directive, which c8 tolerates", () => {
    assert.deepEqual(findViolations("/* c8 ignore next: because reasons */\nf();\n"), []);
    assert.deepEqual(findViolations("/* c8 ignore next -- because reasons */\nf();\n"), []);
    assert.deepEqual(findViolations("/* c8 ignore next 1 : because reasons */\nf();\n"), []);
});

test("converts a line hint that carries a reason", () => {
    assert.equal(fixText("// c8 ignore next: why\n").text, "/* c8 ignore next: why */\n");
});

test("does not accept a directive that merely starts with one", () => {
    assert.equal(findViolations("/* c8 ignore nextish */\n").length, 1);
});

test("flags a block hint with no directive", () => {
    const v = findViolations("/* c8 ignore */\nif (never) { boom(); }\n");
    assert.equal(v.length, 1);
    assert.match(v[0].reason, /not one of next/);
    assert.equal(v[0].fixable, false);
});

test("flags a block hint saying end instead of stop", () => {
    const v = findViolations("/* c8 ignore end */\n");
    assert.equal(v.length, 1);
    assert.equal(v[0].fixable, true);
});

test("repairs end to stop", () => {
    assert.equal(fixText("/* c8 ignore end */\n").text, "/* c8 ignore stop */\n");
});

test("repairs a line comment saying end, in one step", () => {
    assert.equal(fixText("// c8 ignore end\n").text, "/* c8 ignore stop */\n");
});

test("leaves a directiveless hint alone rather than guessing", () => {
    const before = "/* c8 ignore */\n";
    assert.equal(fixText(before).text, before);
});

// ── what it does not flag ───────────────────────────────────────────────────────

test("does not flag the block form, which c8 reads", () => {
    assert.deepEqual(findViolations("/* c8 ignore next */\nif (never) { boom(); }\n"), []);
});

test("does not flag the hint inside a string", () => {
    assert.deepEqual(findViolations('const doc = "// c8 ignore next";\n'), []);
});

test("does not flag the hint inside a template literal", () => {
    assert.deepEqual(findViolations("const doc = `// c8 ignore next`;\n"), []);
});

test("does not flag prose inside a block comment", () => {
    assert.deepEqual(findViolations("/**\n * write // c8 ignore next and nothing happens\n */\n"), []);
});

test("does not flag an unrelated comment that merely says ignore", () => {
    assert.deepEqual(findViolations("// ignore the next line, it is fine\n"), []);
});

test("honours the opt-out marker", () => {
    const v = findViolations(`// c8 ignore next -- ${IGNORE_MARKER} - kept as prose\n`);
    assert.equal(v.length, 1);
    assert.equal(v[0].ignored, true);
});

// ── the fix ─────────────────────────────────────────────────────────────────────

test("rewrites the line form to the block form", () => {
    const { text, fixed } = fixText("// c8 ignore next\nif (never) { boom(); }\n");
    assert.equal(fixed, 1);
    assert.equal(text, "/* c8 ignore next */\nif (never) { boom(); }\n");
});

test("rewrites a trailing hint in place", () => {
    const { text } = fixText("const x = compute(); // c8 ignore next\n");
    assert.equal(text, "const x = compute(); /* c8 ignore next */\n");
});

test("rewrites several hints in one file without shifting offsets", () => {
    const { text, fixed } = fixText("// c8 ignore start\na();\n// c8 ignore stop\n");
    assert.equal(fixed, 2);
    assert.equal(text, "/* c8 ignore start */\na();\n/* c8 ignore stop */\n");
});

test("preserves indentation", () => {
    const { text } = fixText("function f() {\n    // c8 ignore next\n    return 1;\n}\n");
    assert.equal(text, "function f() {\n    /* c8 ignore next */\n    return 1;\n}\n");
});

test("leaves the string form untouched", () => {
    const before = 'const doc = "// c8 ignore next";\n';
    assert.equal(fixText(before).text, before);
});

test("refuses a hint that already contains a comment terminator", () => {
    const before = "// c8 ignore next */ odd\n";
    const v = findViolations(before);
    assert.equal(v[0].fixable, false);
    assert.equal(fixText(before).text, before);
});

test("the fix is idempotent", () => {
    const once = fixText("// c8 ignore next\na();\n").text;
    assert.equal(fixText(once).fixed, 0);
});

// ── a `next` must cover its whole statement ─────────────────────────────────────
//
// c8 reads hints by line: `next` excludes the hint's line and one more, so before a
// multi-line statement it excludes only the first line and the rest is still counted.

test("wraps a multi-line if block in start/stop", () => {
    const before = "function f(x) {\n    /* c8 ignore next */\n    if (!x) {\n        throw new Error(\"no\");\n    }\n    return x;\n}\n";
    const v = findViolations(before);
    assert.equal(v.length, 1);
    assert.equal(v[0].line, 2);
    assert.match(v[0].reason, /spans 3 lines/);
    assert.equal(
        fixText(before).text,
        "function f(x) {\n    /* c8 ignore start */\n    if (!x) {\n        throw new Error(\"no\");\n    }\n    /* c8 ignore stop */\n    return x;\n}\n"
    );
});

test("leaves a single-line statement alone", () => {
    const before = "function f(x) {\n    /* c8 ignore next */\n    doDebug && debugLog(x);\n}\n";
    assert.deepEqual(findViolations(before), []);
    assert.equal(fixText(before).text, before);
});

test("wraps a statement continued on the next line", () => {
    const before = "/* c8 ignore next */\ndoDebug &&\n    debugLog(x);\nf();\n";
    assert.equal(fixText(before).text, "/* c8 ignore start */\ndoDebug &&\n    debugLog(x);\n/* c8 ignore stop */\nf();\n");
});

test("accepts next <n> that covers the statement exactly", () => {
    assert.deepEqual(findViolations("/* c8 ignore next 3 */\nif (x) {\n    f();\n}\ng();\n"), []);
});

test("rewrites next <n> that does not match the statement", () => {
    const before = "/* c8 ignore next 6 */\nif (x) {\n    f();\n}\ng();\nh();\ni();\n";
    const v = findViolations(before);
    assert.equal(v.length, 1);
    assert.match(v[0].reason, /ignores 6 line/);
    assert.equal(fixText(before).text, "/* c8 ignore start */\nif (x) {\n    f();\n}\n/* c8 ignore stop */\ng();\nh();\ni();\n");
});

test("keeps the reason when it turns next into start", () => {
    const before = "/* c8 ignore next: never */\nif (x) {\n    f();\n}\n";
    assert.equal(fixText(before).text, "/* c8 ignore start: never */\nif (x) {\n    f();\n}\n/* c8 ignore stop */\n");
});

test("reports a hint followed by a comment as unfixable", () => {
    const before = "/* c8 ignore next */\n// a remark\nif (x) {\n    f();\n}\n";
    const v = findViolations(before);
    assert.equal(v.length, 1);
    assert.match(v[0].reason, /ignores nothing/);
    assert.equal(v[0].fixable, false);
    assert.equal(fixText(before).text, before);
});

test("wraps the else clause a hint inside the previous block marks", () => {
    const before = "if (x) {\n    f();\n    /* c8 ignore next */\n} else {\n    g();\n    h();\n}\ni();\n";
    assert.equal(
        fixText(before).text,
        "if (x) {\n    f();\n    /* c8 ignore start */\n} else {\n    g();\n    h();\n}\n/* c8 ignore stop */\ni();\n"
    );
});

// Before an if/else, only the unlikely branch should be excluded, and that can be either
// one: a per-site choice --fix cannot make.

test("reports a hint before an if/else as needing a per-branch choice", () => {
    const before = "/* c8 ignore next */\nif (!x) {\n    throw new Error();\n} else {\n    return f(x);\n}\n";
    const v = findViolations(before);
    assert.equal(v.length, 1);
    assert.equal(v[0].fixable, false);
    assert.equal(v[0].reason, IF_ELSE_REASON);
    assert.match(v[0].reason, /unlikely branch/);
    assert.equal(fixText(before).text, before);
});

test("reports a hint before an else-if chain the same way", () => {
    const before = "/* c8 ignore next */\nif (a) {\n    f();\n} else if (b) {\n    g();\n}\n";
    assert.equal(findViolations(before)[0].fixable, false);
});

test("accepts a hint before a one-line if/else", () => {
    assert.deepEqual(findViolations("/* c8 ignore next */\nif (a) f(); else g();\n"), []);
});

test("still wraps a whole if without else", () => {
    const before = "/* c8 ignore next */\nif (a) {\n    f();\n}\ng();\n";
    assert.equal(fixText(before).text, "/* c8 ignore start */\nif (a) {\n    f();\n}\n/* c8 ignore stop */\ng();\n");
});

test("accepts start/stop already placed around one branch of an if/else", () => {
    const ifBranch = "/* c8 ignore start */\nif (!x) {\n    throw new Error();\n    /* c8 ignore stop */\n} else {\n    f(x);\n}\n";
    assert.deepEqual(findViolations(ifBranch), []);
    assert.equal(fixText(ifBranch).text, ifBranch);
    const elseBranch = "if (x) {\n    f(x);\n} else {\n    /* c8 ignore start */\n    throw new Error();\n    /* c8 ignore stop */\n}\n";
    assert.deepEqual(findViolations(elseBranch), []);
    assert.equal(fixText(elseBranch).text, elseBranch);
});

test("wraps the catch clause a hint inside the try block marks", () => {
    const before = "try {\n    f();\n    /* c8 ignore next */\n} catch (err) {\n    g(err);\n}\n";
    assert.equal(fixText(before).text, "try {\n    f();\n    /* c8 ignore start */\n} catch (err) {\n    g(err);\n}\n/* c8 ignore stop */\n");
});

test("reports an else clause whose block is followed by another clause as unfixable", () => {
    const before = "if (x) {\n    f();\n    /* c8 ignore next */\n} else if (y) {\n    g();\n} else {\n    h();\n}\n";
    const v = findViolations(before);
    assert.equal(v.length, 1);
    assert.equal(v[0].fixable, false);
    assert.equal(fixText(before).text, before);
});

test("wraps a method and a function declaration", () => {
    const cls = "class A {\n    /* c8 ignore next */\n    m() {\n        return 1;\n    }\n}\n";
    assert.equal(fixText(cls).text, "class A {\n    /* c8 ignore start */\n    m() {\n        return 1;\n    }\n    /* c8 ignore stop */\n}\n");
    const fn = "/* c8 ignore next */\nexport function f() {\n    return 1;\n}\n";
    assert.equal(fixText(fn).text, "/* c8 ignore start */\nexport function f() {\n    return 1;\n}\n/* c8 ignore stop */\n");
});

test("wraps a switch clause up to the next one", () => {
    const before = "switch (x) {\n    /* c8 ignore next */\n    case 1:\n        f();\n        break;\n    case 2:\n        g();\n}\n";
    assert.equal(
        fixText(before).text,
        "switch (x) {\n    /* c8 ignore start */\n    case 1:\n        f();\n        break;\n    /* c8 ignore stop */\n    case 2:\n        g();\n}\n"
    );
});

test("leaves a trailing hint after code alone", () => {
    const before = "const a = x || /* c8 ignore next */ [];\nif (y) {\n    f();\n}\n";
    assert.deepEqual(findViolations(before), []);
    assert.equal(fixText(before).text, before);
});

test("leaves a hint inside a start/stop region alone", () => {
    const before = "/* c8 ignore start */\n/* c8 ignore next */\nif (x) {\n    f();\n}\n/* c8 ignore stop */\n";
    assert.deepEqual(findViolations(before), []);
});

test("wraps nested hints once, the outer one", () => {
    const before = "/* c8 ignore next */\nif (x) {\n    /* c8 ignore next */\n    if (y) {\n        f();\n    }\n}\n";
    assert.equal(
        fixText(before).text,
        "/* c8 ignore start */\nif (x) {\n    /* c8 ignore next */\n    if (y) {\n        f();\n    }\n}\n/* c8 ignore stop */\n"
    );
});

test("keeps CRLF line endings", () => {
    const before = "/* c8 ignore next */\r\nif (x) {\r\n    f();\r\n}\r\ng();\r\n";
    assert.equal(fixText(before).text, "/* c8 ignore start */\r\nif (x) {\r\n    f();\r\n}\r\n/* c8 ignore stop */\r\ng();\r\n");
});

test("converts a line comment, then wraps its statement", () => {
    const before = "// c8 ignore next\nif (x) {\n    f();\n}\n";
    assert.equal(fixText(before).text, "/* c8 ignore start */\nif (x) {\n    f();\n}\n/* c8 ignore stop */\n");
});

test("the span fix is idempotent", () => {
    const once = fixText("// c8 ignore next\nif (x) {\n    f();\n}\n/* c8 ignore next */\n} else {\n").text;
    assert.equal(fixText(once).text, once);
    const twice = fixText("if (x) {\n    /* c8 ignore next */\n} else {\n    g();\n}\n").text;
    assert.equal(fixText(twice).text, twice);
    assert.equal(fixText(twice).fixed, 0);
});

// ── spellings c8 does not match ─────────────────────────────────────────────────

test("flags and fixes a block hint spaced differently from what c8 matches", () => {
    for (const before of ["/*c8 ignore next*/\nf();\n", "/* c8  ignore next */\nf();\n", "/** c8 ignore next */\nf();\n"]) {
        const v = findViolations(before);
        assert.equal(v.length, 1, before);
        assert.match(v[0].reason, /spelled exactly/);
        assert.equal(fixText(before).text, "/* c8 ignore next */\nf();\n");
    }
    assert.equal(fixText("/* c8 ignore next  3 */\nif (x) {\n    f();\n}\n").text, "/* c8 ignore next 3 */\nif (x) {\n    f();\n}\n");
});

test("converts istanbul ignore next to the c8 form", () => {
    assert.equal(fixText("// istanbul ignore next\nf();\n").text, "/* c8 ignore next */\nf();\n");
    assert.equal(fixText("/* istanbul ignore next: why */\nf();\n").text, "/* c8 ignore next: why */\nf();\n");
    assert.equal(findViolations("/* istanbul ignore next */\nf();\n")[0].reason, "c8 does not read istanbul hints");
    assert.deepEqual(findViolations("/* istanbul ignore else */\nif (x) f();\n"), []);
});

test("honours the opt-out marker on a too-short hint", () => {
    const before = `/* c8 ignore next */ // ${IGNORE_MARKER} - why\nif (x) {\n    f();\n}\n`;
    const v = findViolations(before);
    assert.equal(v.length, 1);
    assert.equal(v[0].ignored, true);
    assert.equal(fixText(before).text, before);
});

// ── end to end ──────────────────────────────────────────────────────────────────

test("analyze reports, and --fix clears, a tree", () => {
    withTree(
        {
            "package.json": JSON.stringify({ name: "w" }),
            "packages/pkg/package.json": JSON.stringify({ name: "pkg", type: "module", files: ["source"] }),
            "packages/pkg/source/a.ts": "// c8 ignore next\nexport const a = 1;\n"
        },
        (root) => {
            const before = analyze({ repoRoot: root });
            assert.equal(before.findings.length, 1);
            assert.equal(exitCode(before), 1);
            assert.match(formatReport(before), /single-line block comment/);

            const after = analyze({ repoRoot: root, write: true });
            assert.equal(after.fixedCount, 1);
            assert.equal(after.findings.length, 0);
            assert.equal(exitCode(after), 0);
            assert.match(fs.readFileSync(path.join(root, "packages/pkg/source/a.ts"), "utf8"), /\/\* c8 ignore next \*\//);
        }
    );
});

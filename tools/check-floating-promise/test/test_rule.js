/**
 * Tests for the check-floating-promise rule.
 *
 * Run: node test/test_rule.js
 */
import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { analyze, exitCode, findViolations, formatReport } from "../src/rule.js";

const find = (text) => findViolations(text, "t.ts").filter((v) => !v.ignored);
const kinds = (text) => find(text).map((v) => v.kind);

function withTree(files, fn) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "check-floating-promise-"));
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

// ── category A ──
test("A: a then chain used as a statement", () => {
    assert.deepStrictEqual(kinds("function f(){ p.then((x) => x); }"), ["A"]);
    assert.equal(find("function f(){\n  p.then((x) => x);\n}")[0].line, 2);
});
test("A: finally alone, and a long chain, and void", () => {
    assert.deepStrictEqual(kinds("function f(){ p.finally(() => 1); }"), ["A"]);
    assert.deepStrictEqual(kinds("function f(){ g().then(a).then(b).finally(c); }"), ["A"]);
    assert.deepStrictEqual(kinds("function f(){ void p.then(a); }"), ["A"]);
});
test("A: a then with a single callback after a two-argument then is still a hit", () => {
    assert.deepStrictEqual(kinds("function f(){ p.then(a, b).then(c); }"), ["A"]);
});
test("not A: .catch anywhere in the chain", () => {
    assert.deepStrictEqual(kinds("function f(){ p.then(a).catch(e); }"), []);
    assert.deepStrictEqual(kinds("function f(){ p.catch(e).then(a); }"), []);
    assert.deepStrictEqual(kinds("function f(){ p.then(a).catch(e).finally(c); }"), []);
});
test("not A: then with two arguments", () => {
    assert.deepStrictEqual(kinds("function f(){ p.then(a, b); }"), []);
});
test("not A: returned, awaited, assigned, passed as an argument", () => {
    assert.deepStrictEqual(kinds("function f(){ return p.then(a); }"), []);
    assert.deepStrictEqual(kinds("async function f(){ await p.then(a); }"), []);
    assert.deepStrictEqual(kinds("function f(){ const x = p.then(a); }"), []);
    assert.deepStrictEqual(kinds("function f(){ let x; x = p.then(a); }"), []);
    assert.deepStrictEqual(kinds("function f(){ g(p.then(a)); }"), []);
    assert.deepStrictEqual(kinds("const f = () => p.then(a);"), []);
    assert.deepStrictEqual(kinds("const f = () => { return p.then(a); };"), []);
});
test("not A: text in a string or a comment", () => {
    assert.deepStrictEqual(kinds('const s = "p.then(a);"; // p.then(a);'), []);
});

// ── category B ──
test("B: a call to an async function of the file", () => {
    assert.deepStrictEqual(kinds("async function g(){}\nfunction f(){ g(); }"), ["B"]);
    assert.deepStrictEqual(kinds("const g = async () => 1;\nfunction f(){ g(); }"), ["B"]);
});
test("B: a function declared to return a Promise", () => {
    assert.deepStrictEqual(kinds("function g(): Promise<void> { return h(); }\nfunction f(){ g(); }"), ["B"]);
});
test("not B: overloads with a union-return implementation (dual callback/promise API)", () => {
    const src = `class A {
        m(cb: () => void): void;
        m(): Promise<number>;
        m(...args: any[]): Promise<number> | undefined { return undefined; }
        n() { this.m(() => {}); }
    }`;
    assert.deepStrictEqual(kinds(src), []);
    assert.deepStrictEqual(kinds("class A { m(): Promise<void> | void { } n() { this.m(); } }"), []);
});
test("B: overloads with an async implementation", () => {
    const src = `class A {
        m(cb: () => void): void;
        m(): Promise<number>;
        async m(...args: any[]): Promise<any> { return 1; }
        n() { this.m(() => {}); }
    }`;
    assert.deepStrictEqual(kinds(src), ["B"]);
});
test("B: this.method of the enclosing class", () => {
    assert.deepStrictEqual(kinds("class A { async m() {} n() { this.m(); } }"), ["B"]);
    assert.deepStrictEqual(kinds("class A { m(): Promise<number> { return x; } n() { this.m(); } }"), ["B"]);
});
test("B-void: void on a discarded async call is counted apart", () => {
    assert.deepStrictEqual(kinds("async function g(){}\nfunction f(){ void g(); }"), ["B-void"]);
});
test("not B: awaited, returned, assigned, argument, sync function, unknown function", () => {
    const decl = "async function g(){}\nfunction s(){}\n";
    assert.deepStrictEqual(kinds(`${decl}async function f(){ await g(); }`), []);
    assert.deepStrictEqual(kinds(`${decl}function f(){ return g(); }`), []);
    assert.deepStrictEqual(kinds(`${decl}function f(){ const x = g(); }`), []);
    assert.deepStrictEqual(kinds(`${decl}function f(){ h(g()); }`), []);
    assert.deepStrictEqual(kinds(`${decl}function f(){ s(); }`), []);
    assert.deepStrictEqual(kinds(`${decl}function f(){ other(); }`), []);
    assert.deepStrictEqual(kinds("class A { m() {} n() { this.m(); } }"), []);
});
test("B: an async call with a catch is not B (it is a chain with a handler)", () => {
    assert.deepStrictEqual(kinds("async function g(){}\nfunction f(){ g().catch(e); }"), []);
});

// ── escape comment ──
test("escape: a comment with a reason on the line before suppresses the hit", () => {
    const src = "function f(){\n  // floating-promise-ok: the callback reports it\n  p.then(a);\n}";
    assert.deepStrictEqual(kinds(src), []);
    assert.equal(findViolations(src, "t.ts").filter((v) => v.ignored).length, 1);
});
test("escape: a comment two lines above does not suppress", () => {
    assert.deepStrictEqual(kinds("function f(){\n  // floating-promise-ok: why\n\n  p.then(a);\n}"), ["A"]);
});
test("escape: an empty reason is an error", () => {
    const src = "function f(){\n  // floating-promise-ok:\n  p.then(a);\n}";
    assert.deepStrictEqual(kinds(src), ["E", "A"]);
    assert.deepStrictEqual(kinds("// floating-promise-ok\nfunction f(){}"), ["E"]);
});

// ── tree ──
test("analyze: reports, skips generated and test files, and sets the exit code", () => {
    withTree(
        {
            "packages/p1/package.json": JSON.stringify({ name: "p1" }),
            "packages/p1/source/a.ts": "function f(){ p.then(a); }\n",
            "packages/p1/source/_generated_x.ts": "function f(){ p.then(a); }\n",
            "packages/p1/source/b.d.ts": "declare const x: 1;\n",
            "packages/p1/test/c.ts": "function f(){ p.then(a); }\n"
        },
        (root) => {
            const r = analyze({ repoRoot: root });
            assert.equal(r.findings.length, 1);
            assert.equal(r.generatedSkipped, 1);
            assert.equal(exitCode(r), 1);
            assert.match(formatReport(r), /\[A\]/);
        }
    );
});
test("analyze: B-void alone fails the check", () => {
    withTree(
        {
            "packages/p1/package.json": JSON.stringify({ name: "p1" }),
            "packages/p1/source/a.ts": "async function g(){}\nfunction f(){ void g(); }\n"
        },
        (root) => {
            const r = analyze({ repoRoot: root });
            assert.equal(r.findings.length, 1);
            assert.equal(exitCode(r), 1);
        }
    );
});

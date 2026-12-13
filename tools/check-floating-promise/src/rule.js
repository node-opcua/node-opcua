/**
 * rule - a promise whose rejection nobody handles.
 *
 * Category A: an expression statement that is a `.then()` / `.finally()` chain with no
 * `.catch()` and whose last `.then` has no rejection callback. A rejection ends as an
 * unhandled rejection, which terminates a Node process by default.
 *
 * Category B: an expression statement that calls a function of the same file declared `async`
 * or declared to return `Promise<...>`, and drops the result. Resolution is by name in the
 * same file, with no type checker.
 *
 * Parser-based: the TypeScript parser tells a call from a string or a comment.
 */

import fs from "node:fs";
import path from "node:path";
// the classic compiler API, which TypeScript 7 no longer exposes: an aliased 5.x copy
import ts from "typescript-5";
import { SOURCE_ROOTS, shippedDirsOf } from "../../shared/shipped_dirs.mjs";

export { SOURCE_ROOTS };

/** opt out on the line before a statement: `// floating-promise-ok: reason` */
export const IGNORE_MARKER = "floating-promise-ok";

export const SOURCE_DIRS = ["source", "src"];

const SKIP_DIRS = new Set(["node_modules", "dist", "dist-esm", "coverage", "build", "test", "tests", "__tests__"]);
const MARKER = new RegExp(`^//\\s*${IGNORE_MARKER}\\b\\s*:?\\s*(.*)$`);

const unwrap = (e) => {
    let n = e;
    while (n && (ts.isParenthesizedExpression(n) || ts.isNonNullExpression(n) || ts.isAsExpression(n))) {
        n = n.expression;
    }
    return n;
};

/** the chain of method calls ending the expression: [{name, argc}], outermost first */
function chainOf(call) {
    const out = [];
    let n = call;
    while (n) {
        n = unwrap(n);
        if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(unwrap(n.expression))) {
            const pa = unwrap(n.expression);
            out.push({ name: pa.name.text, argc: n.arguments.length });
            n = pa.expression;
        } else if (ts.isCallExpression(n)) {
            n = n.expression;
        } else if (ts.isPropertyAccessExpression(n) || ts.isElementAccessExpression(n)) {
            n = n.expression;
        } else {
            break;
        }
    }
    return out;
}

function isPromiseType(typeNode) {
    if (!typeNode) return false;
    if (ts.isTypeReferenceNode(typeNode)) {
        const n = typeNode.typeName;
        const name = ts.isIdentifier(n) ? n.text : n.right.text;
        return name === "Promise" || name === "PromiseLike";
    }
    return false;
}

const hasAsync = (node) => !!node.modifiers?.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword);

/** is this declaration an async function or one declared to return a Promise */
function declaresPromise(node) {
    // the implementation only: an overload signature has no body, and a signature that says
    // `Promise<X> | undefined` describes a dual (callback or promise) API, not a promise
    if (ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node)) {
        return !!node.body && (hasAsync(node) || isPromiseType(node.type));
    }
    if (ts.isVariableDeclaration(node) || ts.isPropertyDeclaration(node)) {
        const init = node.initializer && unwrap(node.initializer);
        if (init && (ts.isArrowFunction(init) || ts.isFunctionExpression(init))) {
            return hasAsync(init) || isPromiseType(init.type) || isPromiseType(node.type);
        }
        return false;
    }
    return false;
}

/** name -> declarations of the file, and per class: name -> declarations */
function indexDeclarations(sf) {
    const fileLevel = new Map();
    const perClass = new Map();
    const add = (map, name, node) => {
        if (!map.has(name)) map.set(name, []);
        map.get(name).push(node);
    };
    const visit = (node) => {
        if (ts.isFunctionDeclaration(node) && node.name) add(fileLevel, node.name.text, node);
        if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)) add(fileLevel, node.name.text, node);
        if (ts.isClassDeclaration(node) || ts.isClassExpression(node) || ts.isInterfaceDeclaration(node)) {
            const m = new Map();
            for (const member of node.members) {
                if (member.name && (ts.isIdentifier(member.name) || ts.isPrivateIdentifier(member.name))) {
                    add(m, member.name.text, member);
                }
            }
            perClass.set(node, m);
        }
        ts.forEachChild(node, visit);
    };
    visit(sf);
    return { fileLevel, perClass };
}

const enclosingClass = (node) => {
    for (let n = node.parent; n; n = n.parent) {
        if (ts.isClassDeclaration(n) || ts.isClassExpression(n)) return n;
    }
    return undefined;
};

/** the called name when the callee is `name(...)` or `this.name(...)`, with its candidate declarations */
function resolveCallee(call, index) {
    const callee = unwrap(call.expression);
    if (ts.isIdentifier(callee)) {
        return index.fileLevel.get(callee.text) ?? [];
    }
    if (ts.isPropertyAccessExpression(callee) && callee.expression.kind === ts.SyntaxKind.ThisKeyword) {
        const cls = enclosingClass(call);
        return (cls && index.perClass.get(cls)?.get(callee.name.text)) ?? [];
    }
    return [];
}

const snippetOf = (text) => text.replace(/\s+/g, " ").trim().slice(0, 100);

/**
 * Violations of one file as {line, kind, snippet, ignored, error}. `kind` is "A", "B", "B-void"
 * or "E" for an escape comment with no reason.
 */
export function findViolations(text, filePath = "file.ts") {
    const sf = ts.createSourceFile(filePath, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
    const lines = text.split(/\r?\n/);
    const out = [];

    // escape comments, by line
    const escapes = new Map();
    lines.forEach((l, i) => {
        const m = MARKER.exec(l.trim());
        if (!m) return;
        const reason = m[1].replace(/\*\/$/, "").trim();
        escapes.set(i, reason);
        if (!reason) {
            out.push({ line: i + 1, kind: "E", snippet: `${IGNORE_MARKER} needs a reason`, ignored: false });
        }
    });

    const index = indexDeclarations(sf);

    const visit = (node) => {
        if (ts.isExpressionStatement(node)) {
            let expr = unwrap(node.expression);
            let voided = false;
            if (ts.isVoidExpression(expr)) {
                voided = true;
                expr = unwrap(expr.expression);
            }
            if (ts.isCallExpression(expr)) {
                let kind;
                const chain = chainOf(expr);
                const chained = chain.some((c) => c.name === "then" || c.name === "finally");
                if (chained) {
                    const lastThen = chain.find((c) => c.name === "then");
                    const hasCatch = chain.some((c) => c.name === "catch");
                    if (!hasCatch && !(lastThen && lastThen.argc >= 2)) kind = "A";
                } else {
                    const decls = resolveCallee(expr, index);
                    if (decls.some(declaresPromise)) kind = voided ? "B-void" : "B";
                }
                if (kind) {
                    const start = node.getStart(sf);
                    const line = sf.getLineAndCharacterOfPosition(start).line;
                    const reason = escapes.get(line - 1);
                    out.push({
                        line: line + 1,
                        kind,
                        snippet: snippetOf(text.slice(start, node.end)),
                        ignored: reason !== undefined && reason !== ""
                    });
                }
            }
        }
        ts.forEachChild(node, visit);
    };
    visit(sf);
    return out.sort((a, b) => a.line - b.line);
}

function walk(dir, out, counters) {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
            if (!SKIP_DIRS.has(entry.name)) walk(full, out, counters);
        } else if (/\.ts$/.test(entry.name) && !entry.name.endsWith(".d.ts")) {
            if (entry.name.includes("_generated_")) counters.generated++;
            else out.push(full);
        }
    }
}

export function findSourceFiles(repoRoot, packageFilter, counters = { generated: 0 }) {
    const files = [];
    for (const root of SOURCE_ROOTS) {
        const rootDir = path.join(repoRoot, root);
        if (!fs.existsSync(rootDir)) continue;
        for (const pkg of fs.readdirSync(rootDir, { withFileTypes: true })) {
            if (!pkg.isDirectory() || (packageFilter && pkg.name !== packageFilter)) continue;
            const pkgDir = path.join(rootDir, pkg.name);
            for (const dir of new Set(shippedDirsOf(pkgDir, SOURCE_DIRS))) {
                walk(path.join(pkgDir, dir), files, counters);
            }
        }
    }
    return files;
}

export function analyze({ repoRoot = ".", packageFilter } = {}) {
    const counters = { generated: 0 };
    const files = findSourceFiles(repoRoot, packageFilter, counters);
    const findings = [];
    let exempt = 0;
    for (const file of files) {
        const text = fs.readFileSync(file, "utf8");
        if (!/\.then\b|\.finally\b|async|Promise|floating-promise-ok/.test(text)) continue;
        for (const v of findViolations(text, file)) {
            if (v.ignored) exempt++;
            else findings.push({ file: file.replace(/\\/g, "/"), ...v });
        }
    }
    return { scanned: files.length, generatedSkipped: counters.generated, findings, exempt };
}

/** B-void fails too: a `void` does not handle a rejection */
export function exitCode(result) {
    return result.findings.length > 0 ? 1 : 0;
}

export function formatReport(result) {
    const lines = [];
    const count = (k) => result.findings.filter((f) => f.kind === k).length;
    for (const f of result.findings) {
        lines.push(`${f.file}:${f.line}  [${f.kind}]  ${f.snippet}`);
    }
    if (lines.length) lines.push("");
    lines.push(
        `check-floating-promise: scanned ${result.scanned} files (${result.generatedSkipped} generated skipped), ` +
            `A=${count("A")} B=${count("B")} B-void=${count("B-void")} errors=${count("E")}, ${result.exempt} exempt`
    );
    if (exitCode(result) !== 0) {
        lines.push(`  handle the rejection, or add "// ${IGNORE_MARKER}: <reason>" on the line before the statement`);
    }
    return lines.join("\n");
}

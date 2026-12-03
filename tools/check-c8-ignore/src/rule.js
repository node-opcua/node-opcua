/**
 * rule - a coverage ignore hint c8 does not read, or reads shorter than it was meant.
 *
 * c8 recognises the hint only in block-comment form. Its parser (v8-to-istanbul) looks for
 * `/* c8 ignore ... *\/`; a `// c8 ignore next` is just a comment, and the line it was meant
 * to exclude is counted as uncovered like any other.
 *
 * Demonstrated on a three-function fixture where none of the functions is called: the one
 * preceded by the line-comment form is reported uncovered alongside the one with no hint at
 * all, while the block-comment form is excluded. The repository had 963 of the inert spelling
 * across 149 files against 476 working ones, so most of the lines someone had deliberately
 * marked as not-to-count were being counted.
 *
 * The second half is the span rule (below): c8 reads a hint by line, so a `next` before a
 * statement that spans several lines excludes its first line only.
 *
 * Parser-based, not regex-based: `// c8 ignore` is distinctive, but a bare text substitution
 * would also rewrite it inside a string or a template literal, and this repository documents
 * the convention in its own tooling. The TypeScript parser tells a comment from a string.
 */

import fs from "node:fs";
import path from "node:path";
// the classic compiler API, which TypeScript 7 no longer exposes: an aliased 5.x copy
import ts from "typescript-5";
import { shippedDirsOf, SOURCE_ROOTS } from "../../shared/shipped_dirs.mjs";
import { TEST_DIRS } from "../../shared/test_dirs.mjs";

export { SOURCE_ROOTS, TEST_DIRS };

/** opt out on one line, with a reason: `// check-c8-ignore: ok - why` */
export const IGNORE_MARKER = "check-c8-ignore: ok";

/** the conventional layout, used only when a package does not say what it publishes */
export const SOURCE_DIRS = ["source", "src"];

/** which directories to scan, mirroring check-cjs-globals */
export const SCOPES = {
    source: { shipped: true, extra: [] },
    tests: { shipped: false, extra: [...TEST_DIRS] },
    all: { shipped: true, extra: [...TEST_DIRS] }
};

const SKIP_DIRS = new Set(["node_modules", "dist", "dist-esm", "coverage", "build"]);

/**
 * A comment that means to be a coverage hint: `c8 ignore ...`, or the same under its older
 * `v8 ignore` name, which c8 still reads.
 */
const HINT = /^(c8|v8)\s+ignore\b\s*(.*)$/;

/**
 * The directives c8 acts on: `next`, `next <count>`, `start`, `stop`. Checked against a
 * fixture in which every spelling guards an uncalled function: `/* c8 ignore *\/` with no
 * directive and `/* c8 ignore end *\/` are both silently inert, the second because the
 * region terminator is spelled `stop`. A directive may carry a trailing reason
 * (`next: why`, `next -- why`, `next 1 : why` all work), so this matches a prefix.
 */
const DIRECTIVE = /^(next(\s+\d+)?|start|stop)\b/;

/** `end` is the one wrong directive with an unambiguous intent, so the only one --fix repairs */
const DIRECTIVE_REPAIR = new Map([["end", "stop"]]);

/** the script kind a file name implies, so a .tsx or .jsx file parses its markup */
function scriptKindOf(filePath) {
    const ext = path.extname(filePath).toLowerCase();
    switch (ext) {
        case ".tsx":
            return ts.ScriptKind.TSX;
        case ".jsx":
            return ts.ScriptKind.JSX;
        case ".js":
        case ".mjs":
        case ".cjs":
            return ts.ScriptKind.JS;
        default:
            return ts.ScriptKind.TS;
    }
}

/**
 * Parse `text` once, for the comment walk and for the span rule below. Parent pointers are
 * set, because the span rule walks from a node up to its enclosing list.
 */
export function parse(text, filePath = "file.ts") {
    return ts.createSourceFile(filePath, text, ts.ScriptTarget.Latest, /* setParentNodes */ true, scriptKindOf(filePath));
}

/** every token of `sf`, end-of-file included, in source order */
function tokensOf(sf) {
    const out = [];
    const visit = (node) => {
        // JSDoc nodes overlay comment text; the comment itself is found as trivia of a real token
        if (node.kind >= ts.SyntaxKind.FirstJSDocNode && node.kind <= ts.SyntaxKind.LastJSDocNode) {
            return;
        }
        const children = node.getChildren(sf);
        if (children.length === 0) {
            out.push(node);
            return;
        }
        for (const child of children) {
            visit(child);
        }
    };
    visit(sf);
    return out;
}

/**
 * Every comment in `text` that could be a hint, as {start, end, block, text, body}: the
 * single-line ones, and the block ones that do not span lines. `body` is the text inside
 * the comment markers, trimmed.
 *
 * Found by a real parse rather than the raw scanner: the scanner alone cannot tell the `}`
 * that closes a `${...}` substitution from a brace, so the next backtick opened a template
 * that swallowed the rest of the file, and every hint after the first substitution was
 * missed. The parser rescans those tokens; the comments are then the leading and trailing
 * trivia of the tokens it produced.
 */
export function lineComments(text, filePath = "file.ts", sf = parse(text, filePath)) {
    const tokens = tokensOf(sf);
    // the text of a JSX element is not code: a `//` there is shown to the user, not a comment
    const jsxText = tokens.filter((t) => t.kind === ts.SyntaxKind.JsxText).map((t) => [t.pos, t.end]);
    const inJsxText = (pos) => jsxText.some(([s, e]) => pos >= s && pos < e);
    const ranges = new Map();
    for (const token of tokens) {
        if (token.kind === ts.SyntaxKind.JsxText) {
            continue;
        }
        for (const r of [
            ...(ts.getLeadingCommentRanges(text, token.pos) ?? []),
            ...(ts.getTrailingCommentRanges(text, token.end) ?? [])
        ]) {
            if (!ranges.has(r.pos) && !inJsxText(r.pos)) {
                ranges.set(r.pos, r);
            }
        }
    }
    const out = [];
    for (const r of [...ranges.values()].sort((a, b) => a.pos - b.pos)) {
        const single = r.kind === ts.SyntaxKind.SingleLineCommentTrivia;
        const raw = text.slice(r.pos, r.end);
        // a /** ... */ block spanning lines is prose, not a hint: only a single-line
        // block comment can be one, and that is the only shape c8 itself reads
        if (single || !raw.includes("\n")) {
            const body = single ? raw.replace(/^\/\/\s*/, "") : raw.replace(/^\/\*+\s*/, "").replace(/\s*\*\/$/, "");
            out.push({ start: r.pos, end: r.end, block: !single, text: raw, body: body.trimEnd() });
        }
    }
    return out;
}

/**
 * istanbul's spelling. istanbul reads `ignore next` from the syntax tree and skips the whole
 * next statement; c8 reads neither the spelling nor the tree, so the hint is inert. Only
 * `next` has a c8 equivalent; `ignore else` and `ignore if` are left alone.
 */
const ISTANBUL_NEXT = /^istanbul\s+ignore\s+next\b\s*(.*)$/;

/**
 * The hint a comment carries, or undefined: {tool, directive, valid, repair, istanbul, canonical}.
 * `canonical` is the single-line block comment c8 reads for it, with the directive repaired
 * and the count after `next` separated by exactly one space.
 */
function hintOf(comment) {
    let tool;
    let directive;
    let istanbul = false;
    const ist = ISTANBUL_NEXT.exec(comment.body);
    if (ist) {
        tool = "c8";
        istanbul = true;
        directive = `next${ist[1] && !ist[1].startsWith(":") ? " " : ""}${ist[1]}`;
    } else {
        const m = HINT.exec(comment.body);
        if (!m) {
            return undefined;
        }
        tool = m[1];
        directive = m[2].trim();
    }
    const repair = DIRECTIVE_REPAIR.get(directive);
    const fixedDirective = (repair ?? directive).replace(/^next\s+(\d+)/, "next $1");
    return {
        tool,
        directive,
        valid: DIRECTIVE.test(directive),
        repair,
        istanbul,
        canonical: `/* ${tool} ignore ${fixedDirective} */`
    };
}

/**
 * v8-to-istanbul matches `/\* c8 ignore next` and `/\* c8 ignore next (\d+)` literally: one
 * space after `/*`, one between the words, one before the count. `/*c8 ignore next*\/`,
 * `/** c8 ignore next *\/` and `/* c8  ignore next *\/` are ordinary comments to it, and
 * `next  3` with two spaces is read as a plain `next`.
 */
function isExactSpelling(comment, hint) {
    return comment.block && comment.text.startsWith(hint.canonical.replace(/ \*\/$/, ""));
}

/** why a hint needs rewriting before c8 can read it, or undefined when it already can */
function rewriteReason(comment, hint) {
    if (!hint.valid) {
        return `"${hint.directive || "(no directive)"}" is not one of next, next <n>, start, stop`;
    }
    if (hint.istanbul) {
        return "c8 does not read istanbul hints";
    }
    if (!comment.block) {
        return "a line comment is not read by c8";
    }
    if (!isExactSpelling(comment, hint)) {
        return `c8 reads the hint only spelled exactly ${hint.canonical.replace(/ \*\/$/, "")}`;
    }
    return undefined;
}

const lineOf = (text, index) => text.slice(0, index).split(/\r?\n/).length;

/** the hints that need rewriting, as {comment, hint, reason, fixable} */
function rewriteTargets(text, filePath, sf) {
    const out = [];
    for (const comment of lineComments(text, filePath, sf)) {
        const hint = hintOf(comment);
        if (!hint) {
            continue;
        }
        const reason = rewriteReason(comment, hint);
        if (reason === undefined) {
            continue;
        }
        // a hint whose text already holds a comment terminator cannot become a block comment
        const fixable = (hint.valid || hint.repair !== undefined) && !comment.body.includes("*/");
        out.push({ comment, hint, reason, fixable });
    }
    return out;
}

// ── the span rule ───────────────────────────────────────────────────────────────
//
// c8 reads hints line by line, not from the syntax tree as istanbul does. A `next` alone on
// its line excludes that line and exactly one more; `next <n>` excludes n more; only
// `start` ... `stop` excludes a region. So a `next` placed before a multi-line `if` block
// excludes the `if (...) {` line and leaves the body counted - the opposite of what the
// writer meant, and silent. A `next` must therefore cover its whole target, or become a
// start/stop pair around it.

/** a start/stop pair, as v8-to-istanbul matches them: anywhere on the line */
const REGION = /\/\* [cv]8 ignore (start|stop)/;

const ELSE_LIKE = /^\s*\}\s*(else|catch|finally)\b/;

/** what may follow the end of a wrapped target on its last line: closing punctuation, a comment */
const TAIL_OK = /^[\s;,)\]}]*(\/\/.*|\/\*.*?\*\/)?\s*$/;

/** what may follow the closing brace of a wrapped else/catch/finally block: a comment */
const BLOCK_TAIL_OK = /^\s*(\/\/.*|\/\*.*?\*\/)?\s*$/;

const isJsDoc = (node) => node.kind >= ts.SyntaxKind.FirstJSDocNode && node.kind <= ts.SyntaxKind.LastJSDocNode;

/** the outermost node that starts (trivia excluded) exactly at `pos`, or undefined */
function outermostAt(sf, pos) {
    let node = sf;
    for (;;) {
        let next;
        for (const child of node.getChildren(sf)) {
            if (!isJsDoc(child) && child.pos <= pos && pos < child.end) {
                next = child;
                break;
            }
        }
        if (!next) {
            return undefined;
        }
        if (next.kind !== ts.SyntaxKind.SyntaxList && next.getStart(sf) === pos) {
            return next;
        }
        if (next.getStart(sf) > pos) {
            return undefined;
        }
        node = next;
    }
}

/** the line table of a parsed file: index (0-based) to text, without its terminator */
function lineTable(sf) {
    const text = sf.text;
    const starts = sf.getLineStarts();
    const textOf = (i) => {
        const s = starts[i];
        const e = i + 1 < starts.length ? starts[i + 1] : text.length;
        return text.slice(s, e).replace(/\r?\n$/, "");
    };
    return { starts, count: starts.length, textOf, lineAt: (pos) => sf.getLineAndCharacterOfPosition(pos).line };
}

/**
 * Where the hint's target ends: {first, last} (0-based lines) or {unfixable: reason}.
 * The target is the outermost node starting at the first token of the first non-blank line
 * after the hint; a `} else {`, `} catch (...) {` or `} finally {` line means the hint was
 * put inside the previous block to mark that clause, and the clause's block is the target.
 */
function targetOf(sf, lines, hintLine) {
    let first = hintLine + 1;
    while (first < lines.count && lines.textOf(first).trim() === "") {
        first++;
    }
    if (first >= lines.count) {
        return { nothing: "ignores nothing: no code follows it" };
    }
    const lineText = lines.textOf(first);
    const indent = lineText.length - lineText.trimStart().length;
    if (/^\s*(\/\/|\/\*)/.test(lineText)) {
        return { nothing: "ignores nothing: the next line is a comment" };
    }
    const pos = lines.starts[first] + indent;
    const elseLike = ELSE_LIKE.exec(lineText);
    if (elseLike) {
        const keyword = outermostAt(sf, lines.starts[first] + lineText.indexOf(elseLike[1], lineText.indexOf("}")));
        let block;
        if (keyword?.kind === ts.SyntaxKind.ElseKeyword && ts.isIfStatement(keyword.parent)) {
            const e = keyword.parent.elseStatement;
            block = e && ts.isIfStatement(e) ? e.thenStatement : e;
        } else if (keyword && ts.isCatchClause(keyword)) {
            block = keyword.block;
        } else if (keyword?.kind === ts.SyntaxKind.FinallyKeyword && ts.isTryStatement(keyword.parent)) {
            block = keyword.parent.finallyBlock;
        }
        if (!block || !ts.isBlock(block)) {
            return { unfixable: `cannot tell which ${elseLike[1]} block the hint marks` };
        }
        const last = lines.lineAt(block.end);
        const tail = lines.textOf(last).slice(block.end - lines.starts[last]);
        if (!BLOCK_TAIL_OK.test(tail)) {
            return { first, last, unfixable: `the ${elseLike[1]} block's closing line continues: "${lines.textOf(last).trim()}"` };
        }
        return { first, last };
    }
    const node = outermostAt(sf, pos);
    if (!node || node.kind === ts.SyntaxKind.EndOfFileToken) {
        return { unfixable: "cannot tell which statement the hint covers" };
    }
    if (ts.isIfStatement(node) && node.elseStatement) {
        const last = lines.lineAt(node.end);
        return { first, last, ifElse: true, unfixable: IF_ELSE_REASON };
    }
    const last = lines.lineAt(node.end);
    const tail = lines.textOf(last).slice(node.end - lines.starts[last]);
    if (!TAIL_OK.test(tail)) {
        return { first, last, unfixable: `the statement's last line continues with other code: "${lines.textOf(last).trim()}"` };
    }
    return { first, last };
}

/**
 * Before an if that has an else, only the unlikely branch should be excluded: the one not
 * expected to run in normal operation, which no unit test can reasonably reach (a throw, an
 * error log, invalid input). That can be the if branch or the else branch, so --fix does not
 * choose: the hint is reported, and start/stop goes around that branch by hand.
 */
export const IF_ELSE_REASON = "if/else: put start/stop around the unlikely branch only";

/** the lines inside an existing start/stop region, which a `next` there cannot change */
function regionsOf(comments, lines) {
    const out = [];
    let open;
    for (const c of comments) {
        const m = c.block ? REGION.exec(c.text) : null;
        if (!m) {
            continue;
        }
        const line = lines.lineAt(c.start);
        if (m[1] === "start" && open === undefined) {
            open = line;
        } else if (m[1] === "stop" && open !== undefined) {
            out.push([open, line]);
            open = undefined;
        }
    }
    if (open !== undefined) {
        out.push([open, lines.count]);
    }
    return out;
}

/**
 * The `next` hints that do not cover their target, as {comment, hint, line, reason, fixable,
 * hintLine, last, indent}. Only a hint alone on its line: one trailing code applies to that
 * line only, which is what its writer meant.
 */
function spanTargets(text, filePath, sf) {
    const lines = lineTable(sf);
    const comments = lineComments(text, filePath, sf);
    const regions = regionsOf(comments, lines);
    const out = [];
    for (const comment of comments) {
        const hint = hintOf(comment);
        if (!hint || rewriteReason(comment, hint) !== undefined || !/^next\b/.test(hint.directive)) {
            continue;
        }
        const hintLine = lines.lineAt(comment.start);
        const lineText = lines.textOf(hintLine);
        const before = text.slice(lines.starts[hintLine], comment.start);
        const after = lineText.slice(comment.end - lines.starts[hintLine]);
        // a remark after the hint, such as the opt-out marker, still leaves it alone on its line
        if (before.trim() !== "" || !/^\s*(\/\/.*)?$/.test(after)) {
            continue;
        }
        if (regions.some(([s, e]) => hintLine > s && hintLine < e)) {
            continue;
        }
        const count = Number(/^next (\d+)/.exec(hint.directive)?.[1] ?? 1);
        const target = targetOf(sf, lines, hintLine);
        const base = { comment, hint, line: hintLine + 1, hintLine };
        if (target.nothing) {
            out.push({ ...base, reason: target.nothing, fixable: false });
            continue;
        }
        if (target.last === undefined) {
            out.push({ ...base, reason: target.unfixable, fixable: false });
            continue;
        }
        const needed = target.last - hintLine;
        if (needed === count) {
            continue;
        }
        const span = target.last - target.first + 1;
        let reason =
            count === 1 && target.first === hintLine + 1
                ? `c8 ignores one line; the statement spans ${span} lines`
                : `c8 ignores ${count} line(s); the statement ends ${needed} line(s) below the hint`;
        if (target.ifElse) {
            out.push({ ...base, reason: target.unfixable, fixable: false });
            continue;
        }
        let fixable = target.unfixable === undefined;
        if (fixable) {
            const inner = regions.find(([s]) => s > hintLine && s <= target.last);
            if (inner) {
                fixable = false;
                reason += "; it contains a start/stop region";
            }
        } else {
            reason += `; ${target.unfixable}`;
        }
        // the stop lines up with the target's first line: for an else clause, with its `} else {`
        const indent = /^\s*/.exec(lines.textOf(target.first))[0];
        out.push({ ...base, reason, fixable, last: target.last, indent });
    }
    return out;
}

/** the coverage hints c8 will not act on as meant: unreadable, misspelled, or too short */
export function findViolations(text, filePath = "file.ts") {
    const sf = parse(text, filePath);
    const lines = text.split(/\r?\n/);
    const out = [];
    const push = (comment, reason, fixable) => {
        const line = lineOf(text, comment.start);
        out.push({
            line,
            text: comment.block ? comment.text : `// ${comment.body}`,
            reason,
            fixable,
            ignored: lines[line - 1]?.includes(IGNORE_MARKER) ?? false
        });
    };
    for (const t of rewriteTargets(text, filePath, sf)) {
        push(t.comment, t.reason, t.fixable);
    }
    for (const t of spanTargets(text, filePath, sf)) {
        push(t.comment, t.reason, t.fixable);
    }
    return out.sort((a, b) => a.line - b.line);
}

/** apply {start, end, text} edits back to front, so an earlier one does not move a later offset */
function applyEdits(text, edits) {
    let out = text;
    for (const e of [...edits].sort((a, b) => b.start - a.start)) {
        out = `${out.slice(0, e.start)}${e.text}${out.slice(e.end)}`;
    }
    return out;
}

/** one rewriting pass: every fixable hint to the block-comment form c8 reads */
function rewritePass(text, filePath) {
    const sf = parse(text, filePath);
    const lines = text.split(/\r?\n/);
    const edits = [];
    for (const { comment, hint, fixable } of rewriteTargets(text, filePath, sf)) {
        if (!fixable || lines[lineOf(text, comment.start) - 1]?.includes(IGNORE_MARKER)) {
            continue;
        }
        edits.push({ start: comment.start, end: comment.end, text: hint.canonical });
    }
    return { text: applyEdits(text, edits), fixed: edits.length };
}

/**
 * One wrapping pass: every `next` too short for its target becomes `start`, with a `stop`
 * on a new line after the target. A hint inside another one wrapped in the same pass waits
 * for the next pass, where it sits inside the new region and needs nothing.
 */
function wrapPass(text, filePath) {
    const sf = parse(text, filePath);
    const lines = lineTable(sf);
    const edits = [];
    let coveredUntil = -1;
    let fixed = 0;
    for (const t of spanTargets(text, filePath, sf)) {
        if (!t.fixable || lines.textOf(t.hintLine).includes(IGNORE_MARKER) || t.hintLine <= coveredUntil) {
            continue;
        }
        coveredUntil = t.last;
        const rest = t.hint.directive.replace(/^next( \d+)?/, "");
        edits.push({ start: t.comment.start, end: t.comment.end, text: `/* ${t.hint.tool} ignore start${rest} */` });
        // the end of the target's last line, before its terminator; the terminator is reused
        const lastEnd = lines.starts[t.last] + lines.textOf(t.last).length;
        const eol = text.slice(lastEnd, lastEnd + 2) === "\r\n" || (lastEnd === text.length && text.includes("\r\n")) ? "\r\n" : "\n";
        edits.push({ start: lastEnd, end: lastEnd, text: `${eol}${t.indent}/* ${t.hint.tool} ignore stop */` });
        fixed++;
    }
    return { text: applyEdits(text, edits), fixed };
}

/**
 * Rewrite every fixable hint in `text`: first to the block-comment form c8 reads, then each
 * `next` too short for its statement to a start/stop pair. Run to a fixed point, since a
 * converted line comment can then be too short, and a wrap can enclose another hint.
 */
export function fixText(text, filePath = "file.ts") {
    let out = text;
    let fixed = 0;
    for (let pass = 0; pass < 5; pass++) {
        const rewritten = rewritePass(out, filePath);
        if (rewritten.fixed > 0) {
            out = rewritten.text;
            fixed += rewritten.fixed;
            continue;
        }
        const wrapped = wrapPass(out, filePath);
        if (wrapped.fixed === 0) {
            break;
        }
        out = wrapped.text;
        fixed += wrapped.fixed;
    }
    return { text: out, fixed };
}

export function findSourceFiles(repoRoot = ".", packageFilter, scope = SCOPES.all) {
    const descriptor = Array.isArray(scope) ? { shipped: false, extra: scope } : scope;
    const files = [];
    for (const root of SOURCE_ROOTS) {
        const full = path.join(repoRoot, root);
        if (!fs.existsSync(full)) {
            continue;
        }
        for (const pkg of fs.readdirSync(full, { withFileTypes: true })) {
            if (!pkg.isDirectory() || SKIP_DIRS.has(pkg.name)) {
                continue;
            }
            if (packageFilter && pkg.name !== packageFilter) {
                continue;
            }
            const pkgDir = path.join(full, pkg.name);
            const dirs = [...(descriptor.shipped ? shippedDirsOf(pkgDir, SOURCE_DIRS) : []), ...(descriptor.extra ?? [])];
            for (const dir of new Set(dirs)) {
                walk(path.join(pkgDir, dir), files);
            }
        }
    }
    return files;
}

function walk(dir, out) {
    if (!fs.existsSync(dir)) {
        return;
    }
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
            if (!SKIP_DIRS.has(entry.name)) {
                walk(full, out);
            }
        } else if (/\.(ts|tsx|js|jsx|mjs|cjs)$/.test(entry.name) && !entry.name.endsWith(".d.ts")) {
            out.push(full);
        }
    }
}

export function analyze({ repoRoot = ".", packageFilter, write = false, scope = "all" } = {}) {
    const files = findSourceFiles(repoRoot, packageFilter, SCOPES[scope] ?? SCOPES.all);
    const findings = [];
    let exempt = 0;
    let fixedCount = 0;
    let fixedFiles = 0;

    for (const file of files) {
        let current = fs.readFileSync(file, "utf8");
        if (!current.includes("ignore")) {
            continue;
        }
        if (write) {
            const { text, fixed } = fixText(current, file);
            if (fixed > 0) {
                fs.writeFileSync(file, text);
                fixedCount += fixed;
                fixedFiles++;
                current = text;
            }
        }
        for (const v of findViolations(current, file)) {
            if (v.ignored) {
                exempt++;
            } else {
                findings.push({ file: file.replace(/\\/g, "/"), ...v });
            }
        }
    }
    return { scanned: files.length, findings, exempt, fixedCount, fixedFiles, scope };
}

export function exitCode(result) {
    return result.findings.length > 0 ? 1 : 0;
}

export function formatReport(result) {
    const lines = [];
    if (result.fixedFiles > 0) {
        lines.push(`check-c8-ignore: rewrote ${result.fixedCount} hint(s) in ${result.fixedFiles} files`, "");
    }
    const exemptNote = result.exempt > 0 ? `, ${result.exempt} exempted` : "";
    if (result.findings.length === 0) {
        lines.push(`check-c8-ignore: ${result.scanned} files scanned${exemptNote}, every coverage hint is one c8 reads as meant.`);
        return lines.join("\n");
    }
    lines.push(
        `check-c8-ignore: ${result.findings.length} coverage hint(s) c8 cannot read or reads short, in ${result.scanned} files scanned${exemptNote}`,
        ""
    );
    for (const f of result.findings) {
        lines.push(`    ${f.file}:${f.line}  ${f.text}${f.fixable ? "" : "   (fix by hand)"}`);
        lines.push(`        ${f.reason}`);
    }
    lines.push(
        "",
        "c8 acts on a hint only as a single-line block comment carrying one of next,",
        "next <n>, start or stop. Anything else is an ordinary comment, and the line it was",
        "meant to exclude is counted as uncovered.",
        "",
        "    // c8 ignore next        does nothing",
        "    /* c8 ignore */          does nothing, no directive",
        "    /* c8 ignore end */      does nothing, the terminator is spelled stop",
        "    /* c8 ignore next */     excludes the next line",
        "    /* c8 ignore next 2 */   excludes the next two lines",
        "    /* c8 ignore start */ .. /* c8 ignore stop */   excludes a region",
        "",
        "c8 counts lines, not statements: a `next` before a statement spanning several lines",
        "excludes its first line only. --fix turns it into a start/stop pair around the statement.",
        "",
        "`node tools/check-c8-ignore.mjs --fix` rewrites them. A one-off exception takes",
        `// ${IGNORE_MARKER} - why`
    );
    return lines.join("\n");
}

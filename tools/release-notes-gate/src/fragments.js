/**
 * Release-note fragments.
 *
 * Each pull request adds its own file, `changes/<branch-or-topic>.md`, so two open pull requests
 * do not edit the same lines of RELEASE_NOTES.md. The release assembles the files into the next
 * section and deletes them. A fragment is one bullet without its dash:
 *
 *     **behaviour change** server: what a consumer sees, on one to three lines. (#1234)
 *
 * Everything here is pure: the caller reads the files and runs git.
 */
import { BULLET_RE, checkFormat, checkReleasable, parseSections, RELEASE_RE, UNRELEASED } from "./rule.js";

export const FRAGMENT_DIR = "changes";

/** In the order in which the section lists them. A bullet with no marker comes after all of these. */
export const MARKERS = ["breaking", "behaviour change", "api"];

const MARKER_RE = /^\*\*([^*]+)\*\*/;
const PR_RE = /\(#(\d+)(?:, #\d+)*\)$/;
const MAX_LINES = 3;

const trimmedLines = (text) =>
    text
        .replace(/^﻿/, "")
        .trim()
        .split(/\r?\n/)
        .map((l) => l.trim());

/** Problems of one fragment, each prefixed with its file name. */
export function checkFragment({ name, text }) {
    const file = `${FRAGMENT_DIR}/${name}`;
    if (!name.endsWith(".md")) {
        return [`${file}: only fragments (*.md) and README.md belong in ${FRAGMENT_DIR}/`];
    }
    const problems = [];
    const lines = trimmedLines(text);
    if (lines[0] === "") {
        return [`${file}: the fragment is empty`];
    }
    if (parseSections(text).length > 0 || lines.some((l) => /^#{1,6}\s/.test(l))) {
        problems.push(`${file}: no heading in a fragment`);
    }
    if (BULLET_RE.test(lines[0])) {
        problems.push(`${file}: write the bullet without its "- ", the release adds it`);
    }
    if (lines.includes("")) {
        problems.push(`${file}: a fragment is one bullet, so it has no empty line`);
    } else if (lines.length > MAX_LINES) {
        problems.push(`${file}: ${lines.length} lines, the maximum is ${MAX_LINES}`);
    }
    if (lines.slice(1).some((l) => BULLET_RE.test(l))) {
        problems.push(`${file}: a fragment is one bullet, not a list`);
    }
    const marker = MARKER_RE.exec(lines[0]);
    if (marker && !MARKERS.includes(marker[1])) {
        problems.push(`${file}: unknown marker "**${marker[1]}**", use ${MARKERS.map((m) => `**${m}**`).join(", ")}`);
    }
    if (!PR_RE.test(lines[lines.length - 1])) {
        problems.push(`${file}: end the fragment with its pull request, "(#1234)" or "(#1234, #1240)"`);
    }
    return problems;
}

export function checkFragments(fragments) {
    return fragments.flatMap(checkFragment);
}

/** The bullets of the fragments: markers first, then by pull request number. */
export function toBullets(fragments) {
    const key = ({ name, text }) => {
        const lines = trimmedLines(text);
        const rank = MARKERS.indexOf(MARKER_RE.exec(lines[0])?.[1]);
        const pr = Number(PR_RE.exec(lines[lines.length - 1])?.[1] ?? 0);
        return { name, lines, rank: rank === -1 ? MARKERS.length : rank, pr };
    };
    return fragments
        .map(key)
        .sort((a, b) => a.rank - b.rank || a.pr - b.pr || a.name.localeCompare(b.name))
        .flatMap(({ lines }) => lines.map((l, i) => `${i === 0 ? "  - " : "    "}${l}`));
}

/**
 * The release has something to say: at least one fragment, or a bullet under `Unreleased`.
 */
export function checkReleasableWithFragments(text, fragments) {
    const fragmentProblems = checkFragments(fragments);
    if (fragments.length === 0) {
        return checkReleasable(text);
    }
    return [...checkFormat(text), ...fragmentProblems];
}

const trimEnd = (lines) => {
    let end = lines.length;
    while (end > 0 && lines[end - 1].trim() === "") {
        end--;
    }
    return lines.slice(0, end);
};

/**
 * Put `title` at the top of the file with the bullets of `Unreleased` (if the section exists), then
 * those of the fragments. Returns the whole text and the new section alone.
 */
export function assemble(text, title, fragments) {
    const lines = text.split(/\r?\n/);
    const sections = parseSections(text);
    const top = sections[0];
    if (!top) {
        return { error: "no section found" };
    }
    const unreleased = top.title === UNRELEASED;
    if (!unreleased && sections.some((s) => s.title === UNRELEASED)) {
        return { error: `"${UNRELEASED}" is not the first section` };
    }
    const bodyStart = unreleased ? top.line + (top.atx ? 1 : 2) : top.line;
    const existing = unreleased ? trimEnd(top.body) : [];
    while (existing.length > 0 && existing[0].trim() === "") {
        existing.shift();
    }
    const body = [...existing, ...toBullets(fragments)];
    const heading = unreleased && !top.atx ? [title, "=".repeat(title.length)] : [`## ${title}`];
    const section = [...heading, "", ...body];
    const rest = lines.slice(unreleased ? bodyStart + top.body.length : top.line);
    return {
        text: [...lines.slice(0, top.line), ...section, "", ...rest].join("\n"),
        section: section.join("\n")
    };
}

/**
 * The `version` step with fragments. With no fragment, the caller uses `promote` of rule.js.
 */
export function promoteWithFragments(text, version, fragments) {
    const problems = checkFragments(fragments);
    if (problems.length > 0) {
        return { error: problems.join("; ") };
    }
    const top = parseSections(text)[0];
    if (top && RELEASE_RE.exec(top.title)?.[1] === version) {
        return { error: `"${top.title}" exists already: a released section does not get new notes` };
    }
    const title = `Release ${version}`;
    const result = assemble(text, title, fragments);
    return result.error ? result : { ...result, to: title };
}

/** A description that says why there is no note. HTML comments (templates) do not count. */
export function exemptionReason(description) {
    const visible = (description ?? "").replace(/<!--[\s\S]*?-->/g, "");
    const m = /^[ \t>*_`-]*Release note:[*_` ]*none[*_` ]*\((.+)\)/im.exec(visible);
    const reason = m?.[1].trim();
    return reason && reason !== "<reason>" ? reason : undefined;
}

/** True for a file of a package that a consumer can see: not a test, not a document, not a setting. */
export function isPackageSource(file) {
    const parts = file.split("/");
    if (parts.length < 3 || (parts[0] !== "packages" && parts[0] !== "packages_extra")) {
        return false;
    }
    const name = parts[parts.length - 1];
    const testDir = parts.slice(2, -1).some((d) => /^_?(tests?([-_].*)?|.*fixtures|__tests__)$|^testHelpers$/i.test(d));
    const testFile = /^(test_.*|.*\.(test|spec)\.[cm]?[jt]sx?|test(Helpers|Fixtures)\.[^/]+)$/i.test(name);
    const notShipped = /(\.md|^package\.json|^tsconfig.*\.json|^\.[^/]*|^LICENSE)$/.test(name);
    return !testDir && !testFile && !notShipped;
}

/**
 * The rule of a pull request. `changes` is the diff against the base: `{ status, file }`, with the
 * status letter of `git diff --name-status`.
 * @returns {{required: string[], added: boolean}} the sources that ask for a note, and whether
 *   the diff adds (or extends) a fragment.
 */
export function noteRequirement(changes) {
    const required = changes.map((c) => c.file).filter(isPackageSource);
    const added = changes.some(
        (c) =>
            c.status !== "D" &&
            c.file.startsWith(`${FRAGMENT_DIR}/`) &&
            c.file.endsWith(".md") &&
            c.file !== `${FRAGMENT_DIR}/README.md`
    );
    return { required, added };
}

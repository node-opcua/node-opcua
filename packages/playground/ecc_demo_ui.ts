/**
 * Playground: small helpers for the output of the ECC demo server and client
 * (colour, marks, tables, boxes, thumbprints, addresses, certificate files).
 *
 * They use no package. Colour is on only when the output is a terminal and
 * NO_COLOR is not set. FORCE_COLOR=1 forces it. Without a terminal, the marks
 * and the frames use plain ASCII characters.
 */
import { X509Certificate } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const noColor = (process.env.NO_COLOR ?? "") !== "";
const forceColor = process.env.FORCE_COLOR === "1" || process.env.FORCE_COLOR === "true";
export const useColor = forceColor || (!noColor && process.stdout.isTTY === true);
const dumbTerminal = process.env.TERM === "dumb";
export const useUnicode = !dumbTerminal && (forceColor || process.stdout.isTTY === true);

const paint =
    (open: number, close: number) =>
    (text: string): string =>
        useColor ? `\u001b[${open}m${text}\u001b[${close}m` : text;

export const green = paint(32, 39);
export const red = paint(31, 39);
export const yellow = paint(33, 39);
export const cyan = paint(36, 39);
export const bold = paint(1, 22);
export const dim = paint(2, 22);

export const mark = {
    ok: () => green(useUnicode ? "✔" : "[ok]"),
    fail: () => red(useUnicode ? "✖" : "[x]"),
    warn: () => yellow(useUnicode ? "⚠" : "[!]"),
    run: () => cyan(useUnicode ? "→" : "->")
};

export function stripAnsi(text: string): string {
    // biome-ignore lint/suspicious/noControlCharactersInRegex: the escape character starts an ANSI code
    return text.replace(/\u001b\[[0-9;]*m/g, "");
}
export function visibleLength(text: string): number {
    return stripAnsi(text).length;
}
export function pad(text: string, length: number): string {
    return text + " ".repeat(Math.max(0, length - visibleLength(text)));
}
export function terminalWidth(): number {
    return process.stdout.columns && process.stdout.columns > 40 ? process.stdout.columns : 100;
}

const rule = (): string => (useUnicode ? "─" : "-");

/** The title of a screen. */
export function title(text: string): void {
    console.log("");
    console.log(bold(cyan(text)));
    console.log(dim(rule().repeat(Math.min(terminalWidth(), Math.max(visibleLength(text), 40)))));
}

/** The header of a section. */
export function section(text: string): void {
    console.log("");
    console.log(bold(cyan(text)));
    console.log(dim(rule().repeat(Math.min(terminalWidth(), Math.max(visibleLength(text) + 2, 20)))));
}

/** A table. The width of each column comes from the content. */
export function table(rows: string[][], indent = 2, gap = 2): string[] {
    const widths: number[] = [];
    for (const row of rows) {
        row.forEach((cell, i) => {
            widths[i] = Math.max(widths[i] ?? 0, visibleLength(cell)); // check-proto-pollution: ok - number[] with a numeric column index
        });
    }
    return rows.map(
        (row) =>
            " ".repeat(indent) +
            row
                .map((cell, i) => (i === row.length - 1 ? cell : pad(cell, widths[i] + gap)))
                .join("")
                .trimEnd()
    );
}

/**
 * A label and a value. When the line is too long for the terminal, the value
 * goes on its own indented line, in dim.
 */
export function keyValue(label: string, value: string, labelWidth = 28, indent = 2): void {
    const first = `${" ".repeat(indent)}${pad(label, labelWidth)}`;
    if (first.length + visibleLength(value) <= terminalWidth()) {
        console.log(first + value);
    } else {
        console.log(`${" ".repeat(indent)}${label}`);
        console.log(dim(`${" ".repeat(indent + 2)}${value}`));
    }
}

/** A frame around some lines. The frame uses plain characters. */
export function box(heading: string, lines: string[]): string[] {
    const [tl, tr, bl, br, h, v] = useUnicode ? ["┌", "┐", "└", "┘", "─", "│"] : ["+", "+", "+", "+", "-", "|"];
    // the box is not wider than the terminal: a longer line is cut in parts
    const maxText = Math.max(20, terminalWidth() - 4);
    const wrapped: string[] = [];
    for (const line of lines) {
        if (visibleLength(line) <= maxText) {
            wrapped.push(line);
        } else {
            const plain = stripAnsi(line);
            for (let i = 0; i < plain.length; i += maxText) wrapped.push(plain.slice(i, i + maxText));
        }
    }
    lines = wrapped;
    const inner = Math.max(visibleLength(heading) + 2, ...lines.map((l) => visibleLength(l))) + 2;
    const out: string[] = [];
    out.push(`${dim(tl + h)} ${bold(heading)} ${dim(h.repeat(Math.max(0, inner - visibleLength(heading) - 3)) + tr)}`);
    for (const line of lines) {
        out.push(`${dim(v)} ${pad(line, inner - 2)} ${dim(v)}`);
    }
    out.push(dim(bl + h.repeat(inner) + br));
    return out;
}

/** Thumbprints in one format for the server and the client: lower case hex, no separators. */
export function thumbprints(x509: X509Certificate): { sha1: string; sha256: string } {
    return {
        sha1: x509.fingerprint.replace(/:/g, "").toLowerCase(),
        sha256: x509.fingerprint256.replace(/:/g, "").toLowerCase()
    };
}

export function keyTypeOf(x509: X509Certificate): string {
    const key = x509.publicKey;
    if (key.asymmetricKeyType === "ec") {
        return `P-256 (${key.asymmetricKeyDetails?.namedCurve ?? "elliptic curve"})`;
    }
    const bits = key.asymmetricKeyDetails?.modulusLength;
    return `${(key.asymmetricKeyType ?? "?").toUpperCase()}${bits ? ` ${bits} bits` : ""}`;
}

export interface CertificateFile {
    file: string;
    x509: X509Certificate;
    time: number;
}

/** All the certificate files (.pem) under a folder. The private keys are skipped. */
export function findCertificateFiles(folder: string, since = 0): CertificateFile[] {
    const result: CertificateFile[] = [];
    if (!fs.existsSync(folder)) return result;
    for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
        const full = path.resolve(folder, entry.name);
        if (entry.isDirectory()) {
            if (entry.name !== "private") result.push(...findCertificateFiles(full, since));
        } else if (entry.name.endsWith(".pem")) {
            const time = fs.statSync(full).mtimeMs;
            if (time < since) continue;
            try {
                result.push({ file: full, x509: new X509Certificate(fs.readFileSync(full)), time });
            } catch {
                // not a certificate: skip it
            }
        }
    }
    return result.sort((a, b) => b.time - a.time);
}

/** The command that moves a rejected certificate to a trusted folder (full paths only). */
export function moveCommand(file: string, destinationFolder: string): string {
    const from = path.resolve(file);
    const to = path.resolve(destinationFolder);
    return process.platform === "win32" ? `Move-Item -LiteralPath "${from}" -Destination "${to}\\"` : `mv "${from}" "${to}/"`;
}

/** An address and a port. An IPv6 address is in brackets. A loopback address is marked. */
export function formatAddress(address: string | undefined, port: number | undefined): string {
    let a = address ?? "?";
    if (a.startsWith("::ffff:")) a = a.slice(7);
    const loopback = a === "::1" || a.startsWith("127.");
    const text = a.includes(":") ? `[${a}]:${port}` : `${a}:${port}`;
    return loopback ? `${text} (this computer)` : text;
}

/** A date as YYYY-MM-DD. */
export function isoDate(date: string | Date): string {
    return new Date(date).toISOString().slice(0, 10);
}

/** A warning in yellow when the certificate expires in less than 30 days. */
export function expiryNote(x509: X509Certificate): string {
    const days = Math.floor((new Date(x509.validTo).getTime() - Date.now()) / 86_400_000);
    return days >= 0 && days < 30 ? yellow(` (expires in ${days} days)`) : "";
}

export function formatDuration(ms: number): string {
    return ms < 1000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(1)} s`;
}

/** The lines that describe a certificate, for a trust decision (the same on the server and on the client). */
export function certificateLines(x509: X509Certificate, source: string): string[] {
    const selfSigned = x509.subject === x509.issuer;
    const san = (x509.subjectAltName ?? "").split(/,\s*/).filter((e) => e.length > 0);
    const uri = san.filter((e) => e.startsWith("URI:")).map((e) => e.slice(4));
    const names = san.filter((e) => !e.startsWith("URI:")).map((e) => e.replace("IP Address:", "IP:"));
    const now = Date.now();
    const expired = new Date(x509.validTo).getTime() < now;
    const notYet = new Date(x509.validFrom).getTime() > now;
    const t = thumbprints(x509);
    return [
        `Subject:            ${x509.subject.replace(/\n/g, ", ")}`,
        `ApplicationUri:     ${uri.join(", ") || "none"}`,
        `DNS names, IPs:     ${names.join(", ") || "none"}`,
        `Issuer:             ${x509.issuer.replace(/\n/g, ", ")}${selfSigned ? " (self-signed)" : ""}`,
        `Key:                ${keyTypeOf(x509)}`,
        `Valid from:         ${isoDate(x509.validFrom)}`,
        `Valid to:           ${isoDate(x509.validTo)}${expiryNote(x509)}${expired ? yellow("   WARNING: this certificate has expired.") : ""}${notYet ? yellow("   WARNING: this certificate is not valid yet.") : ""}`,
        `SHA-1 thumbprint:   ${bold(t.sha1)}`,
        `SHA-256 thumbprint: ${t.sha256}`,
        `Received from:      ${source}`
    ];
}

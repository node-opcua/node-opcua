/**
 * @module node-opcua-client-private
 */
import { type Certificate, exploreCertificate, makeSHA1Thumbprint, split_der } from "node-opcua-crypto/web";
import { checkDebugFlag, make_debugLog, make_warningLog } from "node-opcua-debug";
import { type StatusCode, StatusCodes } from "node-opcua-status-code";
import { parseEndpointUrl } from "node-opcua-transport";

import type { ServerCertificateHostNameMismatch } from "../client_base.js";

const debugLog = make_debugLog("client_host_name");
const doDebug = checkDebugFlag("client_host_name");
const warningLog = make_warningLog("client_host_name");

const policies: ServerCertificateHostNameMismatch[] = ["warn", "refuse", "ignore"];

/** what the client does when the application does not set `serverCertificateHostNameMismatch` */
export const defaultServerCertificateHostNameMismatch: ServerCertificateHostNameMismatch = "warn";

export function coerceServerCertificateHostNameMismatch(value: unknown): ServerCertificateHostNameMismatch {
    if (value === undefined) {
        return defaultServerCertificateHostNameMismatch;
    }
    const policy = policies.find((p) => p === value);
    if (!policy) {
        throw new Error(
            `invalid serverCertificateHostNameMismatch ${JSON.stringify(value)}: expecting ${policies.map((p) => `"${p}"`).join(", ")}`
        );
    }
    return policy;
}

/**
 * - match: the certificate contains the host
 * - loopback: the certificate does not contain the host, and the host is this computer
 * - mismatch: the certificate does not contain the host
 * - unreadable: the URL or the certificate cannot be read
 */
export type HostNameVerdict = "match" | "loopback" | "mismatch" | "unreadable";

export interface HostNameComparison {
    verdict: HostNameVerdict;
    /** the host of the endpoint URL */
    host: string;
    /** the DNS names and the IP addresses of the certificate */
    names: string[];
}

const ipv4MappedPrefix = "00000000000000000000ffff";
const ipv6Loopback = "1".padStart(32, "0");

/** an IPv4 address that is written as an IPv6 address (::ffff:a.b.c.d) is the IPv4 address */
function reduceIPv4Mapped(hex: string): string {
    return hex.length === 32 && hex.startsWith(ipv4MappedPrefix) ? hex.slice(ipv4MappedPrefix.length) : hex;
}

/**
 * The hexadecimal form of an IP address, as `exploreCertificate` gives it for the iPAddress
 * entries, or null when the text is not an IP address. (No node:net: this code also runs in a browser.)
 */
function ipAddressToHex(text: string): string | null {
    if (!/^[0-9a-f:.]+$/i.test(text)) {
        return null;
    }
    const isIPv6 = text.includes(":");
    let hostname: string;
    try {
        hostname = new URL(`http://${isIPv6 ? `[${text}]` : text}`).hostname;
    } catch {
        return null;
    }
    if (!isIPv6) {
        // the URL parser also reads short forms such as "127.1": only the usual form is an address here
        return hostname === text && /^\d+\.\d+\.\d+\.\d+$/.test(text)
            ? text
                  .split(".")
                  .map((byte) => Number(byte).toString(16).padStart(2, "0"))
                  .join("")
            : null;
    }
    const [left, right] = hostname.slice(1, -1).split("::");
    const head = left ? left.split(":") : [];
    const tail = right ? right.split(":") : [];
    const zeros = right === undefined ? [] : new Array(8 - head.length - tail.length).fill("0");
    return reduceIPv4Mapped([...head, ...zeros, ...tail].map((group) => group.padStart(4, "0")).join(""));
}

function hexToIPAddress(hex: string): string {
    if (/^[0-9a-f]{8}$/i.test(hex)) {
        return (hex.match(/../g) || []).map((byte) => Number.parseInt(byte, 16)).join(".");
    }
    if (/^[0-9a-f]{32}$/i.test(hex)) {
        return new URL(`http://[${(hex.match(/.{4}/g) || []).join(":")}]`).hostname.slice(1, -1);
    }
    return hex;
}

function normalizeName(name: string): string {
    return name.toLowerCase().replace(/\.$/, "");
}

/**
 * Compare the host of an endpoint URL with the DNS names and the IP addresses (hexadecimal) of a certificate.
 */
export function compareHostWithNames(endpointUrl: string, dnsNames: string[], ipAddresses: string[]): HostNameComparison {
    const names = [...dnsNames, ...ipAddresses.map(hexToIPAddress)];
    let host: string;
    try {
        host = normalizeName(parseEndpointUrl(endpointUrl).hostname.replace(/^\[|\]$/g, ""));
    } catch {
        return { verdict: "unreadable", host: endpointUrl, names };
    }
    if (!host) {
        return { verdict: "unreadable", host: endpointUrl, names };
    }

    const knownNames = dnsNames.map(normalizeName);
    const hex = ipAddressToHex(host);
    if (hex) {
        // some certificates have the IP address in a dNSName entry
        if (
            ipAddresses.some((ip) => reduceIPv4Mapped(ip.toLowerCase()) === hex) ||
            knownNames.some((name) => ipAddressToHex(name) === hex)
        ) {
            return { verdict: "match", host, names };
        }
    } else if (
        knownNames.includes(host) ||
        // OPC 10000-4 5.6.2.1: "local" is removed from a URL that comes from a LDS-ME before the comparison
        (host.endsWith(".local") && host.length > 6 && knownNames.includes(host.slice(0, -6)))
    ) {
        return { verdict: "match", host, names };
    }

    const isLoopback = hex
        ? hex === ipv6Loopback || (hex.length === 8 && hex.startsWith("7f"))
        : host === "localhost" || host.endsWith(".localhost");
    return { verdict: isLoopback ? "loopback" : "mismatch", host, names };
}

/** Compare the host of an endpoint URL with a certificate, or with the first certificate of a chain. */
export function compareHostName(endpointUrl: string, certificate: Certificate): HostNameComparison {
    let dnsNames: string[];
    let ipAddresses: string[];
    try {
        const subjectAltName = exploreCertificate(split_der(certificate)[0]).tbsCertificate.extensions?.subjectAltName;
        dnsNames = subjectAltName?.dNSName ?? [];
        ipAddresses = subjectAltName?.iPAddress ?? [];
    } catch {
        return { verdict: "unreadable", host: compareHostWithNames(endpointUrl, [], []).host, names: [] };
    }
    return compareHostWithNames(endpointUrl, dnsNames, ipAddresses);
}

const maxNames = 10;
const maxNameLength = 100;

function quote(name: string): string {
    return JSON.stringify(name.length > maxNameLength ? `${name.slice(0, maxNameLength)}...` : name);
}

function namesToText(names: string[]): string {
    if (names.length === 0) {
        return "none";
    }
    const text = names.slice(0, maxNames).map(quote).join(", ");
    return names.length > maxNames ? `${text} and ${names.length - maxNames} more` : text;
}

function thumbprintToText(certificate: Certificate): string {
    try {
        return makeSHA1Thumbprint(split_der(certificate)[0]).toString("hex");
    } catch {
        return makeSHA1Thumbprint(certificate).toString("hex");
    }
}

// one warning for each host and certificate, also when an application makes a new client for each connection
const maxReported = 200;
const reported = new Set<string>();

/**
 * Compare the server certificate with the host of the endpoint URL that the application asked for.
 *
 * Returns an error when the client must not connect. With the policy "warn", the first difference
 * for a host and a certificate is logged.
 */
export function checkServerCertificateHostName(
    policy: ServerCertificateHostNameMismatch,
    requestedEndpointUrl: string | undefined,
    serverCertificate: Certificate | Certificate[] | null | undefined
): (Error & { statusCode: StatusCode }) | null {
    const certificate = Array.isArray(serverCertificate) ? serverCertificate[0] : serverCertificate;
    if (!requestedEndpointUrl || !certificate || certificate.length === 0) {
        doDebug && debugLog("no host name comparison: endpointUrl=", requestedEndpointUrl);
        return null;
    }
    const { verdict, host, names } = compareHostName(requestedEndpointUrl, certificate);
    if (verdict === "match") {
        return null;
    }
    if (verdict === "loopback" || policy === "ignore") {
        doDebug && debugLog("host name comparison:", verdict, policy, quote(host), namesToText(names));
        return null;
    }

    const statusCode = StatusCodes.BadCertificateHostNameInvalid;
    if (policy === "refuse") {
        const reason =
            verdict === "mismatch"
                ? `the server certificate does not contain the host ${quote(host)} of the endpoint URL (names in certificate: ${namesToText(names)})`
                : `the client cannot compare the server certificate with the host ${quote(host)} of the endpoint URL`;
        return Object.assign(
            new Error(
                `${statusCode.name}: the client refused the connection: ${reason}. See the option serverCertificateHostNameMismatch.`
            ),
            { statusCode }
        );
    }

    const thumbprint = thumbprintToText(certificate);
    const key = `${host}|${thumbprint}`;
    if (!reported.has(key)) {
        if (reported.size >= maxReported) {
            reported.clear();
        }
        reported.add(key);
        const otherName = names.length > 0 ? "use one of these names in the endpoint URL, or " : "";
        const advice =
            verdict === "mismatch"
                ? `The client connects. To correct this, ${otherName}add ${quote(host)} to the server certificate\n` +
                  "  (OPCUAServer: alternateHostname, then make the certificate again)."
                : "Check the endpoint URL and the server certificate.";
        warningLog(
            `[NODE-OPCUA-W44] ${
                verdict === "mismatch"
                    ? "The server certificate does not contain the host name of the endpoint URL"
                    : "The client cannot compare the server certificate with the host name of the endpoint URL"
            } (${statusCode.name}).\n` +
                `    host in the URL      : ${quote(host)}\n` +
                `    names in certificate : ${namesToText(names)}\n` +
                `    certificate SHA-1    : ${thumbprint}\n` +
                `  ${advice}\n` +
                "  A later version will refuse this connection by default. Set serverCertificateHostNameMismatch to " +
                `"refuse" or "ignore" to choose now.`
        );
    }
    return null;
}

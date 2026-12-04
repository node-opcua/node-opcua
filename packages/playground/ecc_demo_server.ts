/**
 * Playground: a server that shows the elliptic curve (ECC) security policies.
 *
 * What it does:
 *  - It offers the RSA policies (Basic256Sha256, Aes128_Sha256_RsaOaep,
 *    Aes256_Sha256_RsaPss) and the three ECC policies (ECC_nistP256,
 *    ECC_nistP256_AesGcm, ECC_nistP256_ChaChaPoly), in the modes Sign and
 *    SignAndEncrypt. It also offers None, so a client can browse the endpoints.
 *  - At the first start, it makes two application certificates by itself: one
 *    with an RSA key and one with a P-256 key. They stay in the PKI folder
 *    between runs.
 *  - Push certificate management is on. A GDS or a client with the SecurityAdmin
 *    role can read both certificates (GetCertificates) and push a new
 *    certificate to one of them, chosen by its certificate type.
 *  - It has two users: "admin" (SecurityAdmin role) and "operator" (no
 *    SecurityAdmin role). Anonymous users are refused.
 *  - It has a small address space: Demo/Counter and Demo/Temperature.
 *
 * The ECC policies are Experimental, and they are off by default. The server
 * turns them on when they are in the list of security policies. See
 * EXPERIMENTAL.md at the root of the repository.
 *
 * While it runs, it writes lines for each connection: the channel, the
 * certificate (accepted or refused, with the exact file and the command to
 * trust it), the session and the close. The internal logs of node-opcua are hidden.
 *
 * In a terminal, it also has a small console ("> "). Type "help" to see the
 * commands. A refused client is always refused at once. The operator can then
 * trust its certificate with "trust <n>", and the client can connect again.
 * This console is for the demo. A real installation uses push management or a GDS.
 *
 * Run it:
 *
 *   npx tsx ecc_demo_server.ts
 *
 * Environment variables: DEMO_PORT (default 26560), DEMO_ADMIN_PASSWORD,
 * DEMO_OPERATOR_PASSWORD, DEMO_VERBOSE=1 (show the internal logs of node-opcua),
 * DEMO_CONSOLE=0 (no console), NO_COLOR=1 (no colour) and FORCE_COLOR=1
 * (colour without a terminal).
 *
 * Stop it with Ctrl+C.
 */
import { X509Certificate } from "node:crypto";
import type { EventEmitter } from "node:events";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";

import {
    crypto_utils,
    DataType,
    MessageSecurityMode,
    makeRoles,
    type NodeId,
    nodesets,
    OPCUACertificateManager,
    OPCUAServer,
    SecurityPolicy,
    type ServerSecureChannelLayer,
    type ServerSession,
    setDebugLogger,
    setErrorLogger,
    setWarningLogger,
    UserTokenType,
    Variant
} from "node-opcua";
import { installPushCertificateManagementOnServer } from "node-opcua-server-configuration";
import {
    bold,
    box,
    type CertificateFile,
    certificateLines,
    dim,
    expiryNote,
    findCertificateFiles,
    formatAddress,
    formatDuration,
    green,
    isoDate,
    keyTypeOf,
    keyValue,
    mark,
    moveCommand,
    red,
    section,
    stripAnsi,
    table,
    thumbprints,
    title,
    yellow
} from "./ecc_demo_ui.js";

const DEMO_NAMESPACE_URI = "urn:sterfive:ecc-demo";

const PORT = Number(process.env.DEMO_PORT ?? 26560);

const verbose = process.env.DEMO_VERBOSE === "1";
/** Set by attachEventLogs. It is called when node-opcua refuses the certificate of a client. */
let certificateRefusalHook: ((status: string, thumbprint?: string) => void) | undefined;
let lastSenderThumbprint: string | undefined;

// node-opcua writes its warnings, errors and debug lines through loggers that an application can replace.
// The server hides them, but it reads one warning: the refusal of a client certificate has no event.
// With DEMO_VERBOSE=1, the lines are shown as before.
const hide = (): void => undefined;
setWarningLogger((_context?: unknown, ...args: unknown[]) => {
    const text = stripAnsi(args.map((a) => String(a)).join(" "));
    const status = /Sender Certificate Error (Bad[A-Za-z]+)/.exec(text)?.[1];
    const sender = /Sender Certificate = *([0-9a-f]{40})/i.exec(text)?.[1];
    if (sender) lastSenderThumbprint = sender.toLowerCase();
    if (status) {
        lastSenderThumbprint = undefined;
        // the next warning of node-opcua gives the thumbprint of the sender certificate
        setTimeout(() => certificateRefusalHook?.(status, lastSenderThumbprint), 150);
    }
    if (verbose) console.log(dim(text));
});
if (!verbose) {
    setErrorLogger(hide);
    setDebugLogger(hide);
}

// Demo passwords. Set the two environment variables to use other values.
const DEFAULT_ADMIN_PASSWORD = "demo-admin-password";
const DEFAULT_OPERATOR_PASSWORD = "demo-operator-password";
const adminPassword = process.env.DEMO_ADMIN_PASSWORD ?? DEFAULT_ADMIN_PASSWORD;
const operatorPassword = process.env.DEMO_OPERATOR_PASSWORD ?? DEFAULT_OPERATOR_PASSWORD;

const here = path.dirname(fileURLToPath(import.meta.url));
// This folder is ignored by git (see .gitignore of this package).
const pkiFolder = path.join(here, "PKI", "ecc_demo");
// The certificates of users (X509 user tokens) have their own store: a trusted
// client application is not a trusted user.
const userPkiFolder = path.join(here, "PKI", "ecc_demo_users");

const securityPolicies = [
    SecurityPolicy.None,
    SecurityPolicy.Basic256Sha256,
    SecurityPolicy.Aes128_Sha256_RsaOaep,
    SecurityPolicy.Aes256_Sha256_RsaPss,
    SecurityPolicy.ECC_nistP256,
    SecurityPolicy.ECC_nistP256_AesGcm,
    SecurityPolicy.ECC_nistP256_ChaChaPoly
];

// The reason of the last refusal of each user name. The password is never kept.
const refusalReasons = new Map<string, string>();

// "admin" can change security settings, so it can push certificates.
// "operator" is a normal user without that role.
const userManager = {
    isValidUser: (userName: string, password: string): boolean => {
        if (userName === "admin" || userName === "operator") {
            const ok = password === (userName === "admin" ? adminPassword : operatorPassword);
            if (!ok) refusalReasons.set(userName, "wrong password");
            return ok;
        }
        refusalReasons.set(userName, "unknown user");
        return false;
    },
    getUserRoles: (userName: string): NodeId[] => {
        if (userName === "admin") return makeRoles("AuthenticatedUser;SecurityAdmin");
        if (userName === "operator") return makeRoles("AuthenticatedUser;Operator");
        return makeRoles("Anonymous");
    }
};

function rolesOf(userName: string): string {
    if (userName === "admin") return "AuthenticatedUser, SecurityAdmin";
    if (userName === "operator") return "AuthenticatedUser, Operator";
    return "Anonymous";
}

// ---- Output: the lines go above the prompt of the console, when there is one ----

let consoleInterface: readline.Interface | undefined;

function print(line = ""): void {
    if (consoleInterface && process.stdout.isTTY) {
        readline.cursorTo(process.stdout, 0);
        readline.clearLine(process.stdout, 0);
        console.log(line);
        consoleInterface.prompt(true);
    } else {
        console.log(line);
    }
}

const pad2 = (n: number): string => String(n).padStart(2, "0");
function clock(): string {
    const d = new Date();
    return `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}
/** The prefix of a line: the time, and the channel number. */
function prefix(channelId?: number): string {
    return dim(`${clock()} ${channelId === undefined ? "[--]" : `[ch ${channelId}]`}`.padEnd(15));
}
const CONTINUATION = " ".repeat(16);
/** One event: a mark and a message, and then the details. */
function event(channelId: number | undefined, markText: string, message: string, details: string[] = []): void {
    print(`${prefix(channelId)} ${markText} ${message}`);
    for (const line of details) print(`${CONTINUATION}${line}`);
}

interface ChannelContext {
    id: number;
    address: string;
    start: number;
    requests: Map<string, number>;
    total: number;
    secured: boolean;
    failed: boolean;
    refusalReported?: boolean;
    abortReason?: string;
}

interface SessionInfo {
    channelId?: number;
    user?: string;
    client: string;
    start: number;
}

const sessions = new Map<string, SessionInfo>();
/** When, and from where, each certificate was refused in this run (key: SHA-1 thumbprint). */
const refusals = new Map<string, { address: string; time: Date }>();

const commonNameOf = (x509: X509Certificate): string => /CN=([^\n]*)/.exec(x509.subject)?.[1] ?? x509.subject;
const subjectOf = (x509: X509Certificate): string => x509.subject.replace(/\n/g, ", ");

interface ListedCertificate {
    ref: string;
    x509: X509Certificate;
    file: string;
}
/** The certificates of a folder (read from the files of the certificate manager), in a stable order. */
function listCertificates(folder: string, letter: "t" | "r"): ListedCertificate[] {
    return findCertificateFiles(folder)
        .sort((a, b) => a.file.localeCompare(b.file))
        .map(({ x509, file }, i) => ({ ref: `${letter}${i + 1}`, x509, file }));
}
const trustedCertificates = (cm: OPCUACertificateManager): ListedCertificate[] => listCertificates(cm.trustedFolder, "t");
const rejectedCertificates = (cm: OPCUACertificateManager): ListedCertificate[] => listCertificates(cm.rejectedFolder, "r");
const findBySha1 = (list: ListedCertificate[], sha1: string): ListedCertificate | undefined =>
    list.find((c) => thumbprints(c.x509).sha1 === sha1);

const MAX_ROWS = 10;
/** Print the two lists of client certificates. */
function printLists(cm: OPCUACertificateManager, which: "both" | "trusted" | "rejected" = "both", all = false): void {
    const show = (heading: string, list: ListedCertificate[], more: string, note: (c: ListedCertificate) => string): void => {
        print(`  ${bold(`${heading} (${list.length})`)}${more}`);
        if (list.length > 0) print(dim("    Number, common name, key, SHA-1 thumbprint"));
        if (list.length === 0) {
            print("    none");
            return;
        }
        const shown = all ? list : list.slice(0, MAX_ROWS);
        for (const line of table(
            shown.map((c) => [c.ref, commonNameOf(c.x509), keyTypeOf(c.x509).split(" ")[0], thumbprints(c.x509).sha1, note(c)]),
            4
        )) {
            print(line);
        }
        if (list.length > shown.length) {
            print(
                dim(
                    `    and ${list.length - shown.length} more. Type "${which === "trusted" ? "trusted" : "rejected"}" to see all.`
                )
            );
        }
    };
    if (which !== "rejected") {
        show(
            "Trusted client certificates",
            trustedCertificates(cm),
            "",
            (c) => `valid to ${isoDate(c.x509.validTo)}${expiryNote(c.x509)}`
        );
    }
    if (which !== "trusted") {
        if (which === "both") print("");
        show(
            "Rejected client certificates",
            rejectedCertificates(cm),
            "  (a client with one of these certificates is refused)",
            (c) => {
                const r = refusals.get(thumbprints(c.x509).sha1);
                const when = r ? `refused ${r.time.toTimeString().slice(0, 8)}` : "refused before";
                return when;
            }
        );
    }
}

/** Write lines for each connection, certificate, session and push event. */
function attachEventLogs(server: OPCUAServer, certificateManager: OPCUACertificateManager): void {
    const channels = new Map<number, ChannelContext>();
    let stopping = false;
    process.on("SIGINT", () => {
        stopping = true;
    });
    // the user name of each request, to explain a refusal (the password is never kept)
    const pending = new Map<string, { kind: string; user?: string; client?: string }>();
    const key = (c: ServerSecureChannelLayer, handle: number): string => `${c.channelId}:${handle}`;
    const policyName = (uri: unknown): string => (uri ? String(uri).split("#")[1] || String(uri) : "None");
    const contextByRemote = (address?: string, port?: number): ChannelContext | undefined => {
        const wanted = formatAddress(address, port);
        return [...channels.values()].find((c) => c.address === wanted);
    };
    const certificateDetails = (x509: X509Certificate): string[] => {
        const t = thumbprints(x509);
        return [
            `Subject:            ${subjectOf(x509)}`,
            `Key:                ${keyTypeOf(x509)}`,
            `SHA-1 thumbprint:   ${bold(t.sha1)}`,
            `SHA-256 thumbprint: ${t.sha256}`
        ];
    };

    server.on("newChannel", (channel) => {
        const context: ChannelContext = {
            id: channel.channelId,
            address: formatAddress(channel.remoteAddress, channel.remotePort),
            start: Date.now(),
            requests: new Map(),
            total: 0,
            secured: false,
            failed: false
        };
        channels.set(channel.channelId, context);
        channel.on("abort", (err?: Error) => {
            context.abortReason = err?.message ?? "";
        });
        event(channel.channelId, mark.run(), `Connection from ${context.address} accepted. TCP and HELLO are done.`);
    });

    server.on("channelSecured", (channel) => {
        const context = channels.get(channel.channelId);
        const policy = policyName(channel.securityPolicy);
        const mode = MessageSecurityMode[channel.securityMode];
        if (context) context.secured = true;
        const der = channel.clientCertificate;
        if (!der || der.length === 0) {
            event(channel.channelId, mark.ok(), `Channel open. Security ${policy}, mode ${mode}. The client has no certificate.`);
            return;
        }
        const x509 = new X509Certificate(crypto_utils.split_der(der)[0]);
        const entry = findBySha1(trustedCertificates(certificateManager), thumbprints(x509).sha1);
        event(
            channel.channelId,
            mark.ok(),
            `Channel open. Security ${policy}, mode ${mode}. Client certificate ${entry ? `${entry.ref} (trusted)` : "is trusted"}.`,
            certificateDetails(x509)
        );
    });

    /** Explain a refused OpenSecureChannel: the reason, the certificate, the file, and what to do. */
    const reportRefusal = async (
        context: ChannelContext | undefined,
        address: string,
        status: string | undefined,
        reason: string,
        policy?: string,
        mode?: string,
        thumbprint?: string
    ): Promise<void> => {
        if (context) {
            if (context.refusalReported) return;
            context.refusalReported = true;
            context.failed = true;
        }
        const details: string[] = [];
        if (policy && policy !== "None") details.push(`Security asked: ${policy}, mode ${mode}`);
        if (status === "BadCertificateUntrusted" || /untrusted|not trusted/i.test(reason)) {
            // node-opcua writes the file in the rejected folder when it refuses the certificate
            const since = (context?.start ?? Date.now()) - 2000;
            const lookup = (): CertificateFile | undefined =>
                thumbprint
                    ? findCertificateFiles(certificateManager.rejectedFolder).find((c) => thumbprints(c.x509).sha1 === thumbprint)
                    : findCertificateFiles(certificateManager.rejectedFolder, since)[0];
            let found = lookup();
            if (!found) {
                await new Promise((resolve) => setTimeout(resolve, 400));
                found = lookup();
            }
            if (found) {
                refusals.set(thumbprints(found.x509).sha1, { address, time: new Date() });
                const entry = findBySha1(rejectedCertificates(certificateManager), thumbprints(found.x509).sha1);
                const ref = entry?.ref ?? "r?";
                details.push(...certificateDetails(found.x509));
                details.push("Rejected file:");
                details.push(dim(`  ${found.file}`));
                if (consoleInterface) {
                    details.push(
                        `Type ${bold(`trust ${ref}`)} to trust it (${bold(`show ${ref}`)} for details). Until then, each new connection with it is refused.`
                    );
                } else {
                    details.push("To trust it, move the file to this folder:");
                    details.push(dim(`  ${path.resolve(certificateManager.trustedFolder)}`));
                    details.push("In your shell, run:");
                    details.push(dim(`  ${moveCommand(found.file, certificateManager.trustedFolder)}`));
                    details.push("Until then, each new connection with it is refused.");
                }
                event(
                    context?.id,
                    mark.fail(),
                    red(`Client certificate not trusted: "${commonNameOf(found.x509)}", from ${address}. Refused.`),
                    details
                );
                return;
            }
            details.push("Reason: the client certificate is not trusted by this server.");
            details.push(`Look in the rejected folder: ${path.resolve(certificateManager.rejectedFolder)}`);
        } else if (status === "BadCertificateTimeInvalid") {
            details.push("Reason: the client certificate has expired, or it is not valid yet.");
            details.push("Trusting it will not help. The client needs a new certificate.");
        } else if (status === "BadCertificateRevoked") {
            details.push("Reason: the client certificate is revoked.");
            details.push("Trusting it will not help. The client needs a new certificate.");
        } else if (status === "BadSecurityPolicyRejected" || status === "BadSecurityModeRejected") {
            details.push("Reason: this server does not offer that security policy or mode.");
            details.push("Trusting a certificate will not help. The client must use a policy that this server offers.");
        } else if (status) {
            details.push(`Reason: the security check of the client failed (${status}).`);
            details.push("The certificate, the signature or the nonce is not valid.");
            details.push("Trusting the certificate will not help.");
        } else {
            details.push("Reason: the OpenSecureChannel request failed. node-opcua gave no status code.");
        }
        if (reason) details.push(dim(`Detail from node-opcua: ${reason}`));
        event(context?.id, mark.fail(), red(`Connection from ${address} REFUSED at OpenSecureChannel.`), details);
    };

    // node-opcua does not emit an event when it refuses the certificate of a client. It writes
    // a warning in its log. The server reads that warning here (setWarningLogger).
    certificateRefusalHook = (status: string, thumbprint?: string) => {
        const open = [...channels.values()].filter((c) => !c.secured && !c.refusalReported);
        const context = open[open.length - 1];
        void reportRefusal(context, context?.address ?? "?", status, "", undefined, undefined, thumbprint);
    };

    server.on("openSecureChannelFailure", (socketData, channelData) => {
        const context =
            (channelData.channelId ? channels.get(channelData.channelId) : undefined) ??
            contextByRemote(socketData.remoteAddress, socketData.remotePort);
        const reason = socketData.reason ?? "";
        const policy = channelData.securityPolicy ? policyName(channelData.securityPolicy) : undefined;
        const mode = channelData.securityMode !== undefined ? MessageSecurityMode[channelData.securityMode] : undefined;
        const status = /Bad[A-Za-z]+/.exec(reason)?.[0];
        void reportRefusal(context, formatAddress(socketData.remoteAddress, socketData.remotePort), status, reason, policy, mode);
    });

    server.on("connectionRefused", (socketData) => {
        event(
            undefined,
            mark.fail(),
            red(`Connection from ${formatAddress(socketData.remoteAddress, socketData.remotePort)} refused: ${socketData.reason}`)
        );
    });

    const closeReason = (context: ChannelContext): string => {
        const text = context.abortReason ?? "";
        if (stopping) return "the server is stopping.";
        if (context.failed) return "the server refused the OpenSecureChannel and closed the connection.";
        if (/closed the Server SecureChannel/i.test(text)) {
            return context.failed
                ? "the server closed it after the refusal."
                : "the client sent CloseSecureChannel (normal close).";
        }
        if (/abruptly|ECONNRESET|socket/i.test(text)) {
            return "the client closed the connection.";
        }
        if (/timeout/i.test(text)) return `timeout. ${text}`;
        return text ? `error: ${text}` : "not known (node-opcua gave no reason).";
    };

    const purpose = (context: ChannelContext): string | undefined => {
        const names = [...context.requests.keys()];
        if (!context.secured && names.length > 0 && names.every((n) => n === "GetEndpoints" || n === "FindServers")) {
            return `Security None. The client read the list of endpoints (${names.join(", ")}). This is normal before a secure connection.`;
        }
        if (!context.secured && context.total === 0 && !context.failed) {
            return "The client opened the connection and closed it, with no request.";
        }
        return undefined;
    };

    server.on("closeChannel", (channel) => {
        const context = channels.get(channel.channelId);
        channels.delete(channel.channelId);
        if (!context) return;
        // the services of the session first, then all the others, grouped
        const MAIN = ["GetEndpoints", "FindServers", "CreateSession", "ActivateSession", "CloseSession"];
        const entries = [...context.requests.entries()];
        const counts = [...entries.filter(([n]) => MAIN.includes(n)), ...entries.filter(([n]) => !MAIN.includes(n))]
            .map(([name, n]) => `${name} ${n}`)
            .join(", ");
        const details = [`Reason: ${closeReason(context)}`, `Requests: ${context.total}${counts ? ` (${counts})` : ""}`];
        const why = purpose(context);
        if (why) details.unshift(why);
        event(context.id, dim("-"), `Channel closed after ${formatDuration(Date.now() - context.start)}.`, details);
    });

    server.on("request", (request, channel) => {
        const name = request.constructor.name.replace(/Request$/, "");
        const context = channels.get(channel.channelId);
        if (context) {
            context.total++;
            context.requests.set(name, (context.requests.get(name) ?? 0) + 1);
            if ((name === "GetEndpoints" || name === "FindServers") && context.requests.get(name) === 1) {
                event(channel.channelId, mark.run(), `${name}: the client asks for the list of endpoints.`);
            }
        }
        if (name === "ActivateSession" || name === "CreateSession") {
            const token = (request as unknown as { userIdentityToken?: { constructor: { name: string }; userName?: string } })
                .userIdentityToken;
            let user: string | undefined;
            if (token?.constructor.name === "UserNameIdentityToken") user = token.userName ?? undefined;
            else if (token?.constructor.name === "AnonymousIdentityToken") user = "(anonymous)";
            else if (token?.constructor.name === "X509IdentityToken") user = "(X509 certificate)";
            const client = (request as unknown as { clientDescription?: { applicationName?: { text?: string | null } } })
                .clientDescription?.applicationName?.text;
            pending.set(key(channel, request.requestHeader.requestHandle), { kind: name, user, client: client ?? undefined });
        }
    });

    server.on("response", (response, channel) => {
        const handle = response.responseHeader.requestHandle;
        const info = pending.get(key(channel, handle));
        if (!info) return;
        pending.delete(key(channel, handle));
        const status = response.responseHeader.serviceResult;
        if (info.kind === "CreateSession" && status.isGood()) {
            const id = (response as unknown as { sessionId: { toString(): string } }).sessionId.toString();
            sessions.set(id, { channelId: channel.channelId, client: info.client ?? "?", start: Date.now() });
            event(channel.channelId, mark.run(), `CreateSession: client "${info.client ?? "?"}".`);
            return;
        }
        if (status.isGood()) return;
        if (info.kind === "ActivateSession") {
            const user = info.user ?? "?";
            let reason = refusalReasons.get(user);
            refusalReasons.delete(user);
            if (!reason) {
                if (user === "(anonymous)") reason = "anonymous users are not allowed";
                else if (user === "(X509 certificate)")
                    reason = "the user certificate is not trusted or its signature is not valid";
                else reason = "the user identity token is not accepted";
            }
            event(channel.channelId, mark.fail(), red(`Session REFUSED: user "${user}", ${reason}.`), [
                `Status: ${status.name}`,
                `Client: ${formatAddress(channel.remoteAddress, channel.remotePort)}`
            ]);
        } else {
            event(channel.channelId, mark.fail(), red(`CreateSession refused. Status ${status.name}.`));
        }
    });

    const clientName = (session: ServerSession): string => session.clientDescription?.applicationName?.text ?? "unknown";

    server.on("session_activated", (session, token) => {
        const id = session.nodeId.toString();
        const user = (token as unknown as { userName?: string }).userName ?? "(anonymous)";
        const info = sessions.get(id) ?? { client: clientName(session), start: Date.now() };
        info.user = user;
        info.client = clientName(session);
        sessions.set(id, info);
        event(info.channelId, mark.ok(), `Session open. User "${user}", client "${info.client}".`, [`Roles: ${rolesOf(user)}`]);
    });

    server.on("session_closed", (session) => {
        const id = session.nodeId.toString();
        const info = sessions.get(id);
        sessions.delete(id);
        event(
            info?.channelId,
            dim("-"),
            `Session closed. User "${info?.user ?? "none (never activated)"}", client "${info?.client ?? clientName(session)}".`,
            info ? [`The session lasted ${formatDuration(Date.now() - info.start)}.`] : []
        );
    });

    // Push certificate management (events of the server configuration)
    const emitter = server as unknown as EventEmitter;
    emitter.on("CertificateAboutToChange", () =>
        event(undefined, mark.warn(), yellow("Push: the server certificate is about to change."))
    );
    emitter.on("CertificateChanged", () =>
        event(undefined, mark.ok(), "Push: the server certificate changed. New connections use the new certificate.")
    );
    emitter.on("applyChangesCompleted", () => event(undefined, mark.ok(), "Push: ApplyChanges is complete."));
}

// ---- The console of the operator ----

function startConsole(certificateManager: OPCUACertificateManager, stop: () => Promise<void>): void {
    const rl = readline.createInterface({
        input: process.stdin,
        output: process.stdout.isTTY ? process.stdout : undefined,
        prompt: "> "
    });
    consoleInterface = rl;

    /** Find a certificate by its reference: r1, r2 (rejected) or t1, t2 (trusted). */
    const pick = (arg: string | undefined, letter: "t" | "r"): ListedCertificate | undefined => {
        const wanted = (arg ?? "").toLowerCase();
        const ref = /^[0-9]+$/.test(wanted) ? `${letter}${wanted}` : wanted;
        const list = [...rejectedCertificates(certificateManager), ...trustedCertificates(certificateManager)];
        const entry =
            list.find((c) => c.ref === ref) ??
            (wanted.length >= 6 ? list.find((c) => thumbprints(c.x509).sha1.startsWith(wanted)) : undefined);
        if (!entry) print(`  ${mark.fail()} There is no certificate "${arg ?? ""}". Type "rejected" or "trusted".`);
        return entry;
    };

    const commands: Record<string, (arg?: string) => Promise<void> | void> = {
        help: () => {
            for (const line of [
                "  help               this list",
                "  rejected           the refused client certificates (r1, r2, ...)",
                "  trusted            the trusted client certificates (t1, t2, ...)",
                "  show <r1|t1>       the details of a certificate",
                "  trust <r1>         trust a refused certificate",
                "  untrust <t1>       remove the trust (the certificate goes back to the rejected list)",
                "  sessions           the open sessions",
                "  users              the users and their roles",
                "  quit               stop the server",
                "  This console works on the application certificates only, not on the user certificates.",
                "  It is for the demo. A real installation uses push management or a GDS."
            ]) {
                print(line);
            }
        },
        rejected: () => printLists(certificateManager, "rejected", true),
        trusted: () => printLists(certificateManager, "trusted", true),
        show: (arg) => {
            const entry = pick(arg, "r");
            if (!entry) return;
            const refusal = refusals.get(thumbprints(entry.x509).sha1);
            for (const line of box(
                `Certificate ${entry.ref}`,
                certificateLines(entry.x509, refusal?.address ?? "a file in the PKI folder")
            )) {
                print(`  ${line}`);
            }
            print(dim(`  ${entry.file}`));
            if (entry.ref.startsWith("r")) {
                print(`  To trust it by hand, move the file to this folder:`);
                print(dim(`    ${path.resolve(certificateManager.trustedFolder)}`));
                print(`  In your shell, run:`);
                print(dim(`    ${moveCommand(entry.file, certificateManager.trustedFolder)}`));
                print(`  Or type ${bold(`trust ${entry.ref}`)}.`);
            }
        },
        trust: async (arg) => {
            const entry = pick(arg, "r");
            if (!entry) return;
            if (entry.ref.startsWith("t")) {
                print(`  ${mark.warn()} ${entry.ref} is trusted already.`);
                return;
            }
            const t = thumbprints(entry.x509).sha1;
            await certificateManager.trustCertificate(entry.x509.raw);
            const stored = findBySha1(trustedCertificates(certificateManager), t);
            print(`  ${mark.ok()} ${green("Trusted.")} ${subjectOf(entry.x509)}, SHA-1 ${t}`);
            print(dim(`  Stored in: ${stored?.file ?? path.resolve(certificateManager.trustedFolder)}`));
            print(`  The client can connect again. The lists now:`);
            printLists(certificateManager);
        },
        untrust: async (arg) => {
            const entry = pick(arg, "t");
            if (!entry) return;
            if (entry.ref.startsWith("r")) {
                print(`  ${mark.warn()} ${entry.ref} is not trusted. Type "trusted" to see the trusted list.`);
                return;
            }
            await certificateManager.rejectCertificate(entry.x509.raw);
            print(`  ${mark.ok()} ${green("Trust removed.")} ${subjectOf(entry.x509)}, SHA-1 ${thumbprints(entry.x509).sha1}`);
            print("  The certificate is back in the rejected list. The lists now:");
            printLists(certificateManager);
        },
        sessions: () => {
            if (sessions.size === 0) {
                print("  No open session.");
                return;
            }
            for (const line of table(
                [...sessions.values()].map((s) => [
                    s.channelId === undefined ? "[--]" : `[ch ${s.channelId}]`,
                    s.user ?? "(not active)",
                    s.client,
                    `open for ${formatDuration(Date.now() - s.start)}`
                ])
            )) {
                print(line);
            }
        },
        users: () => {
            for (const user of ["admin", "operator"]) print(`  ${user.padEnd(10)} ${rolesOf(user)}`);
            print("  Anonymous users are refused. The passwords are never shown.");
        },
        quit: async () => {
            rl.close();
            await stop();
        }
    };
    commands.exit = commands.quit;

    rl.on("line", (input) => {
        // without a terminal (a test), the typed line is not shown by the terminal: show it
        if (!process.stdout.isTTY) console.log(`> ${input}`);
        const [name, arg] = input.trim().split(/\s+/);
        if (name) {
            const run = commands[name];
            if (!run) {
                print(`  ${mark.fail()} Unknown command "${name}". Type "help".`);
            } else {
                Promise.resolve(run(arg))
                    .catch((err: Error) => print(`  ${mark.fail()} ${err.message}`))
                    .finally(() => rl.prompt(true));
                return;
            }
        }
        rl.prompt(true);
    });
    rl.on("SIGINT", () => {
        void stop();
    });
    // the end of the input (Ctrl+D, or the end of a pipe) does not stop the server
    rl.on("close", () => {
        consoleInterface = undefined;
    });
    rl.prompt();
}

async function main(): Promise<void> {
    const certificateManager = new OPCUACertificateManager({
        rootFolder: pkiFolder,
        // An unknown client certificate is refused. It is kept in the "rejected" folder.
        automaticallyAcceptUnknownCertificate: false
    });
    await certificateManager.initialize();
    const userCertificateManager = new OPCUACertificateManager({
        rootFolder: userPkiFolder,
        automaticallyAcceptUnknownCertificate: false
    });
    await userCertificateManager.initialize();

    const server = new OPCUAServer({
        port: PORT,
        resourcePath: "/UA/EccDemo",
        serverInfo: { applicationName: { text: "ECC demo server" } },
        nodeset_filename: [nodesets.standard],

        securityPolicies,
        securityModes: [MessageSecurityMode.None, MessageSecurityMode.Sign, MessageSecurityMode.SignAndEncrypt],

        // With the P-256 policies in the list above, the server makes a P-256
        // certificate in a second slot of this certificate store (and keeps the RSA one).
        serverCertificateManager: certificateManager,
        userCertificateManager,

        allowAnonymous: false,
        userManager
    });

    await server.initialize();
    attachEventLogs(server, certificateManager);

    // Push certificate management: GetCertificates, CreateSigningRequest,
    // UpdateCertificate, ApplyChanges and the trust lists.
    await installPushCertificateManagementOnServer(server);

    // The address space
    const addressSpace = server.engine.addressSpace;
    if (!addressSpace) {
        throw new Error("the server has no address space");
    }
    // A fixed URI, the same on every computer: a client finds the namespace index from it.
    const namespace = addressSpace.registerNamespace(DEMO_NAMESPACE_URI);
    const demoFolder = namespace.addFolder(addressSpace.rootFolder.objects, { browseName: "Demo", nodeId: "s=Demo" });

    let counter = 0;
    const counterNode = namespace.addVariable({
        componentOf: demoFolder,
        browseName: "Counter",
        nodeId: "s=Demo.Counter",
        dataType: "Int32",
        minimumSamplingInterval: 1000,
        value: { get: () => new Variant({ dataType: DataType.Int32, value: counter }) }
    });

    const temperatureNode = namespace.addVariable({
        componentOf: demoFolder,
        browseName: "Temperature",
        nodeId: "s=Demo.Temperature",
        dataType: "Double",
        minimumSamplingInterval: 1000,
        value: {
            // a slow wave between 15 and 25 degrees
            get: () => new Variant({ dataType: DataType.Double, value: 20 + 5 * Math.sin(Date.now() / 10_000) })
        }
    });

    const timer = setInterval(() => {
        counter++;
    }, 1000);

    await server.start();

    // ---- What a person needs to know ----
    title(`ECC demo server   ${mark.ok()} ${green("running")}`);
    console.log(`  Endpoint URL: ${bold(server.getEndpointUrl())}`);
    console.log(`  ${mark.warn()} ${yellow("The ECC security policies are experimental.")}`);

    section("Certificates of this server (compare these thumbprints with the client prompt)");
    for (const { file, x509 } of findCertificateFiles(path.join(certificateManager.rootDir, "own"))) {
        const t = thumbprints(x509);
        console.log(`  ${bold(keyTypeOf(x509))}   valid to ${isoDate(x509.validTo)}${expiryNote(x509)}`);
        console.log(`    SHA-1 thumbprint:   ${bold(t.sha1)}`);
        console.log(`    SHA-256 thumbprint: ${bold(t.sha256)}`);
        console.log(dim(`    ${file}`));
    }

    section("PKI folders");
    const printPki = (name: string, cm: OPCUACertificateManager): void => {
        console.log(`  ${bold(name)}`);
        keyValue("Own certificates", path.resolve(cm.ownCertFolder), 28, 4);
        keyValue("Trusted certificates", path.resolve(cm.trustedFolder), 28, 4);
        keyValue("Rejected certificates", path.resolve(cm.rejectedFolder), 28, 4);
        keyValue("Issuers (CA) certificates", path.resolve(cm.issuersCertFolder), 28, 4);
        keyValue("Issuers (CA) CRLs", path.resolve(cm.issuersCrlFolder), 28, 4);
        keyValue("Trusted CRLs", path.resolve(cm.crlFolder), 28, 4);
    };
    printPki("Application certificates (clients and servers)", certificateManager);
    console.log("");
    printPki("User certificates", userCertificateManager);
    console.log("");
    console.log("  An unknown client certificate is refused, and kept in its rejected folder.");
    console.log("  To trust a client, move its file from the rejected folder to the trusted folder.");
    console.log("");
    printLists(certificateManager);

    section("Endpoints");
    const rows: string[][] = [["Policy", "Mode", "Key", "User tokens"]];
    for (const endpoint of server.endpoints) {
        for (const description of endpoint.endpointDescriptions()) {
            const policy = description.securityPolicyUri?.split("#")[1] ?? "?";
            const mode = MessageSecurityMode[description.securityMode];
            const certificate = description.serverCertificate;
            let key = "none";
            if (description.securityMode !== MessageSecurityMode.None && certificate && certificate.length > 0) {
                key = keyTypeOf(new X509Certificate(crypto_utils.split_der(certificate)[0])).split(" ")[0];
            }
            const tokens = [...new Set((description.userIdentityTokens ?? []).map((t) => UserTokenType[t.tokenType]))].join(", ");
            rows.push([policy, mode, key, tokens || "none"]);
        }
    }
    const [head, ...body] = table(rows);
    console.log(bold(head));
    for (const line of body) console.log(line);

    section("Users");
    const defaultAdmin = adminPassword === DEFAULT_ADMIN_PASSWORD;
    const defaultOperator = operatorPassword === DEFAULT_OPERATOR_PASSWORD;
    const passwordState = (isDefault: boolean, variable: string): string =>
        isDefault ? `${mark.warn()} ${yellow(`default password (set ${variable})`)}` : `${mark.ok()} password set by ${variable}`;
    for (const line of table([
        ["admin", "SecurityAdmin role, can push certificates", passwordState(defaultAdmin, "DEMO_ADMIN_PASSWORD")],
        ["operator", "no SecurityAdmin role", passwordState(defaultOperator, "DEMO_OPERATOR_PASSWORD")]
    ])) {
        console.log(line);
    }
    console.log("  The endpoints accept the user name token and the certificate token. Anonymous users are refused.");

    section("Address space");
    keyValue("Namespace URI", `${bold(DEMO_NAMESPACE_URI)}  (index ${namespace.index} now; a client must find it from the URI)`);
    const [nodeHead, ...nodeBody] = table([
        ["Node", "NodeId", "BrowseName", "Type"],
        ["Demo folder", demoFolder.nodeId.toString(), demoFolder.browseName.toString(), "Folder"],
        ["Counter", counterNode.nodeId.toString(), counterNode.browseName.toString(), "Int32, +1 each second"],
        ["Temperature", temperatureNode.nodeId.toString(), temperatureNode.browseName.toString(), "Double, 15 to 25"]
    ]);
    console.log(bold(nodeHead));
    for (const line of nodeBody) console.log(line);
    console.log(`  Browse path: /Objects/${demoFolder.browseName.toString()}/${counterNode.browseName.toString()}`);

    let stopping = false;
    const stop = async (): Promise<void> => {
        if (stopping) return;
        stopping = true;
        console.log("\nStopping the server...");
        clearInterval(timer);
        await server.shutdown();
        await certificateManager.dispose();
        await userCertificateManager.dispose();
        console.log("Server stopped.");
        process.exit(0);
    };
    process.on("SIGINT", stop);
    process.on("SIGTERM", stop);

    const wantConsole = process.env.DEMO_CONSOLE !== "0" && (process.stdin.isTTY || process.env.DEMO_FORCE_CONSOLE === "1");
    console.log("");
    if (wantConsole) {
        console.log(dim("Demo console: type help for the commands. A real installation uses push management or a GDS."));
        console.log(dim("Press Ctrl+C to stop the server. The lines below show each connection."));
        console.log(dim("node-opcua does not tell if a client sent CloseSecureChannel before it closed the socket."));
        console.log("");
        startConsole(certificateManager, stop);
    } else {
        console.log(dim("Press Ctrl+C to stop the server. The lines below show each connection."));
        console.log("");
    }
}

main().catch((err) => {
    console.error("Fatal:", err);
    process.exit(1);
});

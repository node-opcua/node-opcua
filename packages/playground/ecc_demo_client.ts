/**
 * Playground: a client that connects to the ECC demo server (ecc_demo_server.ts)
 * with an elliptic curve (ECC) security policy.
 *
 * What it does:
 *  - It uses the policy ECC_nistP256_AesGcm and the mode SignAndEncrypt.
 *  - It needs its own application certificate with a P-256 key. The client
 *    makes this certificate by itself at the first start, because an ECC policy
 *    is set in securityPolicy. It stays in the PKI folder between runs.
 *  - It does not trust a server certificate by default. When the server
 *    certificate is not trusted, the client shows it and asks if you want to
 *    trust it. The default answer is No. See DEMO_TRUST_SERVER for a script.
 *  - It logs in as the user "operator", finds the namespace of the demo nodes
 *    from its URI, reads Counter and Temperature, and watches Counter for
 *    about 10 seconds.
 *  - It prints a numbered line for each step, and a summary at the end.
 *
 * The secure channel renews its keys before its security token ends (at 75% of
 * the token lifetime). With an ECC policy, each renewal makes a new temporary
 * key pair, so a key that is stolen later cannot open the traffic of an earlier
 * period (forward secrecy). The client prints one line for each renewal.
 *
 * The ECC policies are Experimental. See EXPERIMENTAL.md at the root of the
 * repository.
 *
 * Run it (the demo server must run first):
 *
 *   npx tsx ecc_demo_client.ts
 *
 * Environment variables: DEMO_ENDPOINT (default opc.tcp://localhost:26560/UA/EccDemo),
 * DEMO_OPERATOR_PASSWORD (same default as the server), DEMO_TRUST_SERVER (the
 * SHA-1 thumbprint of the server certificate to trust without a question),
 * DEMO_TOKEN_LIFETIME (security token lifetime in ms, at least 2500; the server
 * can grant less), DEMO_WATCH (watch time in seconds, default 10),
 * DEMO_VERBOSE=1 (show the internal logs of node-opcua and the raw error),
 * NO_COLOR=1 (no colour) and FORCE_COLOR=1 (colour without a terminal).
 *
 * Stop it early with Ctrl+C.
 */
import { X509Certificate } from "node:crypto";
import net from "node:net";
import path from "node:path";
import readline from "node:readline/promises";
import { fileURLToPath } from "node:url";

import {
    AttributeIds,
    type ClientSession,
    type ClientSubscription,
    crypto_utils,
    MessageSecurityMode,
    OPCUACertificateManager,
    OPCUAClient,
    SecurityPolicy,
    setDebugLogger,
    setErrorLogger,
    setWarningLogger,
    TimestampsToReturn,
    UserTokenType
} from "node-opcua";
import {
    bold,
    box,
    certificateLines,
    dim,
    findCertificateFiles,
    formatDuration,
    green,
    keyTypeOf,
    keyValue,
    mark,
    moveCommand,
    red,
    thumbprints,
    title,
    yellow
} from "./ecc_demo_ui.js";

const verbose = process.env.DEMO_VERBOSE === "1";
if (!verbose) {
    // Hide the internal warning, error and debug lines of node-opcua.
    const hide = (): void => undefined;
    setWarningLogger(hide);
    setErrorLogger(hide);
    setDebugLogger(hide);
}

const endpointUrl = process.env.DEMO_ENDPOINT ?? "opc.tcp://localhost:26560/UA/EccDemo";

const DEFAULT_OPERATOR_PASSWORD = "demo-operator-password";
const operatorPassword = process.env.DEMO_OPERATOR_PASSWORD ?? DEFAULT_OPERATOR_PASSWORD;

// The server gives this namespace an index. The index can change, the URI does not.
const DEMO_NAMESPACE_URI = "urn:sterfive:ecc-demo";

function readNumber(name: string, minimum: number, maximum: number, what: string): number | undefined {
    const text = process.env[name];
    if (text === undefined || text === "") return undefined;
    const value = Number(text);
    if (!Number.isInteger(value) || value < minimum || value > maximum) {
        console.log(`${name} is not valid: "${text}". ${what}`);
        process.exit(1);
    }
    return value;
}
const requestedTokenLifetime = readNumber(
    "DEMO_TOKEN_LIFETIME",
    2500,
    86_400_000,
    "Use a number of milliseconds, 2500 or more. The server makes a shorter lifetime longer."
);
const WATCH_TIME_MS = (readNumber("DEMO_WATCH", 1, 3600, "Use a number of seconds, from 1 to 3600.") ?? 10) * 1000;
const TOTAL_STEPS = 7;

const here = path.dirname(fileURLToPath(import.meta.url));
// This folder is ignored by git (see .gitignore of the repository).
const pkiFolder = path.join(here, "PKI", "ecc_demo_client");

function step(n: number, markText: string, text: string): void {
    console.log(`${dim(`[${n}/${TOTAL_STEPS}]`)} ${markText} ${text}`);
}
function detail(text: string): void {
    console.log(`        ${text}`);
}

/** What the client knows about the run. It is printed at the end, also after a failure. */
const summary = {
    server: endpointUrl,
    serverApplication: undefined as string | undefined,
    security: "ECC_nistP256_AesGcm, SignAndEncrypt",
    serverCertificate: undefined as X509Certificate | undefined,
    serverTrust: undefined as string | undefined,
    clientCertificate: undefined as { x509: X509Certificate; file: string } | undefined,
    user: "operator (user name token)",
    namespace: undefined as string | undefined,
    reads: undefined as string | undefined,
    changes: [] as number[],
    tokenIds: [] as number[],
    tokenLifetimeMs: undefined as number | undefined,
    watchSeconds: 0,
    connectMs: undefined as number | undefined,
    sessionStart: undefined as number | undefined,
    sessionMs: undefined as number | undefined,
    failedStep: undefined as string | undefined,
    result: "not finished"
};

function printSummary(): void {
    const t = (x509?: X509Certificate): string =>
        x509 ? `${keyTypeOf(x509).split(" ")[0]}, SHA-1 ${thumbprints(x509).sha1}` : "not known";
    const rows: [string, string][] = [
        ["Server", `${summary.server}${summary.serverApplication ? `, application ${summary.serverApplication}` : ""}`],
        ["Security", summary.security],
        ["Server cert", `${t(summary.serverCertificate)}${summary.serverTrust ? ` (trusted: ${summary.serverTrust})` : ""}`],
        ["Client cert", t(summary.clientCertificate?.x509)],
        ["", summary.clientCertificate ? dim(summary.clientCertificate.file) : ""],
        ["User", summary.user],
        ["Namespace", summary.namespace ?? "not found"],
        ["Reads", summary.reads ?? "none"],
        [
            "Subscription",
            summary.changes.length > 0
                ? `${summary.changes.length} changes of Counter in ${summary.watchSeconds.toFixed(0)} s (first ${summary.changes[0]}, last ${summary.changes[summary.changes.length - 1]})`
                : "none"
        ],
        [
            "Key renewals",
            summary.tokenIds.length > 0
                ? `${summary.tokenIds.length - 1} (tokens ${summary.tokenIds[0]}..${summary.tokenIds[summary.tokenIds.length - 1]}), lifetime ${((summary.tokenLifetimeMs ?? 0) / 1000).toFixed(0)} s`
                : "none"
        ],
        [
            "Duration",
            `connect ${summary.connectMs === undefined ? "-" : formatDuration(summary.connectMs)}, session ${summary.sessionMs === undefined ? "-" : formatDuration(summary.sessionMs)}`
        ],
        [
            "Result",
            summary.result === "OK"
                ? `${mark.ok()} ${green("OK")}`
                : `${mark.fail()} ${red(summary.result)}${summary.failedStep ? ` (${summary.failedStep})` : ""}`
        ]
    ];
    const lines = rows.filter(([, v]) => v !== "").map(([k, v]) => (k === "" ? `${" ".repeat(14)}${v}` : `${k.padEnd(14)}${v}`));
    console.log("");
    for (const line of box("Session summary", lines)) console.log(line);
    process.exitCode = summary.result === "OK" ? 0 : 1;
}

const certificateKey = (x509: X509Certificate): string => thumbprints(x509).sha1;

/** The certificate that the chosen policy uses: the P-256 one. */
function findClientCertificate(certificateManager: OPCUACertificateManager): { x509: X509Certificate; file: string } | undefined {
    const own = path.resolve(certificateManager.rootDir, "own");
    return findCertificateFiles(own).find((c) => c.x509.publicKey.asymmetricKeyType === "ec");
}

type Failure = "server-not-running" | "server-not-trusted" | "client-refused" | "other";

function errorText(err: unknown): string {
    const e = err as { message?: string; statusCode?: { name?: string } };
    return `${e.statusCode?.name ?? ""} ${e.message ?? String(err)}`;
}

function classifyConnectError(err: unknown, serverCertificateRejected: boolean): Failure {
    const text = errorText(err);
    if (/ECONNREFUSED|ENOTFOUND|EHOSTUNREACH|ETIMEDOUT/.test(text)) return "server-not-running";
    if (serverCertificateRejected || /server certificate verification failed/i.test(text)) return "server-not-trusted";
    if (
        /BadCertificate|BadSecurityChecksFailed|BadSecurityPolicyRejected|disconnected|ECONNRESET|socket closed|closed by the server|Premature end/i.test(
            text
        )
    ) {
        return "client-refused";
    }
    return "other";
}

/** Tell if something listens at the host and port of the endpoint URL. */
function isServerListening(url: string): Promise<boolean> {
    return new Promise((resolve) => {
        const u = new URL(url);
        const socket = net.createConnection({ host: u.hostname, port: Number(u.port || 4840), timeout: 3000 });
        socket.once("connect", () => {
            socket.destroy();
            resolve(true);
        });
        socket.once("error", () => resolve(false));
        socket.once("timeout", () => {
            socket.destroy();
            resolve(false);
        });
    });
}

/** Ask the user for a trust decision. The default is No. */
async function askTrust(): Promise<"prompt" | "no"> {
    if (!process.stdin.isTTY && process.env.DEMO_FORCE_PROMPT !== "1") {
        return "no";
    }
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    try {
        const answer = (await rl.question(`${bold("Trust this server certificate and continue? [y/N] ")}`)).trim().toLowerCase();
        return answer === "y" || answer === "yes" ? "prompt" : "no";
    } finally {
        rl.close();
    }
}

async function main(): Promise<void> {
    title("ECC demo client");
    const certificateManager = new OPCUACertificateManager({
        rootFolder: pkiFolder,
        // An unknown server certificate is refused. It is kept in the "rejected" folder.
        automaticallyAcceptUnknownCertificate: false
    });
    await certificateManager.initialize();
    const rejectedFolder = certificateManager.rejectedFolder;
    const trustedFolder = certificateManager.trustedFolder;

    console.log(`  Server: ${bold(endpointUrl)}`);
    console.log("  PKI folders of this client (all paths are full paths):");
    keyValue("Own certificates", path.resolve(certificateManager.ownCertFolder), 28, 4);
    keyValue("Trusted certificates", path.resolve(trustedFolder), 28, 4);
    keyValue("Rejected certificates", path.resolve(rejectedFolder), 28, 4);
    keyValue("Issuers (CA) certificates", path.resolve(certificateManager.issuersCertFolder), 28, 4);
    keyValue("Issuers (CA) CRLs", path.resolve(certificateManager.issuersCrlFolder), 28, 4);
    keyValue("Trusted CRLs", path.resolve(certificateManager.crlFolder), 28, 4);
    console.log("");

    const client = OPCUAClient.create({
        applicationName: "ECC demo client",
        clientCertificateManager: certificateManager,
        // With an ECC policy, the client makes a P-256 certificate when it has none.
        securityPolicy: SecurityPolicy.ECC_nistP256_AesGcm,
        securityMode: MessageSecurityMode.SignAndEncrypt,
        connectionStrategy: { maxRetry: 0 },
        ...(requestedTokenLifetime ? { defaultSecureTokenLifetime: requestedTokenLifetime } : {}),
        endpointMustExist: false
    });

    // ---- Security token: the first token, and each renewal ----
    const hhmmss = (ms: number): string => new Date(ms).toTimeString().slice(0, 8);
    const nextRenewal = (token: { revisedLifetime: number }): string => hhmmss(Date.now() + token.revisedLifetime * 0.75);
    let firstTokenLine: string | undefined;
    client.on("secure_channel_created", (channel) => {
        channel.on("security_token_created", (token) => {
            if (summary.tokenIds.length > 0) return; // a renewal is shown by security_token_renewed
            summary.tokenIds.push(token.tokenId);
            summary.tokenLifetimeMs = token.revisedLifetime;
            const asked = requestedTokenLifetime ?? client.defaultSecureTokenLifetime;
            firstTokenLine = `Security token ${token.tokenId}. Lifetime ${(token.revisedLifetime / 1000).toFixed(0)} s (asked ${(asked / 1000).toFixed(0)} s). Next key renewal at about ${nextRenewal(token)}.`;
        });
    });
    client.on("security_token_renewed", (_channel, token) => {
        if (!summary.tokenIds.includes(token.tokenId)) summary.tokenIds.push(token.tokenId);
        summary.tokenLifetimeMs = token.revisedLifetime;
        const how = SecurityPolicy.ECC_nistP256_AesGcm.includes("ECC") ? "New ephemeral ECDH key (ECC policy)." : "New nonces.";
        detail(`${mark.ok()} Keys renewed: token ${token.tokenId}. ${how} Next renewal at about ${nextRenewal(token)}.`);
    });
    if (verbose) {
        client.on("lifetime_75", (token) => detail(dim(`lifetime_75: token ${token.tokenId} is at 75% of its lifetime.`)));
    }

    let session: ClientSession | undefined;
    let subscription: ClientSubscription | undefined;
    let stopping = false;
    let stopWatching: (() => void) | undefined;

    const closeAll = async (): Promise<void> => {
        try {
            if (subscription) await subscription.terminate();
            if (session) await session.close();
            await client.disconnect();
        } catch (err) {
            if (verbose) console.log(`Error while closing: ${(err as Error).message}`);
        }
        await certificateManager.dispose();
    };

    process.on("SIGINT", () => {
        if (stopping) return;
        stopping = true;
        console.log("\nStopping the client...");
        if (stopWatching) {
            stopWatching();
            return;
        }
        summary.result = "stopped with Ctrl+C";
        printSummary();
        process.exit(1);
    });

    // ---- Step 1: the client certificate. The ECC policy uses the P-256 certificate. ----
    let own = findClientCertificate(certificateManager);
    const existed = own !== undefined;
    summary.clientCertificate = own;
    step(
        1,
        existed ? mark.ok() : mark.run(),
        `Client certificate for ECC_nistP256_AesGcm (P-256 key): ${existed ? "found." : "it will be made at connect."}`
    );
    if (own) {
        detail(dim(path.resolve(own.file)));
        detail(`SHA-1 thumbprint:   ${bold(thumbprints(own.x509).sha1)}`);
        detail(`SHA-256 thumbprint: ${thumbprints(own.x509).sha256}`);
    }
    const refreshClientCertificate = (): void => {
        const found = findClientCertificate(certificateManager);
        if (found && !own) {
            own = found;
            summary.clientCertificate = found;
            step(1, mark.ok(), "Client certificate made now (P-256 key).");
            detail(dim(path.resolve(found.file)));
            detail(`SHA-1 thumbprint:   ${bold(thumbprints(found.x509).sha1)}`);
            detail(`SHA-256 thumbprint: ${thumbprints(found.x509).sha256}`);
        }
        if (found) {
            own = found;
            summary.clientCertificate = found;
        }
    };

    // ---- Steps 2, 3 and 4: connect, check the server certificate, open the secure channel ----
    step(2, mark.run(), `Connect to ${endpointUrl}`);
    detail("Security policy ECC_nistP256_AesGcm, mode SignAndEncrypt.");
    let trustedHow: string | undefined = "already";
    const connectStart = Date.now();
    let promptMs = 0; // the time that a person takes to answer a question is not connect time
    for (;;) {
        try {
            await client.connect(endpointUrl);
            summary.connectMs = Date.now() - connectStart - promptMs;
            summary.serverTrust = trustedHow;
            break;
        } catch (err) {
            summary.connectMs = Date.now() - connectStart - promptMs;
            refreshClientCertificate();
            // the newest file of the rejected folder is the server certificate (an old file is kept as it is)
            const rejectedNow = findCertificateFiles(rejectedFolder);
            let kind = classifyConnectError(err, false);
            if (kind === "other" && !(await isServerListening(endpointUrl))) kind = "server-not-running";
            console.log("");
            if (kind === "server-not-running") {
                step(2, mark.fail(), red(`No server answers at ${endpointUrl}. Start the demo server first.`));
                summary.failedStep = "step 2";
                summary.result = "the server is not running";
            } else if (kind === "server-not-trusted") {
                const server = rejectedNow[0];
                summary.serverCertificate = server.x509;
                step(2, mark.ok(), "The server answered. It sent its certificate.");
                step(3, mark.fail(), red("Check the server certificate -> NOT trusted."));
                console.log("");
                const wanted = process.env.DEMO_TRUST_SERVER?.replace(/[^0-9a-fA-F]/g, "").toLowerCase();
                for (const line of box(
                    "The server certificate is not trusted by this client",
                    certificateLines(server.x509, endpointUrl)
                )) {
                    console.log(line);
                }
                console.log("The client put the certificate in its rejected folder:");
                detail(dim(path.resolve(server.file)));
                console.log("Compare the SHA-1 thumbprint with the one that the server shows at its start, before you say yes.");
                let how: string | undefined;
                if (wanted !== undefined && wanted !== "") {
                    if (wanted === certificateKey(server.x509)) {
                        console.log(
                            `${mark.ok()} DEMO_TRUST_SERVER matches this thumbprint. The certificate is trusted without a question.`
                        );
                        how = "now by DEMO_TRUST_SERVER";
                    } else {
                        console.log(
                            `${mark.warn()} ${yellow("DEMO_TRUST_SERVER is set, but it does not match this thumbprint. It is not trusted.")}`
                        );
                    }
                } else {
                    const asked = Date.now();
                    if ((await askTrust()) === "prompt") how = "now by you";
                    promptMs += Date.now() - asked;
                }
                if (how && trustedHow === "already") {
                    trustedHow = how;
                    await certificateManager.trustCertificate(server.x509.raw);
                    const stored = findCertificateFiles(trustedFolder).find(
                        (c) => certificateKey(c.x509) === certificateKey(server.x509)
                    );
                    console.log(`${mark.ok()} The certificate is now trusted. It is stored in:`);
                    detail(dim(path.resolve(stored?.file ?? trustedFolder)));
                    console.log("Connect again.");
                    console.log("");
                    continue;
                }
                console.log("The certificate was not trusted. To trust it by hand, move the file to the trusted folder.");
                console.log("In PowerShell:");
                detail(dim(moveCommand(server.file, trustedFolder)));
                console.log("The folder is:");
                detail(dim(path.resolve(trustedFolder)));
                console.log("Then run the client again.");
                summary.failedStep = "step 3";
                summary.result = "the server certificate is not trusted";
                summary.serverTrust = "no";
            } else if (kind === "client-refused") {
                step(2, mark.ok(), "The server answered. It sent its certificate.");
                step(3, mark.ok(), "Check the server certificate -> trusted.");
                step(4, mark.fail(), red("Open the secure channel -> the server closed the connection."));
                summary.serverTrust = trustedHow;
                console.log("");
                console.log("The server does not trust the certificate of this client yet.");
                if (own) {
                    detail(`Client certificate (P-256), the one used for this connection:`);
                    detail(`SHA-1 thumbprint:   ${bold(thumbprints(own.x509).sha1)}`);
                    detail(`SHA-256 thumbprint: ${thumbprints(own.x509).sha256}`);
                    detail(dim(path.resolve(own.file)));
                }
                console.log("The server has put this certificate in its rejected folder (PKI/ecc_demo/rejected).");
                console.log("The server shows this thumbprint too. On the server console, type: trust r<n>");
                console.log("(the server shows the number). Or move the file by hand to the trusted folder of the server");
                console.log("(PKI/ecc_demo/trusted/certs). The server prints the exact command.");
                console.log("Then run the client again.");
                summary.failedStep = "step 4";
                summary.result = "the server does not trust this client";
            } else {
                step(2, mark.fail(), red(`The connection did not work. ${(err as Error).message}`));
                summary.failedStep = "step 2";
                summary.result = (err as Error).message.replace(/\s+/g, " ").trim();
            }
            if (verbose) console.log(`(raw error: ${errorText(err)})`);
            await certificateManager.dispose();
            printSummary();
            return;
        }
    }
    refreshClientCertificate();
    step(2, mark.ok(), `Connected in ${formatDuration(summary.connectMs ?? 0)}.`);
    step(3, mark.ok(), `Check the server certificate -> trusted (${summary.serverTrust}).`);
    step(4, mark.ok(), "Open the secure channel -> done. The server accepted the certificate of this client.");
    if (firstTokenLine) detail(firstTokenLine);
    summary.serverCertificate = (() => {
        const der = client.serverCertificate;
        const first = Array.isArray(der) ? der[0] : der;
        return first && first.length > 0 ? new X509Certificate(crypto_utils.split_der(first)[0]) : undefined;
    })();

    let currentStep = 5;
    try {
        // ---- Step 5: the session ----
        step(5, mark.run(), 'Open a session as "operator".');
        session = await client.createSession({
            type: UserTokenType.UserName,
            userName: "operator",
            password: operatorPassword
        });
        summary.sessionStart = Date.now();
        const server = session.endpoint.server;
        summary.serverApplication = `"${server?.applicationName?.text ?? "?"}"${server?.applicationUri ? ` (${server.applicationUri})` : ""}`;
        step(5, mark.ok(), 'Session open. User "operator".');

        // ---- Step 6: read ----
        currentStep = 6;
        step(6, mark.run(), "Read Counter and Temperature.");
        const namespaces = await session.readNamespaceArray();
        const ns = namespaces.indexOf(DEMO_NAMESPACE_URI);
        if (ns < 0) {
            throw new Error(`the server has no namespace ${DEMO_NAMESPACE_URI}`);
        }
        summary.namespace = `${DEMO_NAMESPACE_URI} = ns=${ns}`;
        const counterId = `ns=${ns};s=Demo.Counter`;
        const temperatureId = `ns=${ns};s=Demo.Temperature`;
        detail(`The server gave the namespace ${DEMO_NAMESPACE_URI} the index ${ns}.`);
        detail(`NodeIds: ${counterId} and ${temperatureId}`);
        const [counter, temperature] = await session.read([
            { nodeId: counterId, attributeId: AttributeIds.Value },
            { nodeId: temperatureId, attributeId: AttributeIds.Value }
        ]);
        detail(`Counter: ${counter.value.value} (${counter.statusCode.toString()})`);
        detail(`Temperature: ${Number(temperature.value.value).toFixed(2)} (${temperature.statusCode.toString()})`);
        summary.reads = `Counter = ${counter.value.value}, Temperature = ${Number(temperature.value.value).toFixed(2)}`;

        // ---- Step 7: watch ----
        currentStep = 7;
        step(7, mark.run(), `Watch Counter for ${WATCH_TIME_MS / 1000} seconds. Press Ctrl+C to stop earlier.`);
        subscription = await session.createSubscription2({
            requestedPublishingInterval: 1000,
            requestedLifetimeCount: 60,
            requestedMaxKeepAliveCount: 10,
            maxNotificationsPerPublish: 10,
            publishingEnabled: true,
            priority: 1
        });
        const monitoredItem = await subscription.monitor(
            { nodeId: counterId, attributeId: AttributeIds.Value },
            { samplingInterval: 1000, discardOldest: true, queueSize: 10 },
            TimestampsToReturn.Both
        );
        const watchStart = Date.now();
        monitoredItem.on("changed", (dataValue) => {
            summary.changes.push(Number(dataValue.value.value));
            detail(`Counter changed: ${dataValue.value.value}`);
        });
        await new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, WATCH_TIME_MS);
            stopWatching = () => {
                clearTimeout(timer);
                resolve();
            };
            if (stopping) stopWatching();
        });
        summary.watchSeconds = (Date.now() - watchStart) / 1000;
        summary.result = "OK";
    } catch (err) {
        const text = errorText(err);
        console.log("");
        let reason = (err as Error).message;
        if (/BadUserAccessDenied|BadIdentityTokenRejected/.test(text)) {
            step(5, mark.fail(), red('The server refused the user "operator". The password is wrong.'));
            console.log("Set DEMO_OPERATOR_PASSWORD to the right password.");
            reason = 'the user "operator" was refused (wrong password)';
            summary.failedStep = "step 5";
        } else {
            step(currentStep, mark.fail(), red(reason));
            summary.failedStep = `step ${currentStep}`;
        }
        summary.result = reason;
        if (verbose) console.log(`(raw error: ${text})`);
    } finally {
        if (summary.sessionStart) summary.sessionMs = Date.now() - summary.sessionStart;
        console.log("");
        console.log(`${mark.run()} Close the session and disconnect.`);
        await closeAll();
        console.log(`${mark.ok()} The client is closed.`);
        printSummary();
    }
}

main().catch((err) => {
    console.error("Fatal:", err);
    process.exit(1);
});

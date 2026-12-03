/**
 * @module node-opcua-server-configuration-server
 */
import path from "node:path";

import chalk from "chalk";

import type { AddressSpace, UAServerConfiguration } from "node-opcua-address-space";
import { assert } from "node-opcua-assert";
import { OPCUACertificateManager } from "node-opcua-certificate-manager";
import {
    DiskCertificateKeyPairProvider,
    type ICertificateChainProvider,
    type ICertificateKeyPairProvider,
    ResolvedCertificateKeyPairProvider,
    resolvePrivateKeyProviderIfNeeded
} from "node-opcua-common";
import { readPrivateKey } from "node-opcua-crypto";
import { type Certificate, exploreCertificateInfo, makeSHA1Thumbprint, split_der } from "node-opcua-crypto/web";
import { addProfileUri } from "node-opcua-data-model";
import { checkDebugFlag, make_debugLog, make_errorLog, make_warningLog } from "node-opcua-debug";
import { getFullyQualifiedDomainName, getHostname, getIpAddresses } from "node-opcua-hostname";
import { isSelfSignedCertificate, type OPCUAServer, type OPCUAServerEndPoint } from "node-opcua-server";
import { type StatusCode, StatusCodes } from "node-opcua-status-code";
import { type ApplicationDescriptionOptions, ServerState } from "node-opcua-types";

import { hasConfirmedTrust, leafThumbprintsIn, recordProvisionalTrust, withdrawProvisionalTrust } from "./application_setup.js";
import { installPushCertificateManagement } from "./push_certificate_manager_helpers.js";
import type { ActionQueue, PushCertificateManagerServerImpl } from "./push_certificate_manager_server_impl.js";

const debugLog = make_debugLog("ServerConfiguration");
const doDebug = checkDebugFlag("ServerConfiguration");
const errorLog = make_errorLog("ServerConfiguration");
const warningLog = make_warningLog("ServerConfiguration");

/** Relative path from cert manager root to the leaf certificate PEM. */
const CERT_PEM_RELATIVE_PATH = "own/certs/certificate.pem";

/**
 * The Facet a Server supporting the push model of OPC 10000-12 (UpdateCertificate,
 * CreateSigningRequest, ApplyChanges, CertificateGroups and TrustList) declares in
 * `ServerCapabilities.ServerProfileArray`.
 */
export const GLOBAL_CERTIFICATE_MANAGEMENT_PROFILE_URI = "http://opcfoundation.org/UA-Profile/Server/GlobalCertificateManagement";

export interface OPCUAServerPartial extends ICertificateKeyPairProvider {
    serverInfo?: ApplicationDescriptionOptions;
    serverCertificateManager: OPCUACertificateManager;
    certificateFile: string;
    privateKeyFile: string;
    engine: { addressSpace?: AddressSpace };
    createDefaultCertificate(): Promise<void>;
    setProvider(provider: ICertificateKeyPairProvider): void;
    invalidateCachedCertificates(): void;
    getCertificateChainProvider(): ICertificateChainProvider;
}

/**
 * The DNS host names and IP addresses a CreateSigningRequest asks a GDS to
 * put in a renewed certificate's SAN, matching exactly what the server's own
 * self-signed certificate already carries (`BaseServer.createDefaultCertificate`):
 * the machine's fqdn/hostname plus whatever `alternateHostname`/
 * `advertisedEndpoints` configured, and auto-detected plus configured IPs.
 *
 * Without this, a CSR only ever requests the ApplicationUri: some GDS/CA
 * implementations then issue a certificate a hostname-verifying client
 * refuses with BadCertificateHostNameInvalid, because the certificate lists
 * no DNS/IP to match the connection address against.
 */
function collectCertificateSanValues(server: OPCUAServer): { dns: string[]; ip: string[] } {
    const fqdn = getFullyQualifiedDomainName();
    const hostname = getHostname();
    const dns = [...new Set([fqdn, hostname, ...server.getConfiguredHostnames()])].sort();
    const ip = [...new Set([...getIpAddresses(), ...server.getConfiguredIPs()])].sort();
    return { dns, ip };
}

async function onCertificateAboutToChange(server: OPCUAServer) {
    doDebug && debugLog(chalk.yellow(" onCertificateAboutToChange => Suspending End points"));
    await server.suspendEndPoints();
    doDebug && debugLog(chalk.yellow(" onCertificateAboutToChange => End points suspended"));
}

/**
 * onCertificateChange is called when the serverConfiguration notifies
 * that the server certificate and/or private key has changed.
 *
 * This function invalidates all cached certificates so that new
 * connections immediately serve the updated certificate.
 *
 * Channel teardown is deferred to the `applyChangesCompleted` event
 * so the ApplyChanges OPC-UA method can return its response before
 * the admin client's own channel is destroyed.
 */
async function onCertificateChange(server: OPCUAServer) {
    doDebug && debugLog("on CertificateChanged");
    await reresolveServerCertificateProvider(server);
}

/**
 * Resolve the private key immediately after a rotation, bypassing
 * `OPCUACertificateManager.getPrivateKey()`'s cache.
 *
 * `getPrivateKey()` decrypts the on-disk key *once* and caches it for the
 * manager instance's whole lifetime (pki's documented behavior — see
 * `CertificateManager.getPrivateKey`). That's exactly right for a normal
 * startup resolve (`resolvePrivateKeyProviderIfNeeded`, used by
 * `initializeCM()`), but wrong here: `UpdateCertificate`/`ApplyChanges` just
 * replaced the on-disk key file underneath this *same, long-lived*
 * `certificateManager` instance, so a cached call would silently keep
 * returning the pre-rotation key — certificate and key would then belong to
 * different key pairs, and every subsequent handshake fails signature
 * verification.
 *
 * `privateKeyProvider` mode has no such cache — pki consults the injected
 * provider on every call — so this only special-cases `privateKeyPassphrase`
 * (reading the file directly, with the manager's own configured passphrase,
 * instead of going through the memoized `getPrivateKey()`).
 */
async function resolvePrivateKeyAfterRotation(certificateManager: OPCUACertificateManager, privateKeyFile: string) {
    const passphrase = await certificateManager.getPrivateKeyPassphrase();
    if (passphrase !== undefined) {
        return readPrivateKey(privateKeyFile, passphrase);
    }
    return certificateManager.getPrivateKey();
}

/**
 * Refresh the server's certificate/private-key provider after a rotation,
 * and push the result to every endpoint.
 *
 * When the certificate manager is passphrase-/provider-managed, a
 * synchronous "invalidate, let it lazily re-read the file" (the old
 * behavior) cannot decrypt the key — so the key is instead resolved here,
 * eagerly and asynchronously (see `resolvePrivateKeyAfterRotation`), and the
 * resulting provider handed out explicitly to the server and every
 * endpoint.
 *
 * For a plain (unmanaged) certificate manager, this falls back to exactly
 * the previous behavior: invalidate the server's and every endpoint's
 * cached certificate/key so the next access re-reads the (plaintext) files
 * from disk.
 */
async function reresolveServerCertificateProvider(server: OPCUAServer): Promise<void> {
    const certificateManager = server.serverCertificateManager;
    // An opaque (HSM/KMS-held) key counts as "managed" in pki, but there is no
    // key material to re-resolve here - the key itself never rotates through
    // push-certificate-management (regeneratePrivateKey and key installation
    // both answer BadNotSupported). The OpaqueCertificateKeyPairProvider
    // re-reads its certificate chain from disk on invalidate(), so the plain
    // invalidate path below is exactly what a certificate-only rotation needs.
    const isOpaque = certificateManager instanceof OPCUACertificateManager && certificateManager.isPrivateKeyOpaque();
    const isManaged =
        !isOpaque && certificateManager instanceof OPCUACertificateManager && certificateManager.isPrivateKeyManaged();
    if (isManaged) {
        const privateKey = await resolvePrivateKeyAfterRotation(certificateManager, server.privateKeyFile);
        server.setProvider(new ResolvedCertificateKeyPairProvider(server.certificateFile, server.privateKeyFile, privateKey));
        const provider = server.getCertificateChainProvider();
        for (const endpoint of server.endpoints) {
            endpoint.setCertificateProvider(provider);
        }
    } else {
        server.invalidateCachedCertificates();
        for (const endpoint of server.endpoints) {
            endpoint.invalidateCertificates();
        }
    }
}

/**
 * Deferred step, called after the ApplyChanges method response has been
 * sent (so the admin client gets its answer before its own channel is
 * affected).
 *
 * With `closeChannelsOnApplyChanges` (the default) every existing secure
 * channel is shut down immediately, forcing all connected clients to
 * reconnect with the new certificate right away. Without it, existing
 * channels are left alone and continue — including OpenSecureChannel
 * *Renews* — under the certificate/key pair each channel is bound to,
 * while new connections use the new pair. See
 * {@link InstallPushCertificateManagementOnServerOptions.closeChannelsOnApplyChanges}
 * for when each is appropriate.
 *
 * Either way the endpoints, suspended in `onCertificateAboutToChange`,
 * are resumed here.
 */
async function onApplyChangesCompleted(server: OPCUAServer, closeChannels: boolean) {
    if (closeChannels) {
        doDebug && debugLog(chalk.yellow(" onApplyChangesCompleted => shutting down channels"));
        await server.shutdownChannels();
        doDebug && debugLog(chalk.yellow(" onApplyChangesCompleted => channels shut down"));
    } else {
        doDebug &&
            debugLog(chalk.yellow(" onApplyChangesCompleted => leaving existing channels open (bound to their original pair)"));
    }

    doDebug && debugLog(chalk.yellow(" onApplyChangesCompleted => resuming end points"));
    await server.resumeEndPoints();
    doDebug && debugLog(chalk.yellow(" onApplyChangesCompleted => end points resumed"));

    if (closeChannels) {
        /* c8 ignore next */
        doDebug && debugLog(chalk.yellow("channels have been closed -> client should reconnect "));
    }
}

/**
 * Redirect the server's certificate provider to the cert manager's
 * paths, create a default certificate if none exists, and invalidate
 * cached secrets.
 */
async function install(this: OPCUAServerPartial): Promise<void> {
    doDebug && debugLog("install push certificate management", this.serverCertificateManager.rootDir);

    const certFile = path.join(this.serverCertificateManager.rootDir, CERT_PEM_RELATIVE_PATH);
    const keyFile = this.serverCertificateManager.privateKey;

    // Inject a new disk provider pointing at the cert manager's paths. The
    // server's certificateFile/privateKeyFile getters now automatically
    // return the new paths. If the key turns out to be passphrase-encrypted,
    // resolvePrivateKeyProviderIfNeeded() below immediately replaces this
    // with a resolved, in-memory provider.
    this.setProvider(new DiskCertificateKeyPairProvider(certFile, keyFile));

    // Delegate to the base server's createDefaultCertificate() which
    // handles DNS (fqdn + hostname + configured), IPs (auto + configured),
    // proper subject via makeSubject(), mutex locking, and file checks.
    await this.createDefaultCertificate();

    // Resolve the (possibly passphrase-encrypted) private key once,
    // asynchronously, and install the resolved provider — a synchronous
    // disk re-read (the old invalidateCachedCertificates() behavior) cannot
    // decrypt an encrypted key. For a plaintext key this just replaces the
    // disk provider above with an equivalent resolved one.
    await resolvePrivateKeyProviderIfNeeded(this, this.serverCertificateManager, false);
}

interface UAServerConfigurationEx extends UAServerConfiguration {
    $pushCertificateManager: PushCertificateManagerServerImpl;
}

export interface InstallPushCertificateManagementOnServerOptions {
    /**
     * What happens to secure channels that are already open when
     * `ApplyChanges` installs a new server certificate (and possibly a new
     * private key).
     *
     * - `true` (default): every existing channel is shut down as soon as
     *   the ApplyChanges response has been sent. All connected clients
     *   reconnect immediately with the new certificate. This is the safe
     *   choice when the rotation is a response to a **compromised or
     *   revoked** key: nothing keeps running under the old one.
     *
     * - `false`: existing channels are left open and the rotation is
     *   **seamless** for them. Each server channel is bound to the
     *   certificate/key pair it was created with (OPC UA Part 6 §6.7.2
     *   defines the thumbprint check against "the Certificate it is using
     *   for the SecureChannel", and §6.7.4 requires the client to close the
     *   channel if a response is signed with a different certificate than
     *   the request was encrypted to — so the old pair is the only one a
     *   Renew on an old channel can conformantly use). Connected clients
     *   keep renewing their security token under the old pair, unmodified
     *   third-party clients included; new connections use the new pair.
     *   Choose this for a **planned** rotation. The old pair remains in use
     *   by those channels until they close naturally — which is exactly why
     *   `true` stays the default: when the rotation answers a **compromised
     *   or revoked** key, nothing must keep running under it.
     *
     * @defaultValue true
     */
    closeChannelsOnApplyChanges?: boolean;

    /**
     * How the server leaves the application setup state
     * (`ServerState.NoConfiguration`, OPC 10000-12 §G.2).
     */
    applicationSetup?: ApplicationSetupOptions;
}

export interface ApplicationSetupOptions {
    /**
     * Leave the application setup state automatically once the server is
     * configured. §G.2: "Once an application has been configured it
     * automatically leaves the application setup state. This step is
     * necessary to ensure that security is not compromised."
     *
     * While the server reports `NoConfiguration`, push certificate
     * management admits any client and trusts its certificate, so that a
     * CertificateManager can reach it for the first time (see
     * `installCertificateRelaxationHook`). With this option:
     *
     * - the server moves to `Running` when ApplyChanges has put a
     *   CA-issued certificate into service and the TrustList holds a
     *   certificate that was not trusted automatically;
     * - on leaving `NoConfiguration` (this way or when the application sets
     *   the state itself), the certificates trusted automatically are
     *   removed again, except those a TrustList write kept (CloseAndUpdate
     *   of the trusted list, AddCertificate). Whoever configured the server
     *   stays trusted through the TrustList it wrote; anyone else who
     *   connected during the setup does not;
     * - a server restarted before it left `NoConfiguration` withdraws that
     *   trust when push certificate management is installed again. A setup
     *   that goes on loses nothing: once the application sets
     *   `NoConfiguration` again, the next client is admitted and trusted
     *   the same way.
     *
     * Without it the application decides when the setup ends, and the
     * certificates trusted automatically stay trusted. A record left by an
     * earlier run that had the option is still withdrawn at install.
     *
     * @defaultValue false
     */
    leaveWhenConfigured?: boolean;
}

export async function installPushCertificateManagementOnServer(
    server: OPCUAServer,
    options?: InstallPushCertificateManagementOnServerOptions
): Promise<void> {
    const closeChannelsOnApplyChanges = options?.closeChannelsOnApplyChanges ?? true;
    const leaveWhenConfigured = options?.applicationSetup?.leaveWhenConfigured ?? false;
    if (!server.engine?.addressSpace) {
        throw new Error(
            "Server must have a valid address space. " +
                "You need to call installPushCertificateManagementOnServer after server has been initialized"
        );
    }
    await install.call(server as unknown as OPCUAServerPartial);

    // After install() injected a new DiskCertificateKeyPairProvider,
    // set the same provider on each endpoint so they all read from
    // the cert manager's paths.
    // Push certificate management is inherently disk-based.
    // Assert that the store is a disk-based OPCUACertificateManager.
    if (!(server.serverCertificateManager instanceof OPCUACertificateManager)) {
        throw new Error(
            "installPushCertificateManagementOnServer requires a" +
                " disk-based OPCUACertificateManager as" +
                " serverCertificateManager"
        );
    }
    const cm = server.serverCertificateManager;
    await withdrawLeftoverProvisionalTrust(cm);
    // Reuse the server's own provider (installed by install() above, and
    // already resolved if the key is passphrase-encrypted) rather than
    // constructing a fresh DiskCertificateKeyPairProvider from the file
    // paths — a plain disk provider would re-read the file and fail
    // synchronously on an encrypted key.
    const provider = server.getCertificateChainProvider();
    for (const endpoint of server.endpoints) {
        endpoint.setCertificateProvider(provider);
    }

    const { dns, ip } = collectCertificateSanValues(server);
    await installPushCertificateManagement(server.engine.addressSpace, {
        applicationGroup: cm,
        userTokenGroup: server.userCertificateManager,

        applicationUri: server.serverInfo.applicationUri || "InvalidURI",
        dns,
        ip
    });

    const serverConfiguration = server.engine.addressSpace.rootFolder.objects.server.getChildByName("ServerConfiguration");
    const serverConfigurationPriv = serverConfiguration as UAServerConfigurationEx;
    assert(serverConfigurationPriv.$pushCertificateManager);

    // Advertising the Facet is part of installing it, so no caller has to remember it.
    addProfileUri(server.engine.serverCapabilities.serverProfileArray, GLOBAL_CERTIFICATE_MANAGEMENT_PROFILE_URI);

    serverConfigurationPriv.$pushCertificateManager.on("CertificateAboutToChange", (actionQueue: ActionQueue) => {
        actionQueue.push(async (): Promise<void> => {
            doDebug && debugLog("CertificateAboutToChange Event received");
            await onCertificateAboutToChange(server);
            doDebug && debugLog("CertificateAboutToChange Event processed");
        });
    });
    serverConfigurationPriv.$pushCertificateManager.on("CertificateChanged", (actionQueue: ActionQueue) => {
        actionQueue.push(async (): Promise<void> => {
            doDebug && debugLog("CertificateChanged Event received");
            await onCertificateChange(server);
            doDebug && debugLog("CertificateChanged Event processed");
        });
    });

    // The certificate of another slot of the store changed (a key on a curve next to an RSA
    // key, for example): the endpoints take new providers made from the files of the slots.
    serverConfigurationPriv.$pushCertificateManager.on("AdditionalCertificatesChanged", (actionQueue: ActionQueue) => {
        actionQueue.push(async (): Promise<void> => {
            try {
                await server.refreshAdditionalCertificateProviders();
            } catch (err) {
                errorLog("cannot make the providers of the other certificates again:", (err as Error).message);
            }
        });
    });

    serverConfigurationPriv.$pushCertificateManager.on("applyChangesCompleted", () => {
        // Fire-and-forget: schedule (optional) channel teardown + endpoint
        // resumption AFTER the method response is sent.
        setImmediate(async () => {
            try {
                await onApplyChangesCompleted(server, closeChannelsOnApplyChanges);
                if (leaveWhenConfigured) {
                    await leaveApplicationSetupIfConfigured(server, cm);
                }
            } catch (err) {
                errorLog("onApplyChangesCompleted error:", (err as Error).message);
            }
        });
    });

    // ── Report an out-of-band TrustList change as trustListUpdated ─────
    //
    // The TrustList server methods (AddCertificate, CloseAndUpdate) are not
    // the only way a server's TrustList can go from empty to populated: an
    // administrator, a provisioning script, or a Pull-model client can
    // write a certificate straight into serverCertificateManager's
    // trusted-certs folder. Only the method path emits "trustListUpdated",
    // so a consumer waiting on it to learn that the server has been
    // provisioned would never hear about a TrustList populated the other
    // way. It is not a signal to leave NoConfiguration: the first client
    // trusted automatically populates the TrustList too. Use
    // `applicationSetup.leaveWhenConfigured` for that.
    //
    // This deliberately does NOT emit "applyChangesCompleted": that event
    // means "a certificate rotation was applied" and carries channel
    // teardown plus endpoint suspend/resume with it. Trusting a new peer
    // changes nothing about the server's own certificate and must not
    // disturb established channels.
    //
    // CertificateManager also fires "certificateAdded" from its own
    // chokidar file watcher, which looked like the natural signal to relay
    // - but that watcher's detection latency depends on the filesystem and
    // OS (native fs events vs. a polling fallback), and was observed to
    // never fire within 10s in a Linux CI container while resolving
    // reliably in well under a second on Windows. isTrustListEmpty() itself
    // has no such dependency: trustCertificate()/rejectCertificate() update
    // the manager's in-memory index synchronously, so polling it directly
    // is the robust choice, portable across every filesystem and OS.
    //
    // The poll exists only while it has something to detect: it is not
    // started at all when the TrustList is already populated, and it stops
    // itself the moment it sees the empty -> populated transition. Shutdown
    // is only the fallback for a server that was never provisioned.
    if (cm.isTrustListEmpty()) {
        const stopPolling = () => {
            clearInterval(trustListPoll);
            server.engine.removeListener("serverStateChanged", onStateChanged);
        };
        const onStateChanged = (_oldState: ServerState, newState: ServerState) => {
            if (newState === ServerState.Shutdown) {
                stopPolling();
            }
        };
        const trustListPoll = setInterval(() => {
            if (cm.isTrustListEmpty()) {
                return;
            }
            stopPolling();
            serverConfigurationPriv.$pushCertificateManager?.emit("trustListUpdated", "DefaultApplicationGroup");
        }, 1000);
        trustListPoll.unref();
        server.engine.on("serverStateChanged", onStateChanged);
    }

    // ── Install NoConfiguration certificate relaxation ─────────
    //
    // When the server is in NoConfiguration state (awaiting GDS
    // provisioning), relax certain certificate trust/CRL errors
    // so that the GDS client can connect and provision the server.
    //
    // This hook is ONLY installed when push certificate management
    // is active — bare servers are completely unaffected.
    installCertificateRelaxationHook(server, leaveWhenConfigured);

    // ── Re-evaluate open channels when the TrustList changes ──
    //
    // §7.8.2.5: "When the TrustList changes the Server shall re-evaluate the
    // Certificate associated with any open Sessions and SecureChannels.
    // Sessions or SecureChannels with an untrusted or revoked Certificate
    // shall be closed." The event fires inside the method, before its
    // response is on the wire; the delay gives the Client that changed the
    // TrustList time to receive it before its own channel may be closed
    // ("This process may not complete before the Method returns").
    serverConfigurationPriv.$pushCertificateManager.on("trustListUpdated", () => {
        setTimeout(() => {
            closeChannelsNoLongerTrusted(server).catch((err) =>
                errorLog("[TrustList] cannot re-evaluate open channels:", (err as Error).message)
            );
        }, REEVALUATION_DELAY_MS);
    });

    if (leaveWhenConfigured) {
        withdrawProvisionalTrustOnLeavingSetup(server, cm);
        // The TrustList may be written after ApplyChanges: without a
        // transaction CloseAndUpdate applies on its own, so check then too.
        serverConfigurationPriv.$pushCertificateManager.on("trustListUpdated", () => {
            setTimeout(() => {
                leaveApplicationSetupIfConfigured(server, cm).catch((err) =>
                    errorLog("[ApplicationSetup] cannot evaluate the setup state:", (err as Error).message)
                );
            }, REEVALUATION_DELAY_MS);
        });
    }
}

// ── Re-evaluating open channels (§7.8.2.5) ─────────────────────

const reevaluations = new WeakMap<OPCUAServer, Promise<unknown>>();

/** Certificates being re-evaluated: the relaxation hook admits them without trusting them. */
const reevaluating = new WeakSet<Certificate>();

/** How long after a TrustList change open channels are re-evaluated (see the "trustListUpdated" listener). */
const REEVALUATION_DELAY_MS = 250;

/**
 * Close every SecureChannel, and the Sessions on it, whose client
 * certificate the server would no longer admit, by the same decision as at
 * OpenSecureChannel: the certificate store, then the endpoint's
 * `onAdjustCertificateStatus` hook (the NoConfiguration relaxation, plus
 * whatever admission policy the application composed with it). In the setup
 * state an untrusted certificate is therefore still admitted. Returns the
 * number of channels closed.
 *
 * The check never trusts a certificate on its own. A channel the server is
 * already closing is not closed again, only its Sessions: one whose
 * OpenSecureChannelRequest is being refused still has the refusal to send,
 * and closes itself after it.
 */
export function closeChannelsNoLongerTrusted(server: OPCUAServer): Promise<number> {
    const run = (reevaluations.get(server) ?? Promise.resolve()).then(() => _closeChannelsNoLongerTrusted(server));
    reevaluations.set(
        server,
        run.catch(() => undefined)
    );
    return run;
}

function isClosing(channel: { status: string }): boolean {
    return channel.status === "closing" || channel.status === "closed";
}

async function _closeChannelsNoLongerTrusted(server: OPCUAServer): Promise<number> {
    const cm = server.serverCertificateManager;
    let closed = 0;
    for (const endpoint of server.endpoints as OPCUAServerEndPoint[]) {
        for (const channel of endpoint.getChannels()) {
            const certificate = channel.clientCertificate;
            if (!certificate) {
                continue;
            }
            // The same decision as when the channel was opened: the store,
            // then the endpoint's adjustment hook, which the application may
            // have composed with its own admission policy. Only the
            // NoConfiguration relaxation's side effect (trusting the
            // certificate) is suppressed: a re-evaluation never adds trust.
            let statusCode = await cm.checkCertificate(certificate);
            if (statusCode.isNotGood()) {
                reevaluating.add(certificate);
                try {
                    statusCode = await endpoint.adjustCertificateStatus(statusCode, certificate);
                } finally {
                    reevaluating.delete(certificate);
                }
            }
            if (statusCode.isGood()) {
                continue;
            }
            // Sessions outlive their channel: close them whatever the channel's state.
            for (const session of server.engine.getSessions()) {
                if (session.channel === channel) {
                    server.engine.closeSession(session.authenticationToken, false, "Terminated");
                }
            }
            // Read after the asynchronous checks: the server may have started closing it meanwhile.
            if (isClosing(channel)) {
                continue;
            }
            warningLog(`[TrustList] closing SecureChannel ${channel.channelId}: client certificate is now ${statusCode.name}`);
            channel.close();
            closed++;
        }
    }
    return closed;
}

// ── Leaving the application setup state (§G.2) ─────────────────

/**
 * Whether the server is configured, as the application setup state sees it
 * (OPC 10000-12 §G.2): a CA-issued certificate is in service and the
 * TrustList holds a certificate that was not trusted automatically during a
 * setup. The condition `applicationSetup.leaveWhenConfigured` leaves
 * NoConfiguration on.
 */
export async function isApplicationConfigured(server: OPCUAServer): Promise<boolean> {
    if (isSelfSignedCertificate(server.getCertificate())) return false;
    return hasConfirmedTrust(server.serverCertificateManager as OPCUACertificateManager);
}

/**
 * At install, before the endpoints serve a client: what a setup trusted
 * automatically and a previous run did not withdraw (it stopped before the
 * server left NoConfiguration) is withdrawn now, whatever comes next.
 *
 * Install cannot tell whether the setup will go on: initialize() leaves the
 * engine Running, and the application sets NoConfiguration (or not) after
 * install. Withdrawing is safe either way: in NoConfiguration the next
 * client is admitted and trusted again; otherwise it must not be trusted.
 * Without leaveWhenConfigured node-opcua records nothing, so a record there
 * came from a run that had the option and promised to withdraw.
 */
async function withdrawLeftoverProvisionalTrust(cm: OPCUACertificateManager): Promise<void> {
    const withdrawn = await withdrawProvisionalTrust(cm);
    if (withdrawn > 0) {
        warningLog(
            `[ApplicationSetup] ${withdrawn} certificate(s) trusted automatically during an earlier setup are no longer trusted`
        );
    }
}

/**
 * Move to Running once ApplyChanges has put a CA-issued certificate into
 * service and the TrustList holds a certificate that was not trusted
 * automatically. Leaving earlier would lock every client out, the
 * CertificateManager included.
 */
async function leaveApplicationSetupIfConfigured(server: OPCUAServer, cm: OPCUACertificateManager): Promise<void> {
    if (server.engine.getServerState() !== ServerState.NoConfiguration) {
        return;
    }
    if (isSelfSignedCertificate(server.getCertificate())) {
        doDebug && debugLog("[ApplicationSetup] still self-signed: staying in NoConfiguration");
        return;
    }
    if (!(await hasConfirmedTrust(cm))) {
        warningLog(
            "[ApplicationSetup] a CA-issued certificate is in service but no TrustList was written: staying in NoConfiguration"
        );
        return;
    }
    warningLog("[ApplicationSetup] configured: leaving NoConfiguration");
    server.engine.setServerState(ServerState.Running);
}

/** When the server leaves NoConfiguration, remove the certificates trusted automatically during the setup. */
function withdrawProvisionalTrustOnLeavingSetup(server: OPCUAServer, cm: OPCUACertificateManager): void {
    const onStateChanged = (oldState: ServerState, newState: ServerState) => {
        if (newState === ServerState.Shutdown) {
            server.engine.removeListener("serverStateChanged", onStateChanged);
            return;
        }
        if (oldState !== ServerState.NoConfiguration || newState === ServerState.NoConfiguration) {
            return;
        }
        withdrawProvisionalTrust(cm)
            .then(async (withdrawn) => {
                if (withdrawn > 0) {
                    warningLog(
                        `[ApplicationSetup] setup ended: ${withdrawn} certificate(s) trusted automatically are no longer trusted`
                    );
                }
                await closeChannelsNoLongerTrusted(server);
            })
            .catch((err) => errorLog("[ApplicationSetup] cannot withdraw provisional trust:", (err as Error).message));
    };
    server.engine.on("serverStateChanged", onStateChanged);
}

// ── Certificate relaxation for NoConfiguration state ──────────

/**
 * Status codes that can be relaxed during NoConfiguration state.
 *
 * These represent "trust infrastructure not yet set up" situations
 * (missing issuers, missing CRLs) — NOT security violations
 * (revoked, expired, invalid).
 *
 * ### Why `BadCertificateUntrusted` MUST be included (SECURITY NOTE)
 *
 * In `NoConfiguration` the server's trust store is **empty** — no
 * trusted certificates and no CRLs exist yet.  A GDS client that
 * connects to provision the server will inevitably present a
 * certificate that is "untrusted" simply because nothing is trusted
 * yet.  Removing `BadCertificateUntrusted` from this list would make
 * it impossible for the GDS to connect, breaking the entire push
 * certificate management provisioning workflow (chicken-and-egg).
 *
 * **Security boundary:** this relaxation is ONLY active while the
 * server state is `ServerState.NoConfiguration`.  Once the server
 * transitions to `Running` (after successful provisioning) the
 * relaxation hook returns the original status code unchanged and
 * normal strict certificate validation applies.  The accepted
 * certificate is auto-trusted (see `autoTrustCertificateChain`)
 * so that subsequent connections succeed under normal validation;
 * with `applicationSetup.leaveWhenConfigured` that trust is
 * withdrawn again when the setup ends, unless a TrustList write
 * kept it.
 *
 * Errors that indicate an active security violation (revoked,
 * expired, invalid signature, wrong usage) are **never** relaxed,
 * even in `NoConfiguration`.
 */
function isRelaxableCertificateError(statusCode: StatusCode): boolean {
    return (
        StatusCodes.BadCertificateUntrusted.equals(statusCode) ||
        StatusCodes.BadCertificateRevocationUnknown.equals(statusCode) ||
        StatusCodes.BadCertificateIssuerRevocationUnknown.equals(statusCode) ||
        StatusCodes.BadCertificateChainIncomplete.equals(statusCode)
    );
}

/**
 * Auto-trust the client's leaf certificate during NoConfiguration.
 *
 * Only the **leaf** (chain[0]) is placed in the trusted store —
 * this is sufficient for the GDS client to reconnect after the
 * server transitions to Running (the PKI verifier short-circuits
 * to `Good` when the leaf itself is explicitly trusted).
 *
 * Issuer (CA) certificates from the chain are added to the
 * **issuers/** store for chain-building purposes, but they do
 * NOT become trust anchors.  This prevents a single provisioning
 * connection from unintentionally granting trust to every
 * certificate signed by the same CA.
 */
async function autoTrustCertificateChain(server: OPCUAServer, certificate: Certificate, recordProvisional: boolean): Promise<void> {
    let chain: Certificate[];
    try {
        chain = split_der(certificate);
    } catch (err) {
        warningLog("[NoConfiguration] Cannot parse certificate chain for auto-trust:", (err as Error).message);
        return;
    }

    const cm = server.serverCertificateManager as unknown as OPCUACertificateManager;

    for (let i = 0; i < chain.length; i++) {
        const cert = chain[i];
        // Validate the DER structure before persisting.
        // Garbage data (e.g. zero-filled buffers) parses into tiny blobs
        // that are not valid X.509 certificates.
        try {
            exploreCertificateInfo(cert);
        } catch (err) {
            warningLog("[NoConfiguration] Skipping invalid certificate in chain for auto-trust:", (err as Error).message);
            continue;
        }

        if (i === 0) {
            // Leaf certificate → trust explicitly, and remember that it was
            // trusted only because the server is in the setup state.
            try {
                if (recordProvisional && (await cm.isCertificateTrusted(cert)) !== "Good") {
                    await recordProvisionalTrust(cm, "trusted", makeSHA1Thumbprint(cert).toString("hex"));
                }
                await cm.trustCertificate(cert);
            } catch (err) {
                // ENOENT can happen if another concurrent call already
                // moved the cert from rejected to trusted.
                if ((err as Error & { code?: string }).code !== "ENOENT") {
                    warningLog("[NoConfiguration] Failed to auto-trust leaf certificate:", (err as Error).message);
                }
            }
        } else {
            // Issuer CA certificate → add to issuers/ (chain-building
            // only, does NOT establish a trust anchor)
            try {
                if (recordProvisional) {
                    const thumbprint = makeSHA1Thumbprint(cert).toString("hex");
                    if (!(await leafThumbprintsIn(cm.issuersCertFolder)).includes(thumbprint)) {
                        await recordProvisionalTrust(cm, "issuers", thumbprint);
                    }
                }
                await cm.addIssuer(cert);
            } catch (err) {
                warningLog("[NoConfiguration] Failed to add issuer certificate:", (err as Error).message);
            }
        }
    }
}

/**
 * Install the `onAdjustCertificateStatus` hook on every endpoint.
 *
 * When the server is in `ServerState.NoConfiguration`, the hook
 * relaxes trust/CRL errors so that a GDS client with a valid
 * full-chain certificate can connect and provision the server.
 *
 * The leaf certificate is auto-trusted so that after the server
 * transitions to Running, the same client is accepted by normal
 * validation.  Issuer CAs are placed in `issuers/` for chain
 * building but do not become trust anchors.
 */
function installCertificateRelaxationHook(server: OPCUAServer, recordProvisional: boolean): void {
    const adjustCertificateStatus = async (statusCode: StatusCode, certificate: Certificate): Promise<StatusCode> => {
        // Only relax in NoConfiguration state
        if (server.engine.getServerState() !== ServerState.NoConfiguration) {
            return statusCode;
        }

        // Only relax trust-infrastructure errors, NOT security errors
        if (!isRelaxableCertificateError(statusCode)) {
            return statusCode;
        }

        doDebug &&
            warningLog(
                `[NoConfiguration] Relaxing certificate check:`,
                `${statusCode.toString()} → Good`,
                "(server is awaiting GDS provisioning)"
            );

        // Auto-trust the leaf certificate; issuer CAs go to issuers/ (not
        // when an open channel is being re-evaluated: that adds no trust).
        if (!reevaluating.has(certificate)) {
            await autoTrustCertificateChain(server, certificate, recordProvisional);
        }

        return StatusCodes.Good;
    };

    for (const endpoint of server.endpoints) {
        (endpoint as OPCUAServerEndPoint).onAdjustCertificateStatus = adjustCertificateStatus;
    }
}

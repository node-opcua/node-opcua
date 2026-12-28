/**
 * @module node-opcua-secure-channel
 */

import { createPublicKey } from "node:crypto";
import { EventEmitter } from "node:events";
import type { Socket } from "node:net";
import chalk from "chalk";
import { assert } from "node-opcua-assert";
import { getPartialCertificateChain, type ICertificateStore } from "node-opcua-common";
import { type EcKeyMetadata, type IEcKeyOperations, isEcKeyOperations } from "node-opcua-crypto";
import {
    type Certificate,
    combine_der,
    exploreCertificateInfo,
    extractPublicKeyFromCertificate,
    hexDump,
    type IKeyOperations,
    type KeyMetadata,
    type PublicKey,
    type PublicKeyLength,
    rsaLengthPublicKey,
    split_der
} from "node-opcua-crypto/web";
import { checkDebugFlag, make_debugLog, make_errorLog, make_warningLog } from "node-opcua-debug";
import type { BaseUAObject } from "node-opcua-factory";
import { ObjectRegistry } from "node-opcua-object-registry";
import type { EndpointDescription } from "node-opcua-service-endpoints";
import {
    ChannelSecurityToken,
    hasTokenExpired,
    MessageSecurityMode,
    SymmetricAlgorithmSecurityHeader
} from "node-opcua-service-secure-channel";
import { type Callback2, type ErrorCallback, type StatusCode, StatusCodes } from "node-opcua-status-code";
import {
    doTraceIncomingChunk,
    type IHelloAckLimits,
    type ISocketLike,
    ServerTCP_transport,
    StatusCodes2
} from "node-opcua-transport";
import { get_clock_tick, randomBytes } from "node-opcua-utils";
import type { ApplicationIdentity } from "../application_identity.js";
import { getThumbprint, type Request, type Response } from "../common.js";
import { computeSecureChannelKeys, makeServerSecureChannelNonce, type SecureChannelKeys } from "../key_agreement.js";
import { toCryptoKeyObject } from "../key_object.js";
import { MessageBuilder, type ObjectFactory, type OpenSecureChannelKeyChoice } from "../message_builder.js";
import { type ChunkMessageParameters, MessageChunker } from "../message_chunker.js";
import type { SecurityHeader } from "../secure_message_chunk_manager.js";
import {
    type CryptoFactory,
    checkMinimumChunkSize,
    coerceSecurityPolicy,
    type DerivedKeys1,
    fromURI,
    getAsymmetricKeyType,
    getCryptoFactory,
    getOptionsForSymmetricSignAndEncrypt,
    getSecureChannelNonceLength,
    getSignParams,
    makeOpenSecureChannelSecurityOptions,
    makeReceiverCertificateThumbprint,
    type OpenSecureChannelSigning,
    reportSecurityPolicyIsExperimental,
    type SecureMessageData,
    SecurityPolicy,
    usesSecureChannelEnhancements
} from "../security_policy.js";
import {
    AsymmetricAlgorithmSecurityHeader,
    OpenSecureChannelRequest,
    OpenSecureChannelResponse,
    RequestHeader,
    SecurityTokenRequestType,
    ServiceFault
} from "../services.js";
import { TokenStack } from "../token_stack.js";
import {
    _dump_transaction_statistics,
    doPerfMonitoring,
    doTraceServerMessage,
    type ServerTransactionStatistics,
    traceRequestMessage,
    traceResponseMessage
} from "../utils.js";

const debugLog = make_debugLog("SecureChannel");
const errorLog = make_errorLog("SecureChannel");
const doDebug = checkDebugFlag("SecureChannel");
const warningLog = make_warningLog("SecureChannel");

const allowNullRequestId = true;
let gLastChannelId = 0;

function getNextChannelId() {
    gLastChannelId += 1;
    return gLastChannelId;
}

/**
 * @internal node-opcua plumbing: may change in a minor release. The parent
 * hands out its key ONLY as opaque key operations — the channel layer never
 * sees raw private-key material. A local key is exposed by wrapping it with
 * `keyOperationsFromPrivateKey` / `getKeyOperationsFromProvider`.
 */
export interface ServerSecureChannelParent {
    certificateManager: ICertificateStore;

    getCertificate(): Certificate;

    getCertificateChain(): Certificate[];

    getKeyOperations(): IKeyOperations;

    /**
     * The identity of the application for a security policy: the certificate
     * chain and the key that go with it, or null when the application has no
     * certificate for that policy. An application can have one certificate
     * with an RSA key and one with a key on an elliptic curve; the channel
     * asks when it has read the policy of the OpenSecureChannel request, and
     * keeps the answer for its whole life.
     *
     * `receiverCertificateThumbprint` is the thumbprint that the client put in
     * its request. When several certificates fit the policy, the one with that
     * thumbprint is the one to give.
     *
     * A parent that does not have the method has one certificate with an RSA
     * key, given by {@link getCertificateChain} and {@link getKeyOperations}.
     * Part of an Experimental feature: see `eccSecurityPolicies`.
     */
    getApplicationIdentity?(
        securityPolicy: SecurityPolicy,
        receiverCertificateThumbprint: Buffer | null
    ): ApplicationIdentity | null;

    getEndpointDescription(
        securityMode: MessageSecurityMode,
        securityPolicy: SecurityPolicy,
        endpointUri: string | null
    ): EndpointDescription | null;

    /**
     * Optional hook to adjust the certificate status code
     * returned by `checkCertificate()`.
     *
     * Called only when the base certificate check returns a
     * non-Good status. Implementations can choose to relax
     * certain errors based on application-level policy
     * (e.g. accepting untrusted certs during initial provisioning).
     *
     * If not implemented, the original status code is returned
     * unchanged.
     */
    adjustCertificateStatus?(statusCode: StatusCode, certificate: Certificate): StatusCode | Promise<StatusCode>;

    /**
     * @internal a MSG request answered from its bytes (see MessageBuilder.rawRequestHandler): true when the
     * handler sent the response; false and the request is decoded and served as any other
     */
    leanRequestHandler?(
        channel: ServerSecureChannelLayer,
        typeId: number,
        body: Buffer,
        offset: number,
        requestId: number,
        securityHeader: SecurityHeader
    ): boolean;
}

export interface ServerSecureChannelLayerOptions {
    parent: ServerSecureChannelParent;
    /**
     * timeout in milliseconds [default = 30000]
     */
    timeout?: number;
    /**
     * default secure token life time in milliseconds [default = 300000]
     */
    defaultSecureTokenLifetime?: number;
    objectFactory?: ObjectFactory;

    adjustTransportLimits?: (hello: IHelloAckLimits) => IHelloAckLimits;
}

export interface IServerSession {
    keepAlive?: () => void;
    status: string;
    incrementTotalRequestCount(): void;
    incrementRequestErrorCounter(counterName: string): void;
    incrementRequestTotalCounter(counterName: string): void;
}
export interface Message {
    request: Request;
    requestId: number;
    securityHeader: SecurityHeader;
    channel?: ServerSecureChannelLayer;
    session?: IServerSession;
    session_statusCode?: StatusCode;
    /** set when the request body could not be decoded; start answers with a ServiceFault */
    decodeErrorStatusCode?: StatusCode;
}

function isValidSecurityPolicy(securityPolicy: SecurityPolicy) {
    switch (securityPolicy) {
        case SecurityPolicy.None:
        case SecurityPolicy.Basic128Rsa15:
        case SecurityPolicy.Basic256:
        case SecurityPolicy.Basic256Sha256:
        case SecurityPolicy.Aes128_Sha256_RsaOaep:
        case SecurityPolicy.Aes256_Sha256_RsaPss:
            return StatusCodes.Good;
        default:
            return StatusCodes.BadSecurityPolicyRejected;
    }
}

// `Nonce` is a type: a transpiler that compiles one file at a time (tsx, esbuild) cannot
// know that, so a plain re-export survives into the output and fails to link under ESM.
export type { Nonce } from "./nonce_cache.js";
export { isEmptyNonce, MAX_NONCE_LENGTH, nonceAlreadyBeenUsed } from "./nonce_cache.js";

import { checkApplicationCertificateProfile } from "./check_application_certificate_profile.js";
import type { Nonce } from "./nonce_cache.js";
import { nonceAlreadyBeenUsed } from "./nonce_cache.js";

export interface IServerSessionBase {
    sessionTimeout: number;
    sessionName: string;
    clientLastContactTime: number;
    status: string;
}

/**
 * The status code a refused OpenSecureChannel carries on the wire, given the
 * certificate manager's verdict on the client certificate.
 *
 * Part 4 Table 104 (OpenSecureChannel service result codes) lists what a
 * client may be told. A client can act on these, so they pass through:
 *
 * - BadCertificateTimeInvalid: the certificate is out of its validity period,
 * - BadCertificateUseNotAllowed: the certificate is not an application
 *   instance certificate,
 * - BadCertificateRevocationUnknown: the certificate's own CA has no
 *   revocation list; the CTT accepts it (Security Certificate Validation
 *   042 and 043).
 *
 * Everything else is BadSecurityChecksFailed: an untrusted, revoked or badly
 * signed certificate must not learn from the answer what the server's trust
 * list holds. That includes BadCertificateIssuerRevocationUnknown, the
 * verdict when an *issuer* of the chain cannot be checked for revocation:
 * Errata 1.04.12 says a server should answer BadSecurityChecksFailed there,
 * and the CTT (Security Certificate Validation 002) warns about the precise
 * code (FEAT-44).
 */
export function openSecureChannelRefusalStatus(certificateStatus: StatusCode): StatusCode {
    if (
        certificateStatus.equals(StatusCodes.BadCertificateTimeInvalid) ||
        certificateStatus.equals(StatusCodes.BadCertificateUseNotAllowed) ||
        certificateStatus.equals(StatusCodes.BadCertificateRevocationUnknown)
    ) {
        return certificateStatus;
    }
    return StatusCodes.BadSecurityChecksFailed;
}

/**
 */
/**
 * how many bytes of responses a channel may have on their way out before it stops starting new
 * requests: each request in progress counts at the size of the recent responses of its service
 * on this channel, and what the socket has not sent yet counts as it is. A client pipelining reads
 * of large values (32 reads of 8 MB on each of 10 channels) otherwise had every one of them built
 * and held at once, which no machine has memory for.
 */
const CHANNEL_RESPONSE_BUDGET = 16 * 1024 * 1024;
/** requests in progress on one channel, however small their responses */
const MAX_REQUESTS_IN_PROGRESS = 64;
/**
 * what a request of a service not answered yet on the channel is expected to cost: the requests
 * of a pipeline that arrive together then start a few at a time until the first answer tells
 */
const UNKNOWN_RESPONSE_ESTIMATE = CHANNEL_RESPONSE_BUDGET / 4;

/** a PublishRequest waits at the server for notifications: it is never "in progress" */
function isHeldByServer(message: Message): boolean {
    return message.request.schema.name === "PublishRequest";
}

export class ServerSecureChannelLayer extends EventEmitter {
    public static throttleTime = 100;
    /**
     * how long a refused channel stays open after the ServiceFault (or ERR
     * message) has been sent, so that the peer reads it before the socket
     * closes, in milliseconds
     */
    public static closeDelayAfterRefusal = 1000;

    /**
     * @private
     */
    static g_MinimumSecureTokenLifetime = 2500;
    private static g_counter = 0;
    #counter: number = ServerSecureChannelLayer.g_counter++;
    #status: "new" | "connecting" | "open" | "closing" | "closed" = "new";

    public beforeHandleOpenSecureChannelRequest = async (): Promise<void> => {};
    public get securityTokenCount(): number {
        assert(typeof this.#lastTokenId === "number");
        return this.#lastTokenId;
    }

    public get remoteAddress(): string {
        return this.#_remoteAddress;
    }

    public get remotePort(): number {
        return this.#_remotePort;
    }

    /**
     *
     */
    public get aborted(): boolean {
        return this.#abort_has_been_called;
    }

    /**
     * the number of bytes read so far by this channel
     */
    public get bytesRead(): number {
        return this.#transport ? this.#transport.bytesRead : 0;
    }

    /**
     * the number of bytes written so far by this channel
     */
    public get bytesWritten(): number {
        return this.#transport ? this.#transport.bytesWritten : 0;
    }

    public get transactionsCount(): number {
        return this.#transactionsCount;
    }

    /**
     * true when the secure channel has been opened successfully
     *
     */
    public get isOpened(): boolean {
        return this.#status === "open";
    }

    /**
     * true when the secure channel is assigned to a active session
     */
    public get hasSession(): boolean {
        return Object.keys(this.sessionTokens).length > 0;
    }

    /**
     * true when at least one Session on this channel has been activated.
     *
     * A Session is attached to its channel during CreateSession, which happens before
     * ActivateSession. `hasSession` therefore becomes true for a Session that is only
     * created and not yet activated. `hasActivatedSession` is true only once a Session
     * reaches the "active" state, so a channel that carries only unactivated Sessions
     * still reports false here.
     */
    public get hasActivatedSession(): boolean {
        return Object.values(this.sessionTokens).some((session) => session.status === "active");
    }

    public get certificateManager(): ICertificateStore {
        if (!this.#parent) {
            throw new Error("certificateManager not found");
        }
        return this.#parent.certificateManager;
    }

    /**
     * The unique hash key to identify this secure channel
     * @property hashKey
     */
    public get hashKey(): number {
        return this.channelId;
    }

    public static registry = new ObjectRegistry();
    #onResponse: ((msgType: string, response: Response, message: Message) => void) | null;

    /**
     * Install a callback invoked after every response is sent on this channel.
     * Used by the server to emit "response" events for diagnostics.
     */
    public setResponseInterceptor(cb: (msgType: string, response: Response, message: Message) => void): void {
        this.#onResponse = cb;
    }

    public sessionTokens: { [key: string]: IServerSessionBase };
    public channelId: number;
    public timeout: number;

    #messageBuilder?: MessageBuilder;

    public get clientCertificate(): Certificate | null {
        return this.#clientCertificate;
    }

    /**
     * True when the client certificate failed the certificate manager's check
     * and was admitted only because the parent relaxed it
     * (`adjustCertificateStatus`, e.g. NoConfiguration during Application
     * Setup). Such a certificate is not one the Server trusts: the
     * Application and TrustedApplication identity criteria of OPC 10000-18
     * §4.4.3 must not grant a Role on it.
     */
    public get clientCertificateTrustRelaxed(): boolean {
        return this.#clientCertificateTrustRelaxed;
    }
    #clientCertificateTrustRelaxed = false;
    /**
     * the channel message security mode
     */
    public securityMode: MessageSecurityMode;
    /**
     * the channel message security policy
     */
    public securityPolicy: SecurityPolicy = SecurityPolicy.Invalid;

    #parent: ServerSecureChannelParent | null;
    /**
     * The certificate chain and private key this channel operates with,
     * captured from the parent on first access and kept for the channel's
     * whole lifetime.
     *
     * OPC UA Part 6 defines the asymmetric handshake per *SecureChannel*,
     * not per current-server-state: §6.7.2 — "The receiver shall reject the
     * MessageChunk if the Certificate identified does not match the
     * Certificate **it is using for the SecureChannel**" — and §6.7.4
     * requires the client to close the channel if the certificate used to
     * sign an OpenSecureChannel response differs from the one it encrypted
     * the request to. So when the server's certificate/key pair is rotated
     * (push certificate management) while this channel is alive, this
     * channel must keep honoring — and answering under — the pair it was
     * created with: thumbprint check, response signing, and the
     * senderCertificate chain all use the bound pair. New channels bind the
     * new pair. (The MessageBuilder already captures the decryption key at
     * channel setup; these fields make the remaining asymmetric operations
     * consistent with it.)
     */
    #boundCertificateChain: Certificate[] | null = null;
    readonly #protocolVersion: number;
    #lastTokenId: number;
    readonly #defaultSecureTokenLifetime: number;
    #clientCertificate: Certificate | null;
    #clientPublicKey: PublicKey | null;
    #clientPublicKeyLength: number;
    readonly #messageChunker: MessageChunker;

    #timeoutId: NodeJS.Timeout | null;
    /** the close scheduled after a refused OpenSecureChannel has been answered */
    #refusalCloseTimer: NodeJS.Timeout | null = null;
    #open_secure_channel_onceClose: ((err: Error | null) => void) | null = null;
    #transactionsCount: number;
    /** the requests started and not answered yet, with the bytes each is expected to answer */
    readonly #inProgress = new Map<Message, number>();
    #inProgressBytes = 0;
    /** the requests received and not started yet, in order */
    #waiting: Message[] = [];
    /** the recent response size of each service on this channel (see CHANNEL_RESPONSE_BUDGET) */
    readonly #responseEstimates = new Map<string, number>();
    #drainScheduled = false;
    /** true while the queue is drained; a synchronous response must not re-enter the drain */
    #draining = false;
    readonly #transport: ServerTCP_transport;
    #objectFactory?: ObjectFactory;
    #last_transaction_stats?: ServerTransactionStatistics;
    #startReceiveTick: number;
    #endReceiveTick: number;
    #startSendResponseTick: number;
    #endSendResponseTick: number;
    #_bytesRead_before: number;
    #_bytesWritten_before: number;
    #_remoteAddress: string;
    #_remotePort: number;
    #abort_has_been_called: boolean;
    #idVerification: Record<number, number>;
    #transport_socket_close_listener?: (err: Error | null) => void;
    #tokenStack: TokenStack;
    /** the newest token that the client has secured a message with */
    #newestTokenIdOfClient = 0;

    public get status() {
        return this.#status;
    }

    public toJSON(): Record<string, string | number | boolean | undefined> {
        return {
            channelId: this.channelId,
            securityMode: MessageSecurityMode[this.securityMode],
            securityPolicy: this.securityPolicy.toString(),
            timeout: this.timeout,
            remoteAddress: this.remoteAddress,
            remotePort: this.remotePort,
            bytesRead: this.bytesRead,
            bytesWritten: this.bytesWritten,
            transactionsCount: this.transactionsCount
        };
    }

    public toString(): string {
        return `ServerSecureChannelLayer({ channelId: ${this.channelId}, securityMode: ${MessageSecurityMode[this.securityMode]}, securityPolicy: ${this.securityPolicy}, remoteAddress: ${this.remoteAddress}, remotePort: ${this.remotePort} })`;
    }

    public [Symbol.for("nodejs.util.inspect.custom")](): string {
        return this.toString();
    }

    public constructor(options: ServerSecureChannelLayerOptions) {
        super();

        this.#onResponse = null;
        this.#idVerification = {};
        this.#abort_has_been_called = false;
        this.#_remoteAddress = "";
        this.#_remotePort = 0;
        this.#clientPublicKey = null;
        this.#clientPublicKeyLength = 0;
        this.#clientCertificate = null;
        this.#transport = new ServerTCP_transport({
            adjustLimits: options.adjustTransportLimits
        });

        this.channelId = getNextChannelId();
        this.#tokenStack = new TokenStack(this.channelId);

        this.#parent = options.parent;

        this.#protocolVersion = 0;

        this.#lastTokenId = 0;

        this.timeout = options.timeout || 30000; // connection timeout

        this.#defaultSecureTokenLifetime = options.defaultSecureTokenLifetime || 600000;
        /* c8 ignore start */
        doDebug &&
            debugLog(
                "server secure channel layer timeout = ",
                this.timeout,
                "defaultSecureTokenLifetime = ",
                this.#defaultSecureTokenLifetime
            );
        /* c8 ignore stop */

        // at first use a anonymous connection
        const securityHeader = new AsymmetricAlgorithmSecurityHeader({
            receiverCertificateThumbprint: null,
            securityPolicyUri: SecurityPolicy.None,
            senderCertificate: null
        });

        this.#startReceiveTick = 0;
        this.#endReceiveTick = 0;
        this.#startSendResponseTick = 0;
        this.#endSendResponseTick = 0;
        this.#_bytesRead_before = 0;
        this.#_bytesWritten_before = 0;

        this.securityMode = MessageSecurityMode.Invalid;
        // use to send response
        this.#messageChunker = new MessageChunker({
            securityHeader, // for OPN
            securityMode: MessageSecurityMode.Invalid,
            maxMessageSize: this.#transport.maxMessageSize,
            maxChunkCount: this.#transport.maxChunkCount
        });

        this.#timeoutId = null;

        this.#transactionsCount = 0;

        this.sessionTokens = {};

        this.#objectFactory = options.objectFactory;

        // xx #422 self.setMaxListeners(200); // increase the number of max listener
    }

    public getTransportSettings() {
        return { maxMessageSize: this.#transport.maxMessageSize };
    }

    #maxResponseBodySize?: { securityMode: MessageSecurityMode; value: number };
    /**
     * The largest response body this channel can send, or 0 for no limit: the client's
     * MaxMessageSize, and its MaxChunkCount times the body one chunk carries under the
     * channel's security (OPC 10000-6 v1.05.07 §7.1.2.3). A response sized to MaxMessageSize alone
     * can still need one chunk more than the client accepts, and is then refused.
     */
    public getMaxResponseBodySize(): number {
        if (this.#maxResponseBodySize?.securityMode !== this.securityMode) {
            const { tokenId, securityOptions } = this.#_get_security_for_MSG(this.#newestTokenIdOfClient);
            if (this.securityMode !== MessageSecurityMode.None && !securityOptions) {
                // no keys yet to size a secured chunk: nothing better than the message size
                return this.#transport.maxMessageSize;
            }
            this.#messageChunker.securityMode = this.securityMode;
            const value = this.#messageChunker.maxBodySize("MSG", {
                channelId: this.channelId,
                securityHeader: new SymmetricAlgorithmSecurityHeader({ tokenId }),
                securityOptions: {
                    chunkSize: this.#transport.receiveBufferSize,
                    requestId: 1,
                    signatureLength: 0,
                    plainBlockSize: 0,
                    cipherBlockSize: 0,
                    sequenceHeaderSize: 0,
                    ...securityOptions
                }
            });
            this.#maxResponseBodySize = { securityMode: this.securityMode, value };
        }
        return this.#maxResponseBodySize.value;
    }

    public dispose(): void {
        /* c8 ignore next */
        doDebug && debugLog("ServerSecureChannelLayer#dispose");
        this.#_stop_open_channel_watch_dog();
        assert(!this.#timeoutId, "timeout must have been cleared");

        this.#parent = null;
        this.#objectFactory = undefined;
        // release the bound certificate/key-operations pair (may be a pair
        // the server has already rotated away from)
        this.#boundCertificateChain = null;
        this.#boundKeyOperations = null;
        this.#boundEcKeyOperations = null;
        this.#boundIdentity = null;

        if (this.#messageBuilder) {
            this.#messageBuilder.dispose();
            this.#messageBuilder = undefined;
        }

        if (this.#messageChunker) {
            this.#messageChunker.dispose();
        }
        if (this.#transport) {
            this.#transport.dispose();
            (this as unknown as { transport: undefined | ServerTCP_transport }).transport = undefined;
        }
        this.channelId = 0xdeadbeef;
        this.#timeoutId = null;
        this.sessionTokens = {};
        this.removeAllListeners();
    }

    public abruptlyInterrupt(): void {
        const clientSocket = this.#transport._socket;
        if (clientSocket) {
            clientSocket.end();
            clientSocket.destroy();
        }
    }

    /**
     * the endpoint associated with this secure channel
     *
     */
    public getEndpointDescription(
        _securityMode: MessageSecurityMode,
        securityPolicy: SecurityPolicy,
        endpointUri: string | null
    ): EndpointDescription | null {
        if (!this.#parent) {
            return null; // throw new Error("getEndpointDescription - no parent");
        }
        return this.#parent.getEndpointDescription(this.securityMode, securityPolicy, endpointUri);
    }

    public setSecurity(securityMode: MessageSecurityMode, securityPolicy: SecurityPolicy): void {
        if (!this.#messageBuilder) {
            this.#_build_message_builder();
        }
        assert(this.#messageBuilder);
        // TODO verify that the endpoint really supports this mode
        this.#messageBuilder?.setSecurity(securityMode, securityPolicy);
    }

    /**
     * The X509 DER form certificate chain this channel is bound to
     * (captured from the parent on first access — see the note on
     * `#boundCertificateChain`).
     */
    public getCertificateChain(): Certificate[] {
        if (!this.#boundCertificateChain) {
            if (!this.#parent) {
                throw new Error("expecting a valid parent");
            }
            this.#boundCertificateChain = this.#parent.getCertificateChain();
        }
        return this.#boundCertificateChain;
    }

    /**
     * The X509 DER form (leaf) certificate this channel is bound to.
     */
    public getCertificate(): Certificate {
        return this.getCertificateChain()[0];
    }

    public getSignatureLength(): PublicKeyLength {
        const firstCertificateInChain = this.getCertificate();
        const cert = exploreCertificateInfo(firstCertificateInChain);
        return cert.publicKeyLength; // 1024 bits = 128Bytes or 2048=256Bytes
    }

    /** The key-operations object this channel is bound to (same pinning rule as `#boundCertificateChain`). */
    #boundKeyOperations: IKeyOperations | null = null;
    /** resolved before the OPN response when the provider is asynchronous-only (HSM/KMS). */
    #cachedKeyMetadata: KeyMetadata | EcKeyMetadata | null = null;
    /** the operations of a key on a curve this channel is bound to, and null for another key */
    #boundEcKeyOperations: IEcKeyOperations | null = null;
    /** the identity for the policy of this channel, when the parent gives one for each policy */
    #boundIdentity: ApplicationIdentity | null = null;
    /** the shared secret of the response in progress: made with the server nonce, used for the keys */
    #sharedSecret: Buffer | null = null;
    /** the input key material of the keys of the current token, for a policy with SecureChannelEnhancements */
    #currentIkm: Buffer | null = null;
    /** the signature of the first OpenSecureChannel response, kept for the life of the channel */
    #channelThumbprint: Buffer | null = null;
    /** the signature of the first OpenSecureChannel request, until the first response is signed with it */
    #firstRequestSignature: Buffer | null = null;

    /**
     * The ChannelThumbprint (OPC 10000-6, 6.7.5): the signature of the first OpenSecureChannel
     * response, for a policy with SecureChannelEnhancements. It is null with another policy.
     *
     * @unstable
     */
    public get channelThumbprint(): Buffer | null {
        return this.#channelThumbprint;
    }

    /**
     * The channel's key as an opaque sign/decrypt object, pinned on first
     * access for the channel's whole lifetime (Part 6 §6.7.2/§6.7.4 — see
     * the note on `#boundCertificateChain`): a key rotation on the parent
     * changes what NEW channels bind, never what this one uses. This is the
     * channel's ONLY key access: raw private-key material never enters the
     * channel layer.
     */
    public getKeyOperations(): IKeyOperations {
        if (!this.#boundKeyOperations) {
            if (!this.#parent) {
                throw new Error("ServerSecureChannelLayer has no parent to obtain key operations from");
            }
            this.#boundKeyOperations = this.#parent.getKeyOperations();
        }
        return this.#boundKeyOperations;
    }

    /**
     * The key that signs for the application on this channel: the key of the certificate that
     * {@link getCertificateChain} gives. It is a key on an elliptic curve when the policy of the
     * channel is for such a key, and the RSA key of {@link getKeyOperations} for another policy.
     * @internal node-opcua plumbing: may change in a minor release.
     */
    public getIdentityKeyOperations(): IKeyOperations | IEcKeyOperations {
        return this.#_ecKeyOperations() ?? this.getKeyOperations();
    }

    /**
     *  This intialize the transport layer (TCP) used by this secure channel
     *
     *  the function will also wait for the Hello Message from the client.
     *  ( in the transport layer )
     *  and will initialize the OpenSecureChannelRequest watchdog and return
     *  to the caller.
     *  This means that the secure channel is ready to receive an OpenSecureChannelRequest
     *
     */
    public init(socket: ISocketLike, callback: ErrorCallback): void {
        this.#_prepareTransportTimeout();
        this.#transport.init(socket, (err?: Error | null) => this.#_onTransportInitialized(err, callback));
        this.#_installTransportCloseListener();
    }

    /**
     * Initialize this SecureChannel for a REVERSE connection (OPC UA Part 6 §7.1.3).
     *
     * Identical to {@link init} except that the transport first sends a ReverseHello ("RHE")
     * on the (server-created, outbound) socket before waiting for the Client's "HEL". Once the
     * HEL/ACK handshake completes the flow is byte-identical to a normal inbound connection.
     *
     * @param socket        an already-connected outbound socket to the Client
     * @param reverseHello  the ServerUri (server ApplicationUri) and EndpointUrl to advertise
     */
    public initReverse(
        socket: ISocketLike,
        reverseHello: { serverUri: string; endpointUrl: string },
        callback: ErrorCallback
    ): void {
        this.#_prepareTransportTimeout();
        this.#transport.initReverse(socket, reverseHello, (err?: Error | null) => this.#_onTransportInitialized(err, callback));
        this.#_installTransportCloseListener();
    }

    #_prepareTransportTimeout(): void {
        const minTimeout = 2000;
        // set the transport timeout
        this.#transport.timeout = Math.max(minTimeout, this.timeout);
        /* c8 ignore next */
        doDebug && debugLog("Setting socket timeout to ", this.#transport.timeout);
    }

    #_installTransportCloseListener(): void {
        // detect transport closure
        this.#transport_socket_close_listener = (err: Error | null) => {
            /* c8 ignore next */
            doDebug && debugLog(`transport has send 'close' event ${err ? err.message : "null"}`);
            this.#_abort(err || new Error("Transport closed abruptly"));
        };
        this.#transport.on("close", this.#transport_socket_close_listener);
    }

    #_onTransportInitialized(err: Error | null | undefined, callback: ErrorCallback): void {
        // the transport is now initialized or has failed to initialize
        if (err) {
            // failed to initialize the transport ( most likely a timeout has occurred)
            // or a errorneous Hello message has been received
            /* c8 ignore next */
            doDebug && debugLog("ServerSecureChannelLayer : Transport layer has failed to initialize");
            callback(err);
            return;
        }
        // we know this means that it has received the TCP "Hello" Message
        // and has sent a "Acknowledge" Message

        this.#_build_message_builder();

        this.#_rememberClientAddressAndPort();

        // adjust sizes;
        this.#messageChunker.maxMessageSize = this.#transport.maxMessageSize;
        this.#messageChunker.maxChunkCount = this.#transport.maxChunkCount;

        // bind low level TCP transport to messageBuilder
        this.#transport.on("chunk", (messageChunk: Buffer) => {
            /* c8 ignore start */
            if (doTraceIncomingChunk) {
                console.log(hexDump(messageChunk));
            }
            /* c8 ignore stop */
            this.#messageBuilder?.feed(messageChunk);
        });
        /* c8 ignore start */
        if (doDebug) {
            debugLog("ServerSecureChannelLayer : Transport layer has been initialized");
            debugLog("... now waiting for OpenSecureChannelRequest...");
        }
        /* c8 ignore stop */

        ServerSecureChannelLayer.registry.register(this);

        this.#_wait_for_open_secure_channel_request(this.timeout);
        callback();
    }

    /**
     * @internal
     */
    public send_response(msgType: string, response: Response, message: Message, callback?: ErrorCallback): void {
        const request = message.request;
        const requestId = message.requestId;
        assert(allowNullRequestId || requestId !== 0);

        if (this.aborted) {
            /* c8 ignore next */
            doDebug && debugLog("channel has been terminated , cannot send responses");
            callback?.(new Error("Aborted"));
            return;
        }

        // an asynchronous-only key-operations provider (HSM/KMS) must have
        // its key facts resolved before the OPN response is built — the
        // chunker needs the signature length up front
        if (msgType === "OPN" && this.securityMode !== MessageSecurityMode.None && !this.#cachedKeyMetadata) {
            const keyOperations = this.#_ecKeyOperations() ?? (this.#parent ? this.getKeyOperations() : null);
            if (keyOperations && typeof keyOperations.getKeyMetadataSync !== "function") {
                keyOperations.getKeyMetadata().then(
                    (keyMetadata) => {
                        this.#cachedKeyMetadata = keyMetadata;
                        this.send_response(msgType, response, message, callback);
                    },
                    (err: Error) => callback?.(err)
                );
                return;
            }
        }

        /* c8 ignore start */
        if (doDebug) {
            assert(request.schema);
            assert(allowNullRequestId || requestId > 0);
            // verify that response for a given requestId is only sent once.
            if (!this.#idVerification) {
                this.#idVerification = {};
            }
            assert(!this.#idVerification[requestId], " response for requestId has already been sent !! - Internal Error");
            this.#idVerification[requestId] = requestId;
        }
        /* c8 ignore stop */

        if (doPerfMonitoring) {
            // record tick : send response received.
            this.#startSendResponseTick = get_clock_tick();
        }

        const requestTokenId =
            message.securityHeader instanceof SymmetricAlgorithmSecurityHeader ? message.securityHeader.tokenId : 0;
        const channelId = this.channelId;

        let securityHeader = message.securityHeader;
        let tokenId = requestTokenId;
        let securityOptions: SecureMessageData | null;
        if (msgType === "OPN") {
            securityOptions = this.#_get_security_options_for_OPN(response);
        } else {
            const security = this.#_get_security_for_MSG(requestTokenId);
            securityOptions = security.securityOptions;
            if (security.tokenId !== requestTokenId && securityHeader instanceof SymmetricAlgorithmSecurityHeader) {
                // the header names the token whose keys secure the message: the client reads it with these keys
                tokenId = security.tokenId;
                securityHeader = new SymmetricAlgorithmSecurityHeader({ tokenId });
            }
        }

        const chunkSize = this.#transport.receiveBufferSize;
        const options: ChunkMessageParameters = {
            channelId,
            securityOptions: {
                chunkSize,
                requestId,
                // to be adjusted
                signatureLength: 0,
                plainBlockSize: 0,
                cipherBlockSize: 0,
                sequenceHeaderSize: 0,
                ...securityOptions
            },
            securityHeader
        };

        response.responseHeader.requestHandle = request.requestHeader.requestHandle;

        if (message.request.requestHeader.returnDiagnostics === 0) {
            response.responseHeader.serviceDiagnostics = null;
        } else {
            // #  to do
        }
        // if (0 && doDebug) {
        //     debugLog(" options ", options);
        //     analyze_object_binary_encoding(response as any as BaseUAObject);
        // }

        /* c8 ignore start */
        if (doTraceServerMessage) {
            traceResponseMessage(response, tokenId, channelId, this.#counter);
        }
        /* c8 ignore stop */

        if (this.#onResponse) {
            this.#onResponse(msgType, response, message);
        }
        // the answer to an OpenSecureChannelRequest: the response, or the
        // ServiceFault refusing it (secured as OPN, or in clear as ERR)
        if (msgType === "OPN" || msgType === "ERR") {
            this.emit("openSecureChannelResponse", response);
        }

        this.#transactionsCount += 1;

        this.#messageChunker.securityMode = this.securityMode;

        let responseBytes = 0;
        const chunkCallback = (chunk: Buffer | null) => {
            if (chunk) {
                responseBytes += chunk.length;
                this.#_send_chunk(chunk);
            } else {
                this.#_responseSent(message, responseBytes);
                /* c8 ignore start */
                if (doPerfMonitoring) {
                    // record tick 3 : transaction completed.
                    this.#endSendResponseTick = get_clock_tick();
                    this.#_record_transaction_statistics();
                    // dump some statistics about transaction ( time and sizes )
                    _dump_transaction_statistics(this.#last_transaction_stats);
                }
                /* c8 ignore stop */
                callback?.();
                this.emit("transaction_done");
            }
        };

        if (options.securityOptions.signBufferAsyncFunc) {
            // the OPN signature is produced by a remote (HSM/KMS) provider:
            // chunks go out as each one's signing settles, in order
            this.#messageChunker.chunkSecureMessageAsync(msgType, options, response as BaseUAObject, chunkCallback).then(
                (statusCode) => {
                    if (statusCode.isNotGood()) {
                        this.#_handle_send_response_failure(msgType, response, message, statusCode, callback);
                    }
                },
                (err: Error) => {
                    errorLog("asynchronous signing of the outgoing response failed: ", err.message);
                    this.#_handle_send_response_failure(msgType, response, message, StatusCodes.BadSecurityChecksFailed, callback);
                }
            );
            return;
        }

        const statusCode = this.#messageChunker.chunkSecureMessage(msgType, options, response as BaseUAObject, chunkCallback);
        if (statusCode.isNotGood()) {
            this.#_handle_send_response_failure(msgType, response, message, statusCode, callback);
        }
    }

    /** ServiceFault fallback when a response could not be chunked/signed (never recurses on a ServiceFault). */
    #_handle_send_response_failure(
        msgType: string,
        response: Response,
        message: Message,
        statusCode: StatusCode,
        callback?: ErrorCallback
    ): void {
        if (response instanceof ServiceFault) {
            // We are already trying to send a ServiceFault and
            // it failed again (e.g. security layer error or
            // message size exceeded). Do NOT recurse — that would
            // cause infinite recursion and a stack overflow.
            errorLog(
                "send_response: failed to send ServiceFault, " + "aborting to prevent infinite recursion. " + "statusCode =",
                statusCode.toString()
            );
            // nothing will be sent for this request: it no longer holds a place
            this.#_responseSent(message, 0);
            callback?.(new Error(`Failed to send ServiceFault: ${statusCode.toString()}`));
            return;
        }
        // The original response could not be chunked.
        // Try sending a ServiceFault instead.
        this.send_response(
            msgType,
            new ServiceFault({
                responseHeader: { serviceResult: statusCode }
            }),
            message,
            callback
        );
    }

    public getRemoteIPAddress(): string {
        return (this.#transport?._socket as Socket)?.remoteAddress || "";
    }

    public getRemotePort(): number {
        return (this.#transport?._socket as Socket)?.remotePort || 0;
    }

    public getRemoteFamily(): string {
        return (this.#transport?._socket as Socket)?.remoteFamily || "";
    }

    /**
     * Abruptly close a Server SecureChannel ,by terminating the underlying transport.
     *
     */
    public close(callback?: ErrorCallback): void {
        callback = callback || (() => {});
        if (!this.#transport) {
            if (typeof callback === "function") {
                callback();
            }
            return;
        }
        /* c8 ignore next */
        doDebug && debugLog("ServerSecureChannelLayer.close");
        this.#status = "closing";
        // close socket
        this.#transport.disconnect(() => {
            this.#status = "closed";
            this.#_abort(new Error("Transport disconnected as we closed the Server SecureChannel"));
            if (typeof callback === "function") {
                callback();
            }
        });
    }

    protected async checkCertificate(certificate: Certificate | null, securityPolicy?: SecurityPolicy): Promise<StatusCode> {
        if (!certificate) {
            return StatusCodes.Good;
        }
        /* c8 ignore start */
        if (!this.certificateManager) {
            return StatusCodes.BadInternalError;
        }
        /* c8 ignore stop */
        let statusCode = await this.certificateManager.checkCertificate(certificate);
        if (statusCode.isGood()) {
            const profileStatus = checkApplicationCertificateProfile(certificate, securityPolicy);
            if (profileStatus.isNotGood()) {
                return profileStatus;
            }
        }
        // Allow the parent (e.g. OPCUAServerEndPoint) to relax
        // certain certificate errors based on application-level
        // policy (e.g. NoConfiguration state during GDS onboarding).
        this.#clientCertificateTrustRelaxed = false;
        if (statusCode.isNotGood() && this.#parent?.adjustCertificateStatus) {
            statusCode = await this.#parent.adjustCertificateStatus(statusCode, certificate);
            this.#clientCertificateTrustRelaxed = statusCode.isGood();
        }
        return statusCode;
    }

    /**
     * The operations of the private key of this channel when it is on an elliptic curve, and null
     * for another key, or before the identity of the channel is known.
     */
    #_ecKeyOperations(): IEcKeyOperations | null {
        return this.#boundEcKeyOperations;
    }

    /**
     * Asks the parent for the identity of the policy of the OpenSecureChannel request, one time:
     * the channel keeps its certificate chain and its key for its whole life (see the note on
     * `#boundCertificateChain`).
     */
    #_bindIdentity(securityPolicy: SecurityPolicy, receiverCertificateThumbprint: Buffer | null): ApplicationIdentity | null {
        if (!this.#boundIdentity) {
            const identity = this.#parent?.getApplicationIdentity?.(securityPolicy, receiverCertificateThumbprint) ?? null;
            if (!identity) {
                return null;
            }
            this.#boundIdentity = identity;
            this.#boundCertificateChain = identity.certificateChain;
            if (isEcKeyOperations(identity.keyOperations)) {
                this.#boundEcKeyOperations = identity.keyOperations;
            } else {
                this.#boundKeyOperations = identity.keyOperations;
            }
        }
        return this.#boundIdentity;
    }

    /**
     * The key that reads an OpenSecureChannel chunk of `securityPolicy`, for a parent that has an
     * identity for each policy. The family of the key is the family of the policy, or the chunk
     * is refused.
     */
    #_keyChoiceForOpenSecureChannel(
        securityPolicy: SecurityPolicy,
        securityHeader: AsymmetricAlgorithmSecurityHeader
    ): OpenSecureChannelKeyChoice {
        const cryptoFactory = getCryptoFactory(securityPolicy);
        const policyIsForCurve = !!cryptoFactory && getAsymmetricKeyType(cryptoFactory) === "ec";
        const identity = this.#_bindIdentity(securityPolicy, securityHeader.receiverCertificateThumbprint || null);
        if (!identity || isEcKeyOperations(identity.keyOperations) !== policyIsForCurve) {
            return { refuse: StatusCodes.BadSecurityPolicyRejected };
        }
        return isEcKeyOperations(identity.keyOperations) ? { acceptSignedOnly: true } : { keyOperations: identity.keyOperations };
    }

    /** true when the private key of this channel is on an elliptic curve */
    #_keyIsOnCurve(): boolean {
        return this.#_ecKeyOperations() !== null;
    }

    /**
     * Good for a policy that a SecureChannel can be opened with by this server: the policy None,
     * an RSA policy when its key is an RSA key, or a policy for a key on an elliptic curve when
     * its key is on a curve.
     */
    #_checkSecurityPolicy(securityPolicy: SecurityPolicy): StatusCode {
        const status = isValidSecurityPolicy(securityPolicy);
        if (securityPolicy === SecurityPolicy.Invalid || securityPolicy === SecurityPolicy.None) {
            return status;
        }
        const cryptoFactory = getCryptoFactory(securityPolicy);
        const policyIsForCurve = !!cryptoFactory && getAsymmetricKeyType(cryptoFactory) === "ec";
        if (status.isGood()) {
            // a key on a curve cannot decrypt the OpenSecureChannel message of an RSA policy
            return !policyIsForCurve && this.#_keyIsOnCurve() ? StatusCodes.BadSecurityPolicyRejected : status;
        }
        if (policyIsForCurve && this.#_keyIsOnCurve()) {
            reportSecurityPolicyIsExperimental(cryptoFactory);
            return StatusCodes.Good;
        }
        return status;
    }

    #_build_message_builder() {
        const identityByPolicy = typeof this.#parent?.getApplicationIdentity === "function";
        // use to receive client requests
        this.#messageBuilder = new MessageBuilder(this.#tokenStack.clientKeyProvider(), {
            name: "server",
            objectFactory: this.#objectFactory,
            // the channel-pinned key operations: the decrypt key must stay
            // the pair this channel was created with, across rotation
            // (parent-less channels — some tests — get none, like before)
            // A parent with an identity for each policy gives the key when the policy of the
            // OpenSecureChannel request is read: a key on an elliptic curve reads a message that is
            // signed and not encrypted.
            keyOperations: this.#parent && !identityByPolicy ? this.getKeyOperations() : undefined,
            onOpenSecureChannelHeader: identityByPolicy
                ? (securityPolicy, securityHeader) => this.#_keyChoiceForOpenSecureChannel(securityPolicy, securityHeader)
                : undefined,
            maxChunkSize: this.#transport.receiveBufferSize,
            maxChunkCount: this.#transport.maxChunkCount,
            maxMessageSize: this.#transport.maxMessageSize
        });
        const lean = this.#parent?.leanRequestHandler;
        if (lean) {
            const parent = this.#parent as ServerSecureChannelParent;
            const builder = this.#messageBuilder;
            builder.rawRequestHandler = (typeId, body, offset) => {
                const securityHeader = builder.securityHeader;
                const sequenceHeader = builder.sequenceHeader;
                if (!(securityHeader instanceof SymmetricAlgorithmSecurityHeader) || !sequenceHeader) return false;
                if (this.#_isClosing()) return false;
                // the checks #_on_common_message makes of any MSG: a failure goes that way, to be reported there
                const securityToken = this.#tokenStack.getToken(securityHeader.tokenId);
                if (!securityToken || builder.channelId !== securityToken.channelId) return false;
                // the admission of #_admit: a request answered at once must not overtake those waiting for room,
                // nor add to a transport already holding the response budget
                if (this.#waiting.length > 0 || this.#transport.queuedBytes >= CHANNEL_RESPONSE_BUDGET) return false;
                this.#_note_token_of_client(securityHeader.tokenId);
                return lean.call(parent, this, typeId, body, offset, sequenceHeader.requestId, securityHeader);
            };
        }
        /* c8 ignore start */
        if (doDebug) {
            debugLog(" this.transport.maxChunkCount", this.#transport.maxChunkCount);
            debugLog(" this.transport.maxMessageSize", this.#transport.maxMessageSize);
        }
        /* c8 ignore stop */

        this.#messageBuilder.on("invalid_message", (request, statusCode, msgType, securityHeader, requestId, channelId) => {
            // OPN decode failures need the open-channel refusal path, which is separate.
            if (msgType === "MSG") {
                const requestWithHeader = request as BaseUAObject & { requestHeader?: RequestHeader | null };
                // A registered type can be a response. An empty header gives the fault requestHandle 0.
                // decodeErrorStatusCode ensures that the object is never dispatched as a request.
                requestWithHeader.requestHeader ??= new RequestHeader(null);
                this.#_on_common_message(requestWithHeader as Request, msgType, securityHeader, requestId, channelId, statusCode);
            }
        });
        this.#messageBuilder.on("error", (err, statusCode) => {
            warningLog("ServerSecureChannel:MessageBuilder: ", err.message, statusCode.toString());
            /* c8 ignore start */
            if (doDebug) {
                debugLog(chalk.red("Error "), err.message /* err.stack */);
                debugLog(chalk.red("Server is now closing socket, without further notice"));
            }
            /* c8 ignore stop */

            this.#transport.sendErrorMessage(statusCode, err.message);
            // close socket immediately
            this.close(() => {
                /* */
            });
        });
    }

    #_sendFatalErrorAndAbort(statusCode: StatusCode, description: string, _message: Message, callback: ErrorCallback): void {
        /* c8 ignore next */
        doDebug && debugLog("_sendFatalErrorAndAbort", statusCode.toString(), description);
        this.#transport.sendErrorMessage(statusCode, description);
        if (!this.#transport) {
            callback(new Error("Transport has been closed"));
            return;
        }
        this.#status = "closing";
        this.#transport.disconnect(() => {
            this.close(() => {
                this.#status = "closed";
                callback(new Error(`${description} statusCode = ${statusCode.toString()}`));
            });
        });
    }

    #_has_endpoint_for_security_mode_and_policy(securityMode: MessageSecurityMode, securityPolicy: SecurityPolicy): boolean {
        if (!this.#parent) {
            return true;
        }
        const endpoint_desc = this.getEndpointDescription(securityMode, securityPolicy, null);
        return endpoint_desc !== null;
    }

    #_rememberClientAddressAndPort(): void {
        if (this.#transport?._socket) {
            this.#_remoteAddress = this.#transport._socket.remoteAddress || "";
            this.#_remotePort = this.#transport._socket.remotePort || 0;
        }
    }

    #_prepare_security_token(
        openSecureChannelRequest: OpenSecureChannelRequest,
        derivedKeys: DerivedKeys1 | null
    ): ChannelSecurityToken {
        const adjustLifetime = (requestedLifetime: number) => {
            let revisedLifetime = requestedLifetime;
            if (revisedLifetime === 0) {
                revisedLifetime = this.#defaultSecureTokenLifetime;
            } else {
                revisedLifetime = Math.min(this.#defaultSecureTokenLifetime, revisedLifetime);
                revisedLifetime = Math.max(ServerSecureChannelLayer.g_MinimumSecureTokenLifetime, revisedLifetime);
            }
            return revisedLifetime;
        };

        const requestedLifetime = openSecureChannelRequest.requestedLifetime;
        const revisedLifetime = adjustLifetime(requestedLifetime);

        doDebug && debugLog("revisedLifeTime = ", revisedLifetime, "requestedLifeTime = ", requestedLifetime);

        this.#lastTokenId += 1;
        const securityToken = new ChannelSecurityToken({
            channelId: this.channelId,
            createdAt: new Date(), // now
            revisedLifetime,
            tokenId: this.#lastTokenId // todo ?
        });

        if (hasTokenExpired(securityToken)) {
            warningLog("Token has already expired", securityToken);
        }
        this.#tokenStack.pushNewToken(securityToken, derivedKeys);
        return securityToken;
    }

    #_stop_open_channel_watch_dog() {
        if (this.#timeoutId) {
            /* c8 ignore next */
            doDebug && debugLog("stopping open channel watch dog");
            clearTimeout(this.#timeoutId);
            this.#timeoutId = null;
        }
        if (this.#open_secure_channel_onceClose) {
            this.#transport.removeListener("close", this.#open_secure_channel_onceClose);
            this.#open_secure_channel_onceClose = null;
        }
    }

    #_cleanup_pending_timers() {
        this.#_stop_open_channel_watch_dog();
        if (this.#refusalCloseTimer) {
            clearTimeout(this.#refusalCloseTimer);
            this.#refusalCloseTimer = null;
        }
    }

    #_cancel_wait_for_open_secure_channel_request_timeout() {
        this.#_stop_open_channel_watch_dog();
    }

    #_install_wait_for_open_secure_channel_request_timeout(timeoutFoOpenChannelRequest: number) {
        /* c8 ignore start */
        if (doDebug) {
            debugLog("_install_wait_for_open_secure_channel_request_timeout:");
            debugLog("  Installing wait of OpenSecureChannelRequest");
            debugLog("    timeoutFoOpenChannelRequest =", timeoutFoOpenChannelRequest, "ms");
            debugLog("    transport.timeout           =", this.#transport.timeout, "ms");
        }
        /* c8 ignore stop */
        assert(!this.#timeoutId, " timeout already started");
        assert(!this.#open_secure_channel_onceClose, " close listener already installed");

        this.#open_secure_channel_onceClose = (_err: Error | null) => {
            /* c8 ignore start */
            if (doDebug) {
                debugLog("_install_wait_for_open_secure_channel_request_timeout:");
                debugLog("    transport has been closed");
            }
            /* c8 ignore stop */
            this.#open_secure_channel_onceClose = null;
            this.#_stop_open_channel_watch_dog();

            this.close(() => {
                const err = new Error(`Timeout waiting for OpenChannelRequest (A) (timeout was ${timeoutFoOpenChannelRequest} ms)`);
                this.emit("abort", err);
            });
        };
        this.#transport.prependOnceListener("close", this.#open_secure_channel_onceClose);

        this.#timeoutId = setTimeout(() => {
            /* c8 ignore start */
            if (doDebug) {
                debugLog("_install_wait_for_open_secure_channel_request_timeout:");
                debugLog("     Timeout has expired !");
            }
            /* c8 ignore stop */
            this.#timeoutId = null;
            this.#_stop_open_channel_watch_dog();

            const msg = `Timeout waiting for OpenChannelRequest (B) (timeout was " + ${timeoutFoOpenChannelRequest}  ms)`;

            const err = new Error(msg);
            this.emit("abort", err);
            /* c8 ignore next */
            doDebug && debugLog(err.message);
            this.close((_err) => {
                /* c8 ignore start */
                if (doDebug) {
                    debugLog("_install_wait_for_open_secure_channel_request_timeout:");
                    debugLog("  closed()");
                }
                /* c8 ignore stop */
            });
        }, timeoutFoOpenChannelRequest);
    }

    #_on_initial_open_secure_channel_request(request: Request, requestId: number, channelId: number) {
        /* c8 ignore next */
        doDebug && debugLog("Just received first OpenSecureChannelRequest");
        this.#status = "connecting";

        /* c8 ignore start */
        if (doTraceServerMessage) {
            traceRequestMessage(request as Request, channelId, this.#counter);
        }
        /* c8 ignore stop */

        /* c8 ignore start */
        if (!(this.#messageBuilder?.sequenceHeader && this.#messageBuilder.securityHeader)) {
            const securityHeader = new AsymmetricAlgorithmSecurityHeader({ securityPolicyUri: SecurityPolicy.None });
            return this.#_on_OpenSecureChannelRequestError(StatusCodes.BadCommunicationError, "internal error", {
                request,
                requestId,
                securityHeader
            });
        }
        /* c8 ignore stop */

        const message = {
            request,
            requestId,
            securityHeader: this.#messageBuilder.securityHeader
        };

        //xx  requestId = this.messageBuilder.sequenceHeader.requestId;
        /* c8 ignore start */
        if (requestId < 0) {
            return this.#_on_OpenSecureChannelRequestError(StatusCodes.BadCommunicationError, "Invalid requestId", message);
        }
        /* c8 ignore stop */

        let description: string = "";

        // expecting a OpenChannelRequest as first communication message
        /* c8 ignore start */
        if (!(request instanceof OpenSecureChannelRequest)) {
            description = "Expecting OpenSecureChannelRequest";
            return this.#_on_OpenSecureChannelRequestError(StatusCodes.BadCommunicationError, description, message);
        }
        /* c8 ignore stop */
        this.emit("openSecureChannelRequest", request);
        // the signature of the request: the first response is signed after it (OPC 10000-6, 6.7.5)
        this.#firstRequestSignature =
            request.requestType === SecurityTokenRequestType.Issue
                ? (this.#messageBuilder.openSecureChannelSignature ?? null)
                : null;

        // check that the request is a OpenSecureChannelRequest

        /* c8 ignore start */
        if (doDebug) {
            debugLog(this.#messageBuilder.sequenceHeader.toString());
            debugLog(this.#messageBuilder.securityHeader.toString());
            debugLog(request.toString());
        }
        /* c8 ignore stop */

        const asymmetricSecurityHeader = this.#messageBuilder.securityHeader as AsymmetricAlgorithmSecurityHeader;

        const securityMode = request.securityMode;
        this.securityMode = securityMode;
        this.#messageBuilder.securityMode = securityMode;

        const securityPolicy = message.securityHeader
            ? fromURI(asymmetricSecurityHeader.securityPolicyUri)
            : SecurityPolicy.Invalid;

        // check security header
        const securityPolicyStatus: StatusCode = this.#_checkSecurityPolicy(securityPolicy);
        if (securityPolicyStatus !== StatusCodes.Good) {
            description = ` Unsupported securityPolicyUri ${asymmetricSecurityHeader.securityPolicyUri}`;
            return this.#_on_OpenSecureChannelRequestError(securityPolicyStatus, description, message);
        }

        const hasEndpoint = this.#_has_endpoint_for_security_mode_and_policy(securityMode, securityPolicy);
        if (!hasEndpoint) {
            // there is no
            description = ` This server doesn't not support  ${securityPolicy.toString()} ${securityMode.toString()}`;
            return this.#_on_OpenSecureChannelRequestError(StatusCodes.BadSecurityPolicyRejected, description, message);
        }

        // a policy can ask for chunks of a minimum size: the sizes of the transport are known here
        if (securityMode !== MessageSecurityMode.None) {
            const tooSmall = checkMinimumChunkSize(getCryptoFactory(securityPolicy), {
                receiveBufferSize: this.#transport.receiveBufferSize,
                sendBufferSize: this.#transport.sendBufferSize
            });
            if (tooSmall) {
                warningLog(tooSmall);
                return this.#_on_OpenSecureChannelRequestError(StatusCodes.BadSecurityPolicyRejected, tooSmall, message);
            }
        }

        this.#messageBuilder
            .on("message", (request, msgType, securityHeader, requestId, channelId) => {
                this.#_on_common_message(request as Request, msgType, securityHeader, requestId, channelId);
            })
            .on("error", (err: Error, statusCode: StatusCode, _requestId: number | null) => {
                /** */
                this.#transport.sendErrorMessage(statusCode, err.message);
                this.close(() => {
                    /** */
                });
            })
            .on("startChunk", () => {
                /* c8 ignore start */
                if (doPerfMonitoring) {
                    // record tick 0: when the first chunk is received
                    this.#startReceiveTick = get_clock_tick();
                }
                /* c8 ignore stop */
            });

        // handle initial OpenSecureChannelRequest
        this.#_process_certificates(message, (err: Error | null, statusCode?: StatusCode) => {
            /* c8 ignore start */
            if (err || !statusCode) {
                description = `Internal Error ${err?.message}`;
                return this.#_on_OpenSecureChannelRequestError(statusCode || StatusCodes.BadInternalError, description, message);
            }
            /* c8 ignore stop */

            if (statusCode.isNotGood()) {
                warningLog("Sender Certificate thumbprint ", getThumbprint(asymmetricSecurityHeader.senderCertificate));
                // OPCUA specification v1.02 part 6 page 42 $6.7.4
                // If an error occurs after the  Server  has verified  Message  security  it  shall  return a  ServiceFault  instead
                // of a OpenSecureChannel  response. The  ServiceFault  Message  is described in  Part  4,   7.28.
                //
                // The certificate manager's verdict stays as it is (rejected folder,
                // audit events, diagnostics); only what goes on the wire is narrowed.
                return this.#_on_OpenSecureChannelRequestError(
                    openSecureChannelRefusalStatus(statusCode),
                    "certificate invalid",
                    message
                );
            }
            this.#_handle_OpenSecureChannelRequest(message);
        });
    }

    #_wait_for_open_secure_channel_request(timeout: number) {
        this.#_install_wait_for_open_secure_channel_request_timeout(timeout);

        const errorHandler = (_err: Error) => {
            this.#_cancel_wait_for_open_secure_channel_request_timeout();

            if (this.#messageBuilder) {
                this.#messageBuilder.removeListener("message", messageHandler);
                const err = new Error("/Expecting OpenSecureChannelRequest to be valid ");
                this.emit("abort", err);
            }
        };

        const messageHandler = (
            request: BaseUAObject,
            _msgType: string,
            _securityHeader: SecurityHeader,
            requestId: number,
            channelId: number
        ) => {
            this.#_cancel_wait_for_open_secure_channel_request_timeout();
            this.#messageBuilder?.removeListener("error", errorHandler);
            this.#_on_initial_open_secure_channel_request(request as Request, requestId, channelId);
        };
        this.#messageBuilder?.prependOnceListener("error", errorHandler);
        this.#messageBuilder?.once("message", messageHandler);
    }

    write(messageChunk: Buffer) {
        this.#transport?.write(messageChunk);
    }
    #_send_chunk(messageChunk: Buffer) {
        this.write(messageChunk);
    }

    /**
     * The first response of a policy with SecureChannelEnhancements is signed after the bytes of the
     * signature of the first request, and its own signature is the ChannelThumbprint
     * (OPC 10000-6, 6.7.5). A renewal is signed as with the other policies.
     */
    #_openSecureChannelSigning(cryptoFactory: CryptoFactory, response?: Response): OpenSecureChannelSigning | undefined {
        if (
            !usesSecureChannelEnhancements(cryptoFactory) ||
            !(response instanceof OpenSecureChannelResponse) ||
            !this.#firstRequestSignature ||
            this.#channelThumbprint
        ) {
            return undefined;
        }
        const signedSuffix = this.#firstRequestSignature;
        this.#firstRequestSignature = null;
        return {
            signedSuffix,
            onSignature: (signature) => {
                this.#channelThumbprint = Buffer.from(signature);
            }
        };
    }

    #_get_security_options_for_OPN(response?: Response): SecureMessageData | null {
        // The OpenSecureChannel Messages are signed and encrypted if the SecurityMode is
        // not None(even  if the SecurityMode is Sign). With a policy that has no asymmetric
        // encryption they are signed only.
        if (this.securityMode === MessageSecurityMode.None) {
            return null;
        }

        const keyOperations = this.#_ecKeyOperations() ?? this.getKeyOperations();
        /* c8 ignore start */
        if (!this.#messageBuilder) {
            throw new Error("invalid or missing message builder : necessary to sign");
        }
        /* c8 ignore stop */
        if (!keyOperations) {
            throw new Error("invalid or missing key operations : necessary to sign");
        }
        const cryptoFactory = getCryptoFactory(this.#messageBuilder.securityPolicy);
        /* c8 ignore start */
        if (!cryptoFactory) {
            throw new Error("Internal Error: ServerSecureChannelLayer must have a crypto strategy");
        }
        /* c8 ignore stop */
        if (getAsymmetricKeyType(cryptoFactory) === "ec") {
            // send_response resolves the metadata of an asynchronous-only provider before building the OPN response
            return makeOpenSecureChannelSecurityOptions(
                cryptoFactory,
                keyOperations,
                null,
                this.#cachedKeyMetadata,
                this.#_openSecureChannelSigning(cryptoFactory, response)
            );
        }
        // a factory with no signParams is refused before the key of the client is looked at, as before
        getSignParams(cryptoFactory);

        assert(this.#clientPublicKeyLength >= 0);

        const receiverPublicKey = this.#clientPublicKey;
        if (!receiverPublicKey) {
            // this could happen if certificate was wrong
            // throw new Error("Invalid receiverPublicKey");
            return null;
        }
        // send_response resolves the metadata of an asynchronous-only provider before building the OPN response
        return makeOpenSecureChannelSecurityOptions(cryptoFactory, keyOperations, receiverPublicKey, this.#cachedKeyMetadata);
    }

    /**
     * The keys that secure a message of the server, and the id of their token, which the header
     * of the message must name: the client reads the message with the keys of that token.
     * {@link TokenStack.chooseTokenForSending} holds the choice.
     */
    #_get_security_for_MSG(requestTokenId: number): { tokenId: number; securityOptions: SecureMessageData | null } {
        if (this.securityMode === MessageSecurityMode.None) {
            return { tokenId: requestTokenId, securityOptions: null };
        }
        const chosen = this.#tokenStack.chooseTokenForSending(requestTokenId, this.#newestTokenIdOfClient);
        if (!chosen) {
            /* c8 ignore start */
            errorLog(`no valid token available at all, securityMode=${MessageSecurityMode[this.securityMode]}`);
            return { tokenId: requestTokenId, securityOptions: null };
            /* c8 ignore stop */
        }
        if (chosen.tokenId !== requestTokenId) {
            debugLog(`response to a request of token ${requestTokenId} secured with token ${chosen.tokenId}`);
        }
        if (!chosen.derivedKeys.derivedServerKeys) {
            /* c8 ignore start */
            errorLog("derivedServerKeys is null despite having a valid token");
            return { tokenId: chosen.tokenId, securityOptions: null };
            /* c8 ignore stop */
        }
        return {
            tokenId: chosen.tokenId,
            securityOptions: getOptionsForSymmetricSignAndEncrypt(this.securityMode, chosen.derivedKeys.derivedServerKeys)
        };
    }

    /** records the token of a message of the client: from then on the server secures its messages with it */
    #_note_token_of_client(tokenId: number): void {
        if (tokenId > this.#newestTokenIdOfClient) {
            this.#newestTokenIdOfClient = tokenId;
        }
    }

    /**
     * _process_certificates extracts client public keys from client certificate
     *  and store them in self.receiverPublicKey and self.receiverCertificate
     *  it also caches self.receiverPublicKeyLength.
     *
     *  so they can be used by security channel.
     */

    #_process_certificates(message: Message, callback: Callback2<StatusCode>): void {
        const asymmSecurityHeader = message.securityHeader as AsymmetricAlgorithmSecurityHeader;

        // verify certificate
        let clientCertificate = asymmSecurityHeader ? asymmSecurityHeader.senderCertificate : null;
        const requestedSecurityPolicy = coerceSecurityPolicy(asymmSecurityHeader?.securityPolicyUri || SecurityPolicy.Invalid);
        this.checkCertificate(clientCertificate, requestedSecurityPolicy)
            .then((statusCode: StatusCode) => {
                if (statusCode.isNotGood()) {
                    const description = `Sender Certificate Error ${statusCode.toString()}`;
                    warningLog(chalk.cyan(description), chalk.bgCyan.yellow(statusCode?.toString()));
                    const chain = split_der(clientCertificate || Buffer.alloc(0));
                    warningLog("Sender Certificate = ", chain.map((c) => getThumbprint(c)?.toString("hex")).join("\n"));
                    /**
                     * notify the observers that the certificate of the client has been refused.
                     * certificate is the sender certificate chain as received, or null.
                     * @event certificateRefused
                     */
                    this.emit("certificateRefused", statusCode, clientCertificate || null);
                }

                this.#clientCertificate = null;
                this.#clientPublicKey = null;
                this.#clientPublicKeyLength = 0;

                // ignore receiverCertificate that have a zero length
                /* c8 ignore start */
                if (clientCertificate && clientCertificate.length === 0) {
                    clientCertificate = null;
                }
                /* c8 ignore stop */

                if (clientCertificate) {
                    // extract public key
                    extractPublicKeyFromCertificate(clientCertificate, (err, keyPem) => {
                        if (!err) {
                            if (keyPem) {
                                this.#clientCertificate = clientCertificate;
                                const clientPublicKey = createPublicKey(keyPem);
                                this.#clientPublicKey = toCryptoKeyObject(clientPublicKey);
                                this.#clientPublicKeyLength =
                                    clientPublicKey.asymmetricKeyType === "rsa" ? rsaLengthPublicKey(keyPem) : 0;
                            }
                            callback(null, statusCode);
                        } else {
                            callback(err);
                        }
                    });
                } else {
                    this.#clientPublicKey = null;
                    callback(null, statusCode);
                }
            })
            .catch((err) => callback(err));
    }

    #_prepare_response_security_header(request: OpenSecureChannelRequest, message: Message): AsymmetricAlgorithmSecurityHeader {
        let securityHeader: AsymmetricAlgorithmSecurityHeader;
        // senderCertificate:
        //    The X509v3 certificate assigned to the sending application instance.
        //    This is a DER encoded blob.
        //    This indicates what private key was used to sign the MessageChunk.
        //    This field shall be null if the message is not signed.
        // receiverCertificateThumbprint:
        //    The thumbprint of the X509v3 certificate assigned to the receiving application
        //    The thumbprint is the SHA1 digest of the DER encoded form of the certificate.
        //    This indicates what public key was used to encrypt the MessageChunk
        //   This field shall be null if the message is not encrypted.
        const evaluateReceiverThumbprint = () => {
            if (this.securityMode === MessageSecurityMode.None) return null;

            /* c8 ignore next: this should never happen */
            if (!this.#clientCertificate) return null;

            const part1 = split_der(this.#clientCertificate)[0];
            const requestedPolicy = coerceSecurityPolicy(
                (message.securityHeader as AsymmetricAlgorithmSecurityHeader).securityPolicyUri || SecurityPolicy.Invalid
            );
            const cryptoFactory = requestedPolicy === SecurityPolicy.Invalid ? null : getCryptoFactory(requestedPolicy);
            return makeReceiverCertificateThumbprint(cryptoFactory, part1);
        };

        switch (request.securityMode) {
            case MessageSecurityMode.Invalid:
                this.securityPolicy = SecurityPolicy.Invalid;
                securityHeader = new AsymmetricAlgorithmSecurityHeader({
                    receiverCertificateThumbprint: null, // message not encrypted
                    securityPolicyUri: SecurityPolicy.Invalid,
                    senderCertificate: null // message not signed
                });
                break;
            case MessageSecurityMode.None:
                this.securityPolicy = SecurityPolicy.None;
                securityHeader = new AsymmetricAlgorithmSecurityHeader({
                    receiverCertificateThumbprint: null, // message not encrypted
                    securityPolicyUri: SecurityPolicy.None,
                    senderCertificate: null // message not signed
                });
                break;
            case MessageSecurityMode.Sign:
            case MessageSecurityMode.SignAndEncrypt: {
                const receiverCertificateThumbprint = evaluateReceiverThumbprint();
                const asymmClientSecurityHeader = message.securityHeader as AsymmetricAlgorithmSecurityHeader;
                this.securityPolicy = coerceSecurityPolicy(asymmClientSecurityHeader.securityPolicyUri || SecurityPolicy.Invalid);
                const maxSenderCertificateSize = undefined;
                const partialCertificateChain = getPartialCertificateChain(this.getCertificateChain(), maxSenderCertificateSize);

                if (this.securityPolicy === SecurityPolicy.Invalid) {
                    warningLog("Invalid Security Policy", this.securityPolicy);
                }

                /* c8 ignore start */
                securityHeader = new AsymmetricAlgorithmSecurityHeader({
                    securityPolicyUri: asymmClientSecurityHeader.securityPolicyUri,
                    /**
                     * The thumbprint of the X.509 v3 Certificate assigned to the receiving application Instance.
                     * The thumbprint is the CertificateDigest of the DER encoded form of the Certificate.
                     * This indicates what public key was used to encrypt the MessageChunk.
                     * This field shall be null if the Message is not encrypted.
                     */
                    receiverCertificateThumbprint,
                    /**
                     * The X.509 v3 Certificate assigned to the sending application Instance.
                     *  This is a DER encoded blob.
                     * The structure of an X.509 v3 Certificate is defined in X.509 v3.
                     * The DER format for a Certificate is defined in X690
                     * This indicates what Private Key was used to sign the MessageChunk.
                     * The Stack shall close the channel and report an error to the application
                     * if the SenderCertificate is too large for the buffer size supported by the transport layer.
                     * This field shall be null if the Message is not signed.
                     * If the Certificate is signed by a CA, the DER encoded CA Certificate may be
                     * appended after the Certificate in the byte array. If the CA Certificate is also
                     * signed by another CA this process is repeated until the entire Certificate chain
                     * is in the buffer or if MaxSenderCertificateSize limit is reached (the process
                     * stops after the last whole Certificate that can be added without exceeding
                     * the MaxSenderCertificateSize limit).
                     * Receivers can extract the Certificates from the byte array by using the Certificate
                     * size contained in DER header (see X.509 v3).
                     */
                    senderCertificate: combine_der(partialCertificateChain) // certificate of the private key used to sign the message
                });
                /* c8 ignore stop */
                break;
            }
            default:
                throw new Error(`BadSecurityModeRejected: unexpected securityMode ${request.securityMode}`);
        }
        return securityHeader;
    }

    #_check_client_nonce(clientNonce: Nonce): StatusCode {
        if (this.securityMode !== MessageSecurityMode.None) {
            /* c8 ignore start */
            if (!this.#messageBuilder?.securityPolicy) {
                return StatusCodes.BadSecurityModeRejected;
            }
            /* c8 ignore stop */
            const cryptoFactory = getCryptoFactory(this.#messageBuilder.securityPolicy);
            if (!cryptoFactory) {
                return StatusCodes.BadSecurityModeRejected;
            }
            if (!clientNonce) {
                warningLog(chalk.red("warning client Nonce is missing"));
                return StatusCodes.BadNonceInvalid;
            }
            const expectedNonceLength =
                cryptoFactory.keyEstablishment?.initiatorNonceLength ?? getSecureChannelNonceLength(cryptoFactory);
            if (clientNonce.length !== expectedNonceLength) {
                warningLog(
                    chalk.red("warning client Nonce length doesn't match server nonce length"),
                    clientNonce.length,
                    " !== ",
                    expectedNonceLength
                );
                // what can we do
                // - just ignore it ?
                // - or adapt serverNonce length to clientNonce Length ?
                // xx self.serverNonce = crypto.randomBytes(self.clientNonce.length);
                // - or adapt clientNonce length to serverNonce Length ?
                // xx self.clientNonce = self.clientNonce.subarray(0,self.serverNonce.length);
                //
                // - or abort connection ? << LET BE SAFE AND CHOOSE THIS ONE !
                return StatusCodes.BadSecurityModeRejected; // ToDo check code
            }

            /* c8 ignore start */
            if (nonceAlreadyBeenUsed(clientNonce)) {
                warningLog(
                    chalk.red("OPCUAServer with secure connection: this client nonce has already been used"),
                    clientNonce.toString("hex")
                );
                return StatusCodes.BadNonceInvalid;
            }
            /* c8 ignore stop */
        }
        return StatusCodes.Good;
    }
    #_make_serverNonce(clientNonce: Nonce): Nonce | null {
        if (this.securityMode !== MessageSecurityMode.None && this.#messageBuilder) {
            const cryptoFactory = getCryptoFactory(this.#messageBuilder.securityPolicy);
            // serverNonce: A random number that shall not be used in any other request. A new
            //    serverNonce shall be generated for each time a SecureChannel is renewed.
            //    This parameter shall have a length equal to key size used for the symmetric
            //    encryption algorithm that is identified by the securityPolicyUri.
            if (!cryptoFactory) {
                return randomBytes(0);
            }
            // random bytes, or the nonce of the key establishment, made from the nonce of the client.
            // The shared secret is kept for the keys, just after. It throws when the nonce of the client is not valid.
            const { nonce, secret } = makeServerSecureChannelNonce(cryptoFactory, clientNonce);
            this.#sharedSecret = secret;
            return nonce;
        }
        return null;
    }
    #_make_derivedKeys(serverNonce: Nonce | null, clientNonce: Nonce | null, isRenewal: boolean): SecureChannelKeys | null {
        if (this.securityMode !== MessageSecurityMode.None) {
            /* c8 ignore start */
            if (!serverNonce || !clientNonce || !this.#messageBuilder) {
                throw new Error("Internal Error");
            }
            /* c8 ignore stop */
            const cryptoFactory = getCryptoFactory(this.#messageBuilder.securityPolicy);
            /* c8 ignore start */
            if (!cryptoFactory) {
                throw new Error("Internal Error");
            }
            /* c8 ignore stop */
            const sharedSecret = this.#sharedSecret;
            this.#sharedSecret = null;
            return computeSecureChannelKeys(
                cryptoFactory,
                this.securityMode,
                sharedSecret,
                serverNonce,
                clientNonce,
                isRenewal ? this.#currentIkm : null
            );
        }
        return null;
    }
    #_handle_OpenSecureChannelRequest(messageRequest: Message) {
        this.beforeHandleOpenSecureChannelRequest()
            .then(() => {
                let description: string = "";
                // If the SecurityMode is not None then the Server shall verify that a SenderCertificate and a
                // ReceiverCertificateThumbprint were specified in the SecurityHeader.
                /* c8 ignore start */
                if (!messageRequest.securityHeader) {
                    return this.#_on_OpenSecureChannelRequestError(
                        StatusCodes.BadSecurityModeRejected,
                        "invalid security header",
                        messageRequest
                    );
                }
                /* c8 ignore stop */

                const request = messageRequest.request as OpenSecureChannelRequest;
                const requestId = messageRequest.requestId;

                /* c8 ignore start */
                if (request.securityMode === MessageSecurityMode.Invalid) {
                    return this.#_on_OpenSecureChannelRequestError(
                        StatusCodes.BadSecurityModeRejected,
                        "invalid security mode",
                        messageRequest
                    );
                }
                /* c8 ignore stop */

                // let prepare self.securityHeader;
                const securityHeader = this.#_prepare_response_security_header(request, messageRequest);

                /* c8 ignore start */
                if (!(requestId !== 0 && requestId > 0)) {
                    warningLog("OpenSecureChannelRequest: requestId");
                    return this.#_on_OpenSecureChannelRequestError(
                        StatusCodes2.BadTcpInternalError,
                        "invalid request",
                        messageRequest
                    );
                }
                /* c8 ignore stop */

                const statusCodeClientNonce = this.#_check_client_nonce(request.clientNonce);
                if (statusCodeClientNonce.isNotGood()) {
                    return this.#_on_OpenSecureChannelRequestError(statusCodeClientNonce, "invalid nonce", messageRequest);
                }

                if (!this.#_check_receiverCertificateThumbprint(messageRequest.securityHeader)) {
                    description =
                        "Server#OpenSecureChannelRequest : Invalid receiver certificate thumbprint : the thumbprint doesn't match server certificate !";
                    return this.#_on_OpenSecureChannelRequestError(StatusCodes.BadCertificateInvalid, description, messageRequest);
                }

                let serverNonce: Nonce | null;
                let derivedKeys: SecureChannelKeys | null;
                try {
                    serverNonce = this.#_make_serverNonce(request.clientNonce);
                    derivedKeys = this.#_make_derivedKeys(
                        serverNonce,
                        request.clientNonce,
                        request.requestType === SecurityTokenRequestType.Renew
                    );
                } catch (err) {
                    // the nonce of the client is not a public key of the curve of the policy
                    return this.#_on_OpenSecureChannelRequestError(
                        StatusCodes.BadNonceInvalid,
                        `invalid nonce: ${(err as Error).message}`,
                        messageRequest
                    );
                }
                const securityToken: ChannelSecurityToken = this.#_prepare_security_token(request, derivedKeys);
                if (derivedKeys) {
                    this.#currentIkm = derivedKeys.ikm ?? null;
                }
                const response: Response = new OpenSecureChannelResponse({
                    responseHeader: { serviceResult: StatusCodes.Good },
                    securityToken: securityToken,
                    serverNonce: serverNonce || undefined,
                    serverProtocolVersion: this.#protocolVersion
                });
                /* c8 ignore start */
                if (doTraceServerMessage) {
                    console.log("Transport maxMessageSize = ", this.#transport.maxMessageSize);
                    console.log("Transport maxChunkCount  = ", this.#transport.maxChunkCount);
                }
                /* c8 ignore stop */

                const messageResponse = {
                    ...messageRequest,
                    securityHeader: securityHeader
                };

                this.send_response("OPN", response, messageResponse, (_err) => {
                    const responseHeader = response.responseHeader;
                    if (responseHeader.serviceResult !== StatusCodes.Good) {
                        warningLog("OpenSecureChannelRequest Closing communication ", responseHeader.serviceResult.toString());
                        this.#status = "closing";
                        this.close();
                    } else if (!this.#_isClosing()) {
                        this.#status = "open";
                        this.emit("open");
                        if (request.requestType === SecurityTokenRequestType.Renew) {
                            /**
                             * notify the observers that the client has renewed the security token
                             * of the channel. The token carries no key material.
                             * @event securityTokenRenewed
                             */
                            this.emit("securityTokenRenewed", securityToken);
                        }
                    }
                });
            })
            .catch((err) => {
                errorLog("OpenSecureChannelRequest: cannot handle the request", (err as Error).message);
                try {
                    this.#_on_OpenSecureChannelRequestError(StatusCodes.BadInternalError, "internal error", messageRequest);
                } catch (err2) {
                    errorLog("OpenSecureChannelRequest: cannot answer the request", (err2 as Error).message);
                }
            });
    }

    #_abort(err: Error) {
        this.#status = "closed";

        /* c8 ignore next */
        doDebug && debugLog("ServerSecureChannelLayer#_abort");

        if (this.#abort_has_been_called) {
            /* c8 ignore next */
            doDebug && debugLog("Warning => ServerSecureChannelLayer#_abort has already been called");
            return;
        }

        ServerSecureChannelLayer.registry.unregister(this);

        this.#abort_has_been_called = true;
        // the requests not started yet never will be
        this.#waiting = [];
        this.#inProgress.clear();
        this.#inProgressBytes = 0;

        this.#_cleanup_pending_timers();
        /**
         * notify the observers that the SecureChannel has aborted.
         * the reason could be :
         *   - a CloseSecureChannelRequest has been received.
         *   - a invalid message has been received
         * the event is sent after the underlying transport layer has been closed.
         *
         * @event abort
         */
        this.emit("abort", err);
        /* c8 ignore next */
        doDebug && debugLog("ServerSecureChannelLayer emitted abort event");
    }

    #_record_transaction_statistics() {
        this.#_bytesRead_before = this.#_bytesRead_before || 0;
        this.#_bytesWritten_before = this.#_bytesWritten_before || 0;

        this.#last_transaction_stats = {
            bytesRead: this.bytesRead - this.#_bytesRead_before,
            bytesWritten: this.bytesWritten - this.#_bytesWritten_before,

            lap_reception: this.#endReceiveTick - this.#startReceiveTick,

            lap_processing: this.#startSendResponseTick - this.#endReceiveTick,

            lap_emission: this.#endSendResponseTick - this.#startSendResponseTick
        };

        // final operation in statistics
        this.#_bytesRead_before = this.bytesRead;
        this.#_bytesWritten_before = this.bytesWritten;
    }
    /**
     * A later OpenSecureChannel request renews the token of the channel. It comes from the
     * application that opened the channel: it has the security mode of the channel and it is
     * signed with the certificate of that client (OPC 10000-4, 5.5.2). The MessageBuilder already
     * refuses another policy than the policy of the channel.
     * @returns the reason to refuse the request, or null
     */
    #_checkRenewalRequest(request: OpenSecureChannelRequest, securityHeader: SecurityHeader): string | null {
        if (request.requestType !== SecurityTokenRequestType.Renew) {
            return "an open channel takes a request to renew its token only";
        }
        if (this.#lastTokenId === 0) {
            return "the channel has no token to renew yet";
        }
        if (request.securityMode !== this.securityMode) {
            return "the security mode of the renewal is not the security mode of the channel";
        }
        if (this.securityMode === MessageSecurityMode.None) {
            return null;
        }
        const sender = securityHeader instanceof AsymmetricAlgorithmSecurityHeader ? securityHeader.senderCertificate : null;
        const senderLeaf = sender && sender.length > 0 ? split_der(sender)[0] : null;
        const clientLeaf = this.#clientCertificate ? split_der(this.#clientCertificate)[0] : null;
        if (!senderLeaf || !clientLeaf || !senderLeaf.equals(clientLeaf)) {
            return "the renewal is not signed with the certificate of the client of the channel";
        }
        return null;
    }

    /** true once the channel is going away: it takes no more messages and does not open again */
    #_isClosing(): boolean {
        return this.#status === "closing" || this.#status === "closed";
    }

    #_on_common_message(
        request: Request,
        msgType: string,
        securityHeader: SecurityHeader,
        requestId: number,
        channelId: number,
        decodeErrorStatusCode?: StatusCode
    ) {
        /* c8 ignore start */
        if (doTraceServerMessage && !decodeErrorStatusCode) {
            traceRequestMessage(request, channelId, this.#counter);
        }
        /* c8 ignore stop */

        if (this.#_isClosing()) {
            debugLog(`${msgType} message ignored: the channel is ${this.#status}`);
            return;
        }

        /* c8 ignore start */
        if (!this.#messageBuilder?.sequenceHeader) {
            throw new Error("Internal Error");
        }
        /* c8 ignore stop */

        requestId = this.#messageBuilder.sequenceHeader.requestId;

        const message: Message = {
            channel: this,
            request,
            securityHeader,
            requestId,
            decodeErrorStatusCode
        };
        if (msgType === "CLO" /* && request.schema.name === "CloseSecureChannelRequest" */) {
            this.close();
        } else if (msgType === "OPN" && request.schema.name === "OpenSecureChannelRequest") {
            // intercept client request to renew security Token
            const refusal = this.#_checkRenewalRequest(request as OpenSecureChannelRequest, securityHeader);
            if (refusal) {
                this.#_on_OpenSecureChannelRequestError(StatusCodes.BadSecurityChecksFailed, refusal, message);
                return;
            }
            this.emit("openSecureChannelRequest", request);
            this.#_handle_OpenSecureChannelRequest(message);
        } else {
            if (request.schema.name === "CloseSecureChannelRequest" && !decodeErrorStatusCode) {
                warningLog("WARNING : RECEIVED a CloseSecureChannelRequest with msgType=", msgType);
                this.close();
            } else {
                /* c8 ignore start */
                if (doPerfMonitoring) {
                    // record tick 1 : after message has been received, before message processing
                    this.#endReceiveTick = get_clock_tick();
                }
                /* c8 ignore stop */

                const getTokenId = (securityHeader: SecurityHeader): number => {
                    if (securityHeader instanceof SymmetricAlgorithmSecurityHeader) {
                        return securityHeader.tokenId;
                    }
                    return 0;
                };
                const tokenId = getTokenId(securityHeader);

                const securityToken = this.#tokenStack.getToken(tokenId);
                if (!securityToken) {
                    const _tokenStack = this.#tokenStack;
                    const description = `cannot find security token ${tokenId}  ${msgType}`;
                    return this.#_sendFatalErrorAndAbort(StatusCodes.BadCommunicationError, description, message, () => {});
                }
                if (securityToken && channelId !== securityToken.channelId) {
                    // response = new ServiceFault({responseHeader: {serviceResult: certificate_status}});
                    const description = `Invalid channelId specified = ${channelId}  <> ${securityToken.channelId}`;
                    return this.#_sendFatalErrorAndAbort(StatusCodes.BadCommunicationError, description, message, () => {
                        /** */
                    });
                }
                this.#_note_token_of_client(tokenId);
                /**
                 * notify the observer that a OPCUA message has been received.
                 * It is up to one observer to call send_response or _send_ServiceFault_and_abort to complete
                 * the transaction.
                 */
                this.#_admit(message);
            }
        }
    }

    /** starts the request now, or once the responses already on their way have made room */
    #_admit(message: Message): void {
        if (!message.decodeErrorStatusCode && isHeldByServer(message)) {
            this.emit("message", message);
            return;
        }
        if (this.#waiting.length === 0 && this.#_canStart(message)) {
            this.#_start(message);
            return;
        }
        this.#waiting.push(message);
        this.#_startWaiting();
    }

    #_estimate(message: Message): number {
        return this.#responseEstimates.get(message.request.schema.name) ?? UNKNOWN_RESPONSE_ESTIMATE;
    }

    #_canStart(message: Message): boolean {
        if (this.#transport.queuedBytes >= CHANNEL_RESPONSE_BUDGET) {
            return false;
        }
        if (this.#inProgress.size === 0) {
            return true;
        }
        return (
            this.#inProgress.size < MAX_REQUESTS_IN_PROGRESS &&
            this.#inProgressBytes + this.#_estimate(message) <= CHANNEL_RESPONSE_BUDGET
        );
    }

    #_start(message: Message): void {
        const estimate = this.#_estimate(message);
        this.#inProgress.set(message, estimate);
        this.#inProgressBytes += estimate;
        if (message.decodeErrorStatusCode) {
            const response = new ServiceFault({
                responseHeader: { serviceResult: message.decodeErrorStatusCode }
            });
            this.send_response("MSG", response, message);
            return;
        }
        this.emit("message", message);
    }

    #_startWaiting(): void {
        if (this.#draining) {
            return;
        }
        this.#draining = true;
        try {
            while (this.#waiting.length > 0 && !this.aborted && this.#_canStart(this.#waiting[0])) {
                this.#_start(this.#waiting.shift() as Message);
            }
            if (this.#waiting.length > 0 && !this.#drainScheduled && this.#transport.queuedBytes >= CHANNEL_RESPONSE_BUDGET) {
                // nothing else wakes a channel whose socket is full and whose requests are all answered
                this.#drainScheduled = true;
                this.#transport.onceDrained(() => {
                    this.#drainScheduled = false;
                    this.#_startWaiting();
                });
            }
        } finally {
            this.#draining = false;
        }
    }

    /** a response has been handed to the socket: `bytes` of it */
    #_responseSent(message: Message, bytes: number): void {
        const estimate = this.#inProgress.get(message);
        if (estimate === undefined) {
            return;
        }
        this.#inProgress.delete(message);
        this.#inProgressBytes -= estimate;
        const service = message.request.schema.name;
        const previous = this.#responseEstimates.get(service);
        this.#responseEstimates.set(service, previous === undefined ? bytes : previous * 0.75 + bytes * 0.25);
        this.#_startWaiting();
    }

    /**
     * verify that the receiverCertificateThumbprint send by the client
     * matching the CertificateThumbPrint of the server
     */
    #_check_receiverCertificateThumbprint(clientSecurityHeader: SecurityHeader): boolean {
        if (clientSecurityHeader instanceof SymmetricAlgorithmSecurityHeader) {
            return true; // nothing we can do here
        }

        if (clientSecurityHeader.receiverCertificateThumbprint) {
            // check if the receiverCertificateThumbprint is my certificate thumbprint
            const serverCertificate = this.getCertificate();
            const policy = coerceSecurityPolicy(clientSecurityHeader.securityPolicyUri || SecurityPolicy.Invalid);
            const myCertificateThumbPrint = makeReceiverCertificateThumbprint(
                policy === SecurityPolicy.Invalid || policy === SecurityPolicy.None ? null : getCryptoFactory(policy),
                serverCertificate
            );
            const myCertificateThumbPrintHex = myCertificateThumbPrint.toString("hex");
            const receiverCertificateThumbprintHex = clientSecurityHeader.receiverCertificateThumbprint.toString("hex");
            const thisIsMyCertificate = myCertificateThumbPrintHex === receiverCertificateThumbprintHex;
            if (doDebug && !thisIsMyCertificate) {
                /* c8 ignore start */
                doDebug &&
                    debugLog(
                        "receiverCertificateThumbprint do not match server certificate",
                        `${receiverCertificateThumbprintHex} <> ${myCertificateThumbPrintHex}`
                    );
                /* c8 ignore stop */
            }
            return thisIsMyCertificate;
        }
        return true;
    }

    // Bad_CertificateHostNameInvalid            The HostName used to connect to a Server does not match a HostName in the
    //                                           Certificate.
    // Bad_CertificateIssuerRevocationUnknown    It was not possible to determine if the Issuer Certificate has been revoked.
    // Bad_CertificateIssuerUseNotAllowed        The Issuer Certificate may not be used for the requested operation.
    // Bad_CertificateIssuerTimeInvalid          An Issuer Certificate has expired or is not yet valid.
    // Bad_CertificateIssuerRevoked              The Issuer Certificate has been revoked.
    // Bad_CertificateInvalid                    The certificate provided as a parameter is not valid.
    // Bad_CertificateRevocationUnknown          It was not possible to determine if the Certificate has been revoked.
    // Bad_CertificateRevoked                    The Certificate has been revoked.
    // Bad_CertificateTimeInvalid                The Certificate has expired or is not yet valid.
    // Bad_CertificateUriInvalid                 The URI specified in the ApplicationDescription does not match the URI in the Certificate.
    // Bad_CertificateUntrusted                  The Certificate is not trusted.
    // Bad_CertificateUseNotAllowed              The Certificate may not be used for the requested operation.

    // Bad_RequestTypeInvalid     The security token request type is not valid.
    // Bad_SecurityModeRejected   The security mode does not meet the requirements set by the Server.
    // Bad_SecurityPolicyRejected The security policy does not meet the requirements set by the Server.
    // Bad_SecureChannelIdInvalid
    // Bad_NonceInvalid

    /**
     * Refuse the OpenSecureChannel.
     *
     * Part 6 6.7.4: once the Server has verified the security of the request,
     * an error is answered with a ServiceFault in place of the
     * OpenSecureChannel response, secured as that response would be: signed
     * with the server key and encrypted for the public key of the
     * SenderCertificate, which is there and usable even when the certificate
     * itself is refused. The client then reads the status the server decided
     * on. Answered with a transport-level ERR message instead (Part 6 7.1.3,
     * meant for faults of the transport itself) the refusal said nothing: the
     * CTT's stack reported the connect as Good and its Security Certificate
     * Validation scripts failed with "the connection was granted", and
     * node-opcua's own client only saw a closed socket (FEAT-39).
     *
     * The ERR message remains where nothing can be secured: a signed request
     * whose policy is unknown, whose endpoint does not exist, or whose
     * certificate yields no usable key. A request in mode None asks for no
     * security and is answered with a plain ServiceFault whatever the error
     * (a None request refused because the server has no None endpoint reads
     * BadSecurityPolicyRejected at the client).
     */
    #_on_OpenSecureChannelRequestError(serviceResult: StatusCode, description: string, message: Message) {
        warningLog("ServerSecureChannel sendError: ", serviceResult.toString(), { description }, message.request.constructor.name);
        this.#status = "closing";

        const serviceFault = new ServiceFault({
            responseHeader: {
                serviceResult,
                timestamp: new Date(),
                stringTable: [description, serviceResult.toString()]
            }
        });
        // the client reads the fault before the socket goes; the delay also keeps
        // a rejected peer from hammering the server with new connections
        const closeAfterwards = () => {
            this.#refusalCloseTimer = setTimeout(() => {
                this.#refusalCloseTimer = null;
                this.close();
            }, ServerSecureChannelLayer.closeDelayAfterRefusal);
        };

        setTimeout(() => {
            const securedMessage = this.#_prepare_refusal_message(message);
            if (securedMessage) {
                try {
                    this.send_response("OPN", serviceFault, securedMessage, closeAfterwards);
                    return;
                } catch (err) {
                    warningLog(
                        "ServerSecureChannel: cannot secure the ServiceFault, falling back to ERR: ",
                        (err as Error).message
                    );
                }
            }
            this.securityMode = MessageSecurityMode.None;
            this.send_response("ERR", serviceFault, message, closeAfterwards);
        }, ServerSecureChannelLayer.throttleTime); // Throttling keep connection on hold for a while.
    }

    /**
     * The message to answer a refused OpenSecureChannelRequest with, when the
     * refusal can be secured as the request asked: the response security
     * header (server certificate, thumbprint of the client certificate), for
     * `send_response("OPN", ...)` to sign and encrypt. `null` when it cannot:
     * no OpenSecureChannelRequest yet, a security mode this channel cannot
     * sign for, or no public key extracted from the client certificate.
     */
    #_prepare_refusal_message(message: Message): Message | null {
        const request = message.request;
        if (!(request instanceof OpenSecureChannelRequest) || !message.securityHeader) {
            return null;
        }
        switch (this.securityMode) {
            case MessageSecurityMode.None:
                break;
            case MessageSecurityMode.Sign:
            case MessageSecurityMode.SignAndEncrypt:
                if (!this.#clientPublicKey || !this.#messageBuilder || !getCryptoFactory(this.#messageBuilder.securityPolicy)) {
                    return null;
                }
                break;
            default:
                return null;
        }
        return {
            ...message,
            securityHeader: this.#_prepare_response_security_header(request, message)
        };
    }
}

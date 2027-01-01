/**
 * @module node-opcua-secure-channel
 */
import { createPublicKey } from "node:crypto";
import { EventEmitter } from "node:events";
import { types } from "node:util";

import chalk from "chalk";

import { assert } from "node-opcua-assert";
import { BinaryStream } from "node-opcua-binary-stream";
import { readMessageHeader, verify_message_chunk } from "node-opcua-chunkmanager";
import { getKeyOperationsFromProvider, getPartialCertificateChain } from "node-opcua-common";
import { type EcKeyMetadata, type IEcKeyOperations, isEcKeyOperations } from "node-opcua-crypto";
import {
    type Certificate,
    combine_der,
    extractPublicKeyFromCertificate,
    type IKeyOperations,
    type KeyMetadata,
    type PrivateKey,
    type PublicKey,
    type PublicKeyPEM
} from "node-opcua-crypto/web";
import { checkDebugFlag, hexDump, make_debugLog, make_errorLog, make_warningLog } from "node-opcua-debug";
import type { BaseUAObject } from "node-opcua-factory";
import {
    type ChannelSecurityToken,
    coerceMessageSecurityMode,
    MessageSecurityMode,
    SymmetricAlgorithmSecurityHeader
} from "node-opcua-service-secure-channel";
import type { ErrorCallback } from "node-opcua-status-code";
import { type CallbackT, type StatusCode, StatusCodes } from "node-opcua-status-code";
import {
    defaultClientTransportFactory,
    doTraceChunk,
    type IClientTransport,
    type IClientTransportFactory,
    TCPErrorMessageReceivedError,
    type TransportSettingsOptions
} from "node-opcua-transport";
import { get_clock_tick, timestamp } from "node-opcua-utils";
import type { ApplicationIdentity } from "../application_identity.js";
import { keyKindOfCurveKey, policyAcceptsKeyKind } from "../certificate_key_kind.js";
import {
    extractFirstCertificateInChain,
    type ICertificateKeyPairProvider,
    type Request,
    type Response,
    type ServiceFaultAnnotatedError
} from "../common.js";
import {
    checkOpenSecureChannelAnswerHeader,
    computeSecureChannelKeys,
    ecKeyOperationsOfProvider,
    makeClientSecureChannelNonce,
    type SecureChannelKeys
} from "../key_agreement.js";
import { toCryptoKeyObject } from "../key_object.js";
import { MessageBuilder } from "../message_builder.js";
import { type ChunkMessageParameters, MessageChunker } from "../message_chunker.js";
import { messageHeaderToString } from "../message_header_to_string.js";
import type { SecurityHeader } from "../secure_message_chunk_manager.js";
import {
    type CryptoFactory,
    checkMinimumChunkSize,
    coerceSecurityPolicy,
    getAsymmetricKeyType,
    getCryptoFactory,
    getOptionsForSymmetricSignAndEncrypt,
    getSignParams,
    makeOpenSecureChannelSecurityOptions,
    makeReceiverCertificateThumbprint,
    type OpenSecureChannelSigning,
    reportSecurityPolicyIsExperimental,
    type SecureMessageData,
    SecurityPolicy,
    toURI,
    usesSecureChannelEnhancements
} from "../security_policy.js";
import {
    AsymmetricAlgorithmSecurityHeader,
    CloseSecureChannelRequest,
    OpenSecureChannelRequest,
    OpenSecureChannelResponse,
    SecurityTokenRequestType,
    ServiceFault
} from "../services.js";
import { TokenStack } from "../token_stack.js";
import {
    _dump_client_transaction_statistics,
    type ClientTransactionStatistics,
    doPerfMonitoring,
    doTraceClientMessage,
    doTraceClientRequestContent,
    doTraceClientResponseContent,
    doTraceStatistics,
    dumpSecurityHeader,
    traceClientConnectionClosed,
    traceClientRequestContent,
    traceClientRequestMessage,
    traceClientResponseContent,
    traceClientResponseMessage
} from "../utils.js";
import { absoluteDurationToString, durationToString } from "./duration_to_string.js";

const debugLog = make_debugLog("SecureChannel");
const errorLog = make_errorLog("SecureChannel");
const doDebug = checkDebugFlag("SecureChannel");
const warningLog = make_warningLog("SecureChannel");

const checkChunks = doDebug && false;
const doDebug1 = false;

// set checkTimeout to true to enable timeout trace checking
const checkTimeout = !!process.env.NODEOPCUACHECKTIMEOUT || false;

import backoff from "backoff";

interface Backoff extends EventEmitter {
    _cancelBackoff?: boolean;
    abort: () => void;
    getNumRetries: () => number;
    failAfter: (retries: number) => void;
    setStrategy: (strategy: unknown) => void;
    start: () => void;
}

/**
 * The fixed minimum delay between two renewals that a server answers with the token the client
 * already has. It does not depend on tokenRenewalInterval, which is a test hook and not a retry
 * policy: a small interval must not turn the retries into a storm, and a large one must not push
 * a retry far past the expiry of the token. Near the expiry the 75% cap of the watchdog goes
 * below this delay and the retries accelerate towards the expiry, which is bounded and intended:
 * the channel is closed as soon as no time is left.
 */
const minRepeatedTokenRetryDelay = 1000;

/** the shortest time between two OPN requests, in milliseconds: at most 20 renewals per second */
const minRenewalDelay = 50;

export const requestHandleNotSetValue = 0xdeadbeef;

export type PerformTransactionCallback = CallbackT<Response>;

interface TransactionData {
    msgType: string;
    request: Request;
    callback: PerformTransactionCallback;
}

interface RequestData {
    msgType: string;
    request: Request;
    callback?: PerformTransactionCallback;

    response?: Response;
    /** set when the client refuses the request before it is sent */
    refusedLocally?: ServiceFaultAnnotatedError["refusedLocally"];

    beforeSendTick: number;
    afterSendTick: number;
    startReceivingTick: number;
    endReceivingTick: number;
    afterProcessingTick: number;
    bytesWritten_after: number;
    bytesWritten_before: number;
    bytesRead: number;
    key: string;
    chunk_count: number;
}

// in a Hello or an Acknowledge, zero means "no limit"
function smallestNonZero(a: number | undefined, b: number | undefined): number {
    if (!a) return b || 0;
    if (!b) return a;
    return Math.min(a, b);
}

function process_request_callback(requestData: RequestData, err?: Error | null, response?: Response) {
    assert(typeof requestData.callback === "function");

    const request = requestData.request;

    if (!response && !err && requestData.msgType !== "CLO") {
        // this case happens when CLO is called and when some pending transactions
        // remains in the queue...
        err = new Error(" Connection has been closed by client , but this transaction cannot be honored");
    }

    if (response && response instanceof ServiceFault) {
        response.responseHeader.stringTable = [...(response.responseHeader.stringTable || [])];
        err = new Error(` serviceResult = ${response.responseHeader.serviceResult.toString()}`);
        //  "  returned by server \n response:" + response.toString() + "\n  request: " + request.toString());
        // the server did answer: keep the decoded fault on the error so that callers can tell a
        // ServiceFault apart from a transaction that never got a reply (see ServiceFaultAnnotatedError)
        const annotatedError = err as ServiceFaultAnnotatedError;
        annotatedError.response = response;
        annotatedError.request = request;
        if (requestData.refusedLocally) {
            annotatedError.refusedLocally = requestData.refusedLocally;
        }
        response = undefined;
    }

    const theCallbackFunction = requestData.callback;
    /* c8 ignore start */
    if (!theCallbackFunction) {
        throw new Error("Internal error");
    }
    /* c8 ignore stop */
    assert(requestData.msgType === "CLO" || (err && !response) || (!err && response));

    // let set callback to undefined to prevent callback to be called again
    requestData.callback = undefined;

    theCallbackFunction(err || null, !err && response !== null ? response : undefined);
}

export interface ConnectionStrategyOptions {
    maxRetry?: number;
    initialDelay?: number;
    maxDelay?: number;
    randomisationFactor?: number;
}

export interface ConnectionStrategy {
    maxRetry: number;
    initialDelay: number;
    maxDelay: number;
    randomisationFactor: number;
}

export function coerceConnectionStrategy(options?: ConnectionStrategyOptions | null): ConnectionStrategy {
    options = options || {};

    const maxRetry: number = options.maxRetry === undefined ? 10 : options.maxRetry;
    const initialDelay = options.initialDelay || 10;
    const maxDelay = options.maxDelay || 10000;
    const randomisationFactor = options.randomisationFactor === undefined ? 0 : options.randomisationFactor;

    return {
        initialDelay,
        maxDelay,
        maxRetry,
        randomisationFactor
    };
}

/**
 * @internal node-opcua plumbing: may change in a minor release. The channel
 * obtains the application key exclusively as key operations
 * (getKeyOperationsFromProvider over this provider) — implementations that
 * only offer getPrivateKey() keep working through the local wrap.
 */
export interface ClientSecureChannelParent extends ICertificateKeyPairProvider {
    applicationName?: string;
    clientName?: string;

    getCertificate(): Certificate;

    getCertificateChain(): Certificate[];

    getPrivateKey(): PrivateKey;

    /**
     * The certificate chain and the key that the application uses with a security policy, for
     * an application that has more than one certificate: one with an RSA key and one with a
     * key on an elliptic curve. null when the application has no certificate for the policy.
     *
     * A parent with no such method has one certificate, which the three methods above give.
     */
    getApplicationIdentity?(securityPolicy: SecurityPolicy): ApplicationIdentity | null;
}

/***
 * @param [options.factory] an factory that provides a method createObjectId(id) for the message builder
 */

export interface ClientSecureChannelLayerOptions {
    /**
     * default secure token life time , if not specified  30 seconds will be used as default value
     */
    defaultSecureTokenLifetime?: number;
    /**
     * defaultTransactionTimeout the default transaction timeout in unit of ms. Default value is 15 seconds.
     * If not specified, the default Transaction timeout will be taken from the global static variable ClientSecureChannelLayer.defaultTransactionTimeout
     */
    defaultTransactionTimeout?: number;
    /**
     * delay SecureTokenLifetime at which token renewal will be attempted.
     *
     * if 0 or not specify, the security token renewal will happen at 75% of defaultSecureTokenLifetime
     */
    tokenRenewalInterval?: number;
    /**
     *  message security mode
     *  default value =MessageSecurityMode.None
     */
    securityMode?: MessageSecurityMode;
    /**
     * security policy
     * default value = SecurityPolicy.None
     */
    securityPolicy?: SecurityPolicy;
    /**
     * the serverCertificate (required if securityMode!=None)
     */
    serverCertificate?: Certificate | Certificate[];

    parent?: ClientSecureChannelParent;

    /**
     *   the transport timeout in ms ( default = 60  seconds) sue for the Net.Socket timeout detection
     *   if 0 or not specify, the transport timeout will default  to ClientSecureChannelLayer.defaultTransportTimeout
     */
    transportTimeout?: number;
    /**
     * the connection strategy options
     * @param [options.connectionStrategy.maxRetry      = 10]
     * @param [options.connectionStrategy.initialDelay  = 10]
     * @param [options.connectionStrategy.maxDelay      = 10000]
     */
    connectionStrategy?: ConnectionStrategyOptions;

    transportSettings?: TransportSettingsOptions;

    transportFactory?: IClientTransportFactory;
}

export interface ClientSecureChannelLayerEvents {
    end_transaction: [transactionStatistics: ClientTransactionStatistics];
    /**
     * notify the observers that the transport connection has ended.
     * The error object is null or undefined if the disconnection was initiated by the ClientSecureChannelLayer.
     * A Error object is provided if the disconnection has been initiated by an external cause.
     *
     * @event close
     */
    close: [err?: Error | null];
    /**
     * notify the observer that the secure channel has now reach 75% of its allowed live time and
     * that a new token is going to be requested.
     * @event  lifetime_75
     * @param  securityToken {Object} : the security token that is about to expire.
     *
     */
    lifetime_75: [securityToken: ChannelSecurityToken];
    /**
     * notify the observers that ClientSecureChannelLayer has received a message chunk
     * @event receive_chunk
     */
    receive_chunk: [chunk: Buffer];
    /**
     * notify the observer that a message chunk is about to be sent to the server
     * @event send_chunk
     */
    send_chunk: [chunk: Buffer];
    backoff: [retryCount: number, delay: number];
    /**
     * notify the observers that the security has been renewed
     * @event security_token_renewed
     */
    security_token_renewed: [token: ChannelSecurityToken];
    security_token_created: [token: ChannelSecurityToken];
    /**
     * notify the observer that a client request is being sent the server
     * @event send_request
     */
    send_request: [request: Request, msgType: string, securityHeader: SecurityHeader];
    /**
     * notify the observers that a server response has been received on the channel
     * @event receive_response
     */
    receive_response: [response: Response];
    /**
     * notify the observer that the response from the request has not been
     * received within the timeoutHint specified
     * @event timed_out_request
     */
    timed_out_request: [request: Request];
    abort: [];
    beforePerformTransaction: [msgType: string, request: Request];
    /**
     * emitting when a message is received from the server
     */
    message: [response: BaseUAObject, msgType: string, securityHeader: SecurityHeader, requestId: number, channelId: number];
}

/**
 * a ClientSecureChannelLayer represents the client side of the OPCUA secure channel.
 * @internal node-opcua plumbing: may change in a minor release. Applications
 * use OPCUAClient; this class holds no raw private-key material (key
 * operations only).
 */
export class ClientSecureChannelLayer extends EventEmitter<ClientSecureChannelLayerEvents> {
    private static g_counter = 0;
    #_counter = ClientSecureChannelLayer.g_counter++;
    #_bytesRead = 0;
    #_bytesWritten = 0;
    #_timeDrift = 0;
    /** monotonic times of the last two OPN requests, used to bound the age of an answered token */
    #lastOpnSentMono = 0;
    #previousOpnSentMono = 0;
    /** true from the time a renewal starts, or waits for its minimum delay, until its answer or its failure */
    #renewalInProgress = false;
    /** the token id of the last W43 warning, so that a repeated token is logged only once */
    #lastW43TokenId: number | null = null;

    public static minTransactionTimeout = 5 * 1000; // 5 sec
    public static defaultTransactionTimeout = 15 * 1000; // 15 seconds
    public static defaultTransportTimeout = 60 * 1000; // 60 seconds

    /**
     *
     * maxClockSkew: The amount of clock skew that can be tolerated between server and client clocks
     *
     * from https://reference.opcfoundation.org/Core/Part6/v104/docs/6.3
     *
     *  The amount of clock skew that can be tolerated depends on the system security requirements
     *  and applications shall allow administrators to configure the acceptable clock skew when
     *  verifying times. A suitable default value is 5 minutes.
     */
    public static maxClockSkew = 5 * 60 * 1000; // 5 minutes

    public defaultTransactionTimeout: number;
    /**
     * true if the secure channel is trying to establish the connection with the server. In this case, the client
     * may be in the middle of the backoff connection process.
     *
     */
    /**
     * The ChannelThumbprint (OPC 10000-6, 6.7.5): the signature of the first OpenSecureChannel
     * response, for a policy with SecureChannelEnhancements. It is null with another policy, and
     * before the channel is open.
     *
     * @unstable
     */
    public get channelThumbprint(): Buffer | null {
        return this.#channelThumbprint;
    }

    public get isConnecting(): boolean {
        return !!this.__call;
    }

    get bytesRead(): number {
        return this.#_bytesRead + (this.#_transport ? this.#_transport.bytesRead : 0);
    }

    get bytesWritten(): number {
        return this.#_bytesWritten + (this.#_transport ? this.#_transport.bytesWritten : 0);
    }

    get timeDrift(): number {
        return this.#_timeDrift;
    }

    get transactionsPerformed(): number {
        return this.#_lastRequestId;
    }

    get timedOutRequestCount(): number {
        return this.#_timeout_request_count;
    }

    #requestedTransportSettings: TransportSettingsOptions;
    #transportFactory: IClientTransportFactory;

    public protocolVersion: number;
    public readonly securityMode: MessageSecurityMode;
    public readonly securityPolicy: SecurityPolicy;
    public endpointUrl: string;
    public channelId: number;
    public activeSecurityToken: ChannelSecurityToken | null;

    #_lastRequestId: number;
    #_transport?: IClientTransport;
    #_pending_transport?: IClientTransport;
    readonly #parent?: ClientSecureChannelParent;

    readonly #messageChunker: MessageChunker;
    readonly #requestedLifetime: number;
    readonly #tokenRenewalInterval: number;
    #messageBuilder?: MessageBuilder;

    #_requests: { [key: string]: RequestData };

    #__in_normal_close_operation: boolean;
    /** the Error Message (ERR) the server sent before closing the connection, if any */
    #_errorMessageReceived: TCPErrorMessageReceivedError | null = null;
    #_timeout_request_count: number;
    #_securityTokenTimeoutId: NodeJS.Timeout | null;
    readonly #transportTimeout: number;
    readonly #connectionStrategy: ConnectionStrategy;
    last_transaction_stats!: ClientTransactionStatistics;
    readonly #serverCertificate: Certificate | Certificate[] | null; // the receiverCertificate => Receiver is Server
    #receiverPublicKey: PublicKey | null;
    /** resolved by create() when the key-operations provider is asynchronous-only (HSM/KMS). */
    #cachedKeyMetadata: KeyMetadata | EcKeyMetadata | null = null;

    private __call: Backoff | number | null = null;
    #_isOpened: boolean;
    #lastError?: Error;
    #startReceivingTick = 0;
    #_isDisconnecting = false;

    #tokenStack: TokenStack;
    /** the input key material of the keys of the current token, for a policy with SecureChannelEnhancements */
    #currentIkm: Buffer | null = null;
    /** the signature of the first OpenSecureChannel response, kept for the life of the channel */
    #channelThumbprint: Buffer | null = null;
    constructor(options: ClientSecureChannelLayerOptions) {
        super();

        this.defaultTransactionTimeout = options.defaultTransactionTimeout || ClientSecureChannelLayer.defaultTransactionTimeout;

        this.activeSecurityToken = null;

        this.#receiverPublicKey = null;

        this.endpointUrl = "";

        const g = global as unknown as { hasResourceLeakDetector?: boolean; ResourceLeakDetectorStarted?: boolean };
        if (g.hasResourceLeakDetector && !g.ResourceLeakDetectorStarted) {
            throw new Error("ClientSecureChannelLayer not in ResourceLeakDetectorStarted");
        }

        assert(this instanceof ClientSecureChannelLayer);

        this.#_isOpened = false;
        this.#_transport = undefined;
        this.#_lastRequestId = 0;
        this.#parent = options.parent;

        this.protocolVersion = 0;
        this.#tokenStack = new TokenStack(1);

        this.#requestedLifetime = options.defaultSecureTokenLifetime || 30000;
        this.#tokenRenewalInterval = options.tokenRenewalInterval || 0;

        this.securityMode = coerceMessageSecurityMode(options.securityMode);
        this.securityPolicy = coerceSecurityPolicy(options.securityPolicy);
        this.#serverCertificate = extractFirstCertificateInChain(options.serverCertificate);

        assert(this.securityMode === MessageSecurityMode.None || this.#serverCertificate);

        // use to send Request => we use client keys
        this.#messageChunker = new MessageChunker({
            securityMode: this.securityMode
            // note maxMessageSize cannot be set at this stage, transport is not known
        });
        this.#_requests = {};
        this.#__in_normal_close_operation = false;
        this.#_timeout_request_count = 0;
        this.#_securityTokenTimeoutId = null;
        this.#transportTimeout = options.transportTimeout || ClientSecureChannelLayer.defaultTransportTimeout;
        this.#requestedTransportSettings = options.transportSettings || {};
        this.#transportFactory = options.transportFactory || defaultClientTransportFactory;
        this.#connectionStrategy = coerceConnectionStrategy(options.connectionStrategy);
        this.channelId = 0;
    }

    #maxRequestBodySize?: { securityMode: MessageSecurityMode; value: number };

    /**
     * The largest request body this channel can send in one message, or 0 for no limit.
     *
     * Budgeting a request on the server's maxMessageSize alone is not enough: every chunk
     * also spends bytes on its headers, signature and padding, so a server whose
     * maxChunkCount is maxMessageSize / receiveBufferSize cannot receive a body that large.
     * A request landing in that gap needs one chunk more than the server allows and is
     * refused with BadTcpMessageTooLarge. This reports what both limits allow together, so
     * a client that packs many items into one request can fill the message rather than
     * guess. It is the client-side mirror of ServerSecureChannelLayer#getMaxResponseBodySize
     * (FEAT-68).
     *
     * Until the channel is secured there are no derived keys to size a secured chunk with,
     * and the plain maxMessageSize is returned instead. The value is cached per security
     * mode and recomputed when that changes.
     */
    public getMaxRequestBodySize(): number {
        if (!this.#_transport) {
            return 0;
        }
        if (this.#maxRequestBodySize?.securityMode !== this.securityMode) {
            const { securityHeader, securityOptions } = this.#_get_security_options("MSG");
            if (this.securityMode !== MessageSecurityMode.None && !securityOptions) {
                return this.getTransportSettings().maxMessageSize;
            }
            const value = this.#messageChunker.maxBodySize("MSG", {
                channelId: this.channelId,
                securityHeader,
                securityOptions: {
                    chunkSize: this.#_transport.parameters?.sendBufferSize || 0,
                    requestId: 1,
                    signatureLength: 0,
                    plainBlockSize: 0,
                    cipherBlockSize: 0,
                    sequenceHeaderSize: 0,
                    ...securityOptions
                }
            });
            this.#maxRequestBodySize = { securityMode: this.securityMode, value };
        }
        return this.#maxRequestBodySize.value;
    }

    public getTransportSettings(): { maxMessageSize: number } {
        const { maxMessageSize } = this.#_transport ? this.#_transport.getTransportSettings() : { maxMessageSize: 2048 };
        return { maxMessageSize: maxMessageSize || 0 };
    }

    public get transportTimeout() {
        return this.#transportTimeout;
    }

    /**
     * The client application's key as an opaque sign/decrypt object — the
     * only key access this channel has: raw private-key material never
     * enters the channel layer.
     */
    public getKeyOperations(): IKeyOperations | null {
        if (!this.#parent) {
            return null;
        }
        if (this.#_identityIsByPolicy()) {
            const keyOperations = this.#_identityOfPolicyOrNull()?.keyOperations;
            return keyOperations && !isEcKeyOperations(keyOperations) ? keyOperations : null;
        }
        try {
            return getKeyOperationsFromProvider(this.#parent);
        } catch {
            // a parent with no usable key (e.g. a placeholder in a
            // SecurityMode.None setup) simply has no key operations; the
            // OPN paths fail with their own clear error if one is needed
            return null;
        }
    }

    /**
     * The key operations that the policy signs an OpenSecureChannel message with: the operations of
     * an RSA key, or of a key on an elliptic curve. null when the key of the application is not of
     * the family of the policy. The provider is asked each time, as for an RSA key: it follows a
     * new key of the application. For a key on a curve it throws the error of a provider that
     * cannot give its key.
     */
    #_keyOperationsOfPolicy(cryptoFactory: CryptoFactory): IKeyOperations | IEcKeyOperations | null {
        if (getAsymmetricKeyType(cryptoFactory) !== "ec") {
            return this.getKeyOperations();
        }
        if (this.#_identityIsByPolicy()) {
            const keyOperations = this.#_identityOfPolicy()?.keyOperations;
            return keyOperations && isEcKeyOperations(keyOperations) ? keyOperations : null;
        }
        return this.#parent ? ecKeyOperationsOfProvider(this.#parent) : null;
    }

    /** true when the parent has a certificate for each family of security policies */
    #_identityIsByPolicy(): boolean {
        return typeof this.#parent?.getApplicationIdentity === "function";
    }

    /**
     * The identity that the parent has for the policy of this channel. The parent is asked each
     * time, as for its one certificate: the channel follows a new certificate of the application.
     * It throws the error of a parent that cannot give its identity.
     */
    #_identityOfPolicy(): ApplicationIdentity | null {
        return this.#parent?.getApplicationIdentity?.(this.securityPolicy) ?? null;
    }

    /**
     * As {@link #_identityOfPolicy}, and null for a parent that cannot give its identity: create()
     * reports the error of the parent, and the paths after it fail with their own clear error.
     */
    #_identityOfPolicyOrNull(): ApplicationIdentity | null {
        try {
            return this.#_identityOfPolicy();
        } catch {
            return null;
        }
    }

    public getCertificateChain(): Certificate[] {
        if (this.#_identityIsByPolicy()) {
            return this.#_identityOfPolicyOrNull()?.certificateChain ?? [];
        }
        return this.#parent ? this.#parent.getCertificateChain() : [];
    }

    public getCertificate(): Certificate | null {
        if (this.#_identityIsByPolicy()) {
            return this.#_identityOfPolicyOrNull()?.certificateChain[0] ?? null;
        }
        return this.#parent ? this.#parent.getCertificate() : null;
    }
    public toJSON(): Record<string, string | number | boolean | undefined> {
        return {
            securityMode: MessageSecurityMode[this.securityMode],
            securityPolicy: this.securityPolicy.toString(),
            securityToken: this.activeSecurityToken ? this.activeSecurityToken.toString() : "null",
            timedOutRequestCount: this.timedOutRequestCount,
            transportTimeout: this.transportTimeout,
            channelId: this.channelId,
            endpointUrl: this.endpointUrl
        };
    }

    public toString(): string {
        let str = "";
        str += `\n securityMode ............. : ${MessageSecurityMode[this.securityMode]}`;
        str += `\n securityPolicy............ : ${this.securityPolicy}`;
        str += `\n securityToken ............ : ${this.activeSecurityToken ? this.activeSecurityToken?.toString() : "null"}`;
        str += `\n timedOutRequestCount.....  : ${this.timedOutRequestCount}`;
        str += `\n transportTimeout ......... : ${this.#transportTimeout}`;
        str += `\n is transaction in progress : ${this.isTransactionInProgress()}`;
        str += `\n is connecting ............ : ${this.isConnecting}`;
        str += `\n is disconnecting ......... : ${this.#_isDisconnecting}`;
        str += `\n is opened ................ : ${this.isOpened()}`;
        str += `\n is valid ................. : ${this.isValid()}`;
        str += `\n channelId ................ : ${this.channelId}`;
        str += "\n transportParameters: ..... : ";
        str += `\n   maxMessageSize (to send) : ${this.#_transport?.parameters?.maxMessageSize || "<not set>"}`;
        str += `\n   maxChunkCount  (to send) : ${this.#_transport?.parameters?.maxChunkCount || "<not set>"}`;
        str += `\n   receiveBufferSize(server): ${this.#_transport?.parameters?.receiveBufferSize || "<not set>"}`;
        str += `\n   sendBufferSize (to send) : ${this.#_transport?.parameters?.sendBufferSize || "<not set>"}`;
        str += `\ntime drift with server      : ${durationToString(this.#_timeDrift)}`;
        str += "\n";
        return str;
    }

    public [Symbol.for("nodejs.util.inspect.custom")](): string {
        return this.toString();
    }

    public isTransactionInProgress(): boolean {
        return Object.keys(this.#_requests).length > 0;
    }

    /**
     * establish a secure channel with the provided server end point.
     *
     * @example
     *
     *    ```javascript
     *
     *    const secureChannel  = new ClientSecureChannelLayer({});
     *
     *    secureChannel.on("end", function(err) {
     *         console.log("secure channel has ended",err);
     *         if(err) {
     *            console.log(" the connection was closed by an external cause such as server shutdown");
     *        }
     *    });
     *    secureChannel.create("opc.tcp://localhost:1234/UA/Sample", (err) => {
     *         if(err) {
     *              console.log(" cannot establish secure channel" , err);
     *         } else {
     *              console.log("secure channel has been established");
     *         }
     *    });
     *
     *    ```
     */
    public create(endpointUrl: string, callback: ErrorCallback): void {
        assert(typeof callback === "function");

        let called = false;
        const wrapperCallback = (err?: Error) => {
            if (called) {
                return;
            }
            called = true;
            callback(err);
        };

        if (this.securityMode !== MessageSecurityMode.None) {
            const cryptoFactory = getCryptoFactory(this.securityPolicy);
            if (cryptoFactory && this.#_identityIsByPolicy()) {
                let hasKeyOfPolicy: boolean;
                try {
                    // asked here first, so that the error of the parent is the error of create()
                    this.#_identityOfPolicy();
                    hasKeyOfPolicy = !!this.#_keyOperationsOfPolicy(cryptoFactory);
                } catch (err) {
                    wrapperCallback(err as Error);
                    return;
                }
                if (!hasKeyOfPolicy) {
                    wrapperCallback(new Error(`the client has no certificate for the security policy ${this.securityPolicy}`));
                    return;
                }
            }
            if (cryptoFactory) {
                reportSecurityPolicyIsExperimental(cryptoFactory);
            }
            if (cryptoFactory && getAsymmetricKeyType(cryptoFactory) === "ec") {
                let keyOperationsOfPolicy: IKeyOperations | IEcKeyOperations | null;
                try {
                    keyOperationsOfPolicy = this.#_keyOperationsOfPolicy(cryptoFactory);
                } catch (err) {
                    // the provider cannot give its key: its error says more than "not on a curve"
                    wrapperCallback(err as Error);
                    return;
                }
                if (!keyOperationsOfPolicy) {
                    wrapperCallback(
                        new Error(`the security policy ${this.securityPolicy} needs a private key on an elliptic curve`)
                    );
                    return;
                }
                const keyKind = isEcKeyOperations(keyOperationsOfPolicy)
                    ? keyKindOfCurveKey(keyOperationsOfPolicy, this.getCertificate())
                    : "rsa";
                if (!policyAcceptsKeyKind(cryptoFactory, keyKind)) {
                    wrapperCallback(
                        new Error(
                            `the security policy ${this.securityPolicy} needs a private key on an elliptic curve (${cryptoFactory.certificateCurves?.join(", ")}), and the key of the client is on ${keyKind}`
                        )
                    );
                    return;
                }
            }
            /* c8 ignore start */
            if (!this.#serverCertificate) {
                wrapperCallback(
                    new Error("ClientSecureChannelLayer#create : expecting a server certificate when securityMode is not None")
                );
                return;
            }
            /* c8 ignore stop */

            // take the opportunity of this async method to perform some async pre-processing
            if (!this.#receiverPublicKey) {
                const chain = Array.isArray(this.#serverCertificate) ? this.#serverCertificate : [this.#serverCertificate];
                assert(chain.length === 1);
                extractPublicKeyFromCertificate(chain[0], (err: Error | null, publicKey?: PublicKeyPEM) => {
                    /* c8 ignore start */
                    if (err) {
                        wrapperCallback(err);
                        return;
                    }
                    /* c8 ignore stop */
                    /* c8 ignore start */
                    if (!publicKey) {
                        throw new Error("Internal Error");
                    }
                    /* c8 ignore stop */
                    this.#receiverPublicKey = toCryptoKeyObject(createPublicKey(publicKey));
                    this.create(endpointUrl, wrapperCallback);
                });
                return;
            }

            // same opportunity: an asynchronous-only key-operations provider
            // (HSM/KMS) must have its key facts resolved before the first OPN
            // is built — the chunker needs the signature length up front
            if (!this.#cachedKeyMetadata) {
                const keyOperations = cryptoFactory ? this.#_keyOperationsOfPolicy(cryptoFactory) : this.getKeyOperations();
                if (keyOperations && typeof keyOperations.getKeyMetadataSync !== "function") {
                    keyOperations.getKeyMetadata().then(
                        (keyMetadata) => {
                            this.#cachedKeyMetadata = keyMetadata;
                            this.create(endpointUrl, wrapperCallback);
                        },
                        (err: Error) => wrapperCallback(err)
                    );
                    return;
                }
            }
        }

        this.endpointUrl = endpointUrl;

        const transport = this.#transportFactory.create(this.#requestedTransportSettings);
        transport.timeout = this.#transportTimeout;

        doDebug && debugLog("ClientSecureChannelLayer#create creating transport with  transport.timeout = ", transport.timeout);
        assert(!this.#_pending_transport);
        this.#_pending_transport = transport;
        this.#_establish_connection(transport, endpointUrl, (err?: Error | null) => {
            if (err) {
                doDebug && debugLog(chalk.red("cannot connect to server"));
                this.#_pending_transport = undefined;
                transport.dispose();
                return wrapperCallback(err);
            }

            this.#_on_connection(transport, wrapperCallback);
        });
    }

    public dispose(): void {
        this.#_dispose_transports();
        this.abortConnection(() => {
            /* empty */
        });
        this.#_cancel_security_token_watchdog();
    }

    public sabotageConnection() {
        this.#_closeWithError(new Error("Sabotage"), StatusCodes.Bad);
    }

    /**
     * forceConnectionBreak is a private api method that
     * can be used to simulate a connection break or
     * terminate the channel in case of a socket timeout that
     * do not produce a socket close event
     * @private
     */
    public forceConnectionBreak() {
        const transport = this.#_transport;
        if (!transport) {
            return;
        }
        transport.forceConnectionBreak();
    }
    public abortConnection(callback: ErrorCallback): void {
        if (this.#_isDisconnecting) {
            doDebug && debugLog("abortConnection already aborting!");
            callback();
            return;
        }
        this.#_isDisconnecting = true;
        doDebug && debugLog("abortConnection ", !!this.__call);

        const step1_abortBackoff = (): Promise<void> => {
            if (!this.__call) return Promise.resolve();
            if (typeof this.__call !== "number") {
                return new Promise<void>((resolve) => {
                    (this.__call as Backoff).once("abort", () => resolve());
                    (this.__call as Backoff)._cancelBackoff = true;
                    (this.__call as Backoff).abort();
                    this.__call = null;
                });
            }
            this.__call = null;
            return Promise.resolve();
        };

        const step2_disconnectPendingTransport = (): Promise<void> => {
            const transport = this.#_pending_transport;
            if (!transport) return Promise.resolve();
            return new Promise<void>((resolve) => {
                transport.disconnect(() => resolve());
            });
        };

        const step3_disconnectTransport = (): Promise<void> => {
            const transport = this.#_transport;
            if (!transport) return Promise.resolve();
            return new Promise<void>((resolve) => {
                transport.disconnect(() => resolve());
            });
        };

        step1_abortBackoff()
            .then(() => step2_disconnectPendingTransport())
            .then(() => step3_disconnectTransport())
            .then(() => callback())
            .catch(() => callback());
    }

    /**
     * perform a OPC-UA message transaction, asynchronously.
     * During a transaction, the client sends a request to the server. The provided callback will be invoked
     * at a later stage with the reply from the server, or the error.
     *
     * preconditions:
     *   - the channel must be opened
     *
     * @example
     *
     *    ```javascript
     *    let secure_channel ; // get a  ClientSecureChannelLayer somehow
     *
     *    const request = new BrowseRequest({...});
     *    secure_channel.performMessageTransaction(request, (err,response) => {
     *       if (err) {
     *         // an error has occurred
     *       } else {
     *          assert(response instanceof BrowseResponse);
     *         // do something with response.
     *       }
     *    });
     *    ```
     *
     */
    public performMessageTransaction(request: Request, callback: PerformTransactionCallback): void {
        this.#_performMessageTransaction("MSG", request, callback);
    }

    public isValid(): boolean {
        if (!this.#_transport) {
            return false;
        }
        return this.#_transport.isValid();
    }

    public isOpened(): boolean {
        return this.isValid() && this.#_isOpened;
    }

    public getDisplayName(): string {
        if (!this.#parent) {
            return "";
        }
        return `${this.#parent.applicationName ? `${this.#parent.applicationName} ` : ""}${this.#parent.clientName}`;
    }

    public cancelPendingTransactions(callback: ErrorCallback): void {
        assert(typeof callback === "function", `expecting a callback function, but got ${callback}`);

        /* c8 ignore start */
        if (doDebug) {
            debugLog(
                "cancelPendingTransactions ",
                this.getDisplayName(),
                " = ",
                Object.keys(this.#_requests)
                    .map((k) => this.#_requests[k].request.constructor.name)
                    .join(" ")
            );
        }
        /* c8 ignore stop */
        for (const key of Object.keys(this.#_requests)) {
            // kill timer id
            const transaction = this.#_requests[key];
            if (transaction.callback) {
                transaction.callback(new Error("Transaction has been canceled because client channel  is being closed"));
            }
        }
        callback();
    }

    /**
     * Close a client SecureChannel ,by sending a CloseSecureChannelRequest to the server.
     *
     * After this call, the connection is closed and no further transaction can be made.
     */
    public close(callback: ErrorCallback): void {
        assert(typeof callback === "function", `expecting a callback function, but got ${callback}`);

        // cancel any pending transaction
        this.cancelPendingTransactions((/* err?: Error */) => {
            // what the specs says:
            // --------------------
            //   The client closes the connection by sending a CloseSecureChannelRequest and closing the
            //   socket gracefully. When the server receives this message it shall release all resources
            //   allocated for the channel. The server does not send a CloseSecureChannel response
            //
            // ( Note : some servers do  send a CloseSecureChannel though !)

            // there is no need for the security token expiration event to trigger anymore
            this.#_cancel_security_token_watchdog();

            doDebug && debugLog("Sending CloseSecureChannelRequest to server");
            const request = new CloseSecureChannelRequest();

            this.#__in_normal_close_operation = true;

            if (!this.#_transport || this.#_transport.isDisconnecting() || !this.#_isOpened) {
                this.abortConnection(() => {
                    this.dispose();
                    callback(new Error("Transport disconnected or channel not opened"));
                });
                return;
            }
            this.#_performMessageTransaction("CLO", request, (err) => {
                /* c8 ignore start */
                if (err) {
                    warningLog("CLO transaction terminated with error: ", err.message, " has transport ?: ", !!this.#_transport);
                }
                /* c8 ignore stop */
                if (this.#_transport) {
                    this.#_transport.disconnect(() => {
                        this.dispose();
                        callback();
                    });
                } else {
                    this.dispose();
                    callback();
                }
            });
        });
    }

    /**
     * @private internal use only : (used for test)
     */
    getTransport(): IClientTransport | undefined {
        return this.#_transport;
    }
    /**
     * @private internal use only : (use for testing purpose)
     */
    _getMessageBuilder(): MessageBuilder | undefined {
        return this.#messageBuilder;
    }
    // #region private
    #_dispose_transports() {
        if (this.#_transport) {
            this.#_bytesRead += this.#_transport.bytesRead || 0;
            this.#_bytesWritten += this.#_transport.bytesWritten || 0;
            this.#_transport.dispose();
            this.#_transport = undefined;
        }
        if (this.#_pending_transport) {
            this.#_bytesRead += this.#_pending_transport.bytesRead || 0;
            this.#_bytesWritten += this.#_pending_transport.bytesWritten || 0;
            this.#_pending_transport.dispose();
            this.#_pending_transport = undefined;
        }
    }

    #_install_message_builder() {
        /* c8 ignore start */
        if (!this.#_transport?.parameters) {
            throw new Error("internal error");
        }
        /* c8 ignore stop */
        // the responses also stay within the sizes that this client sent in its Hello
        const ownSettings = this.#_transport.getTransportSettings();
        // use to receive Server response
        this.#messageBuilder = new MessageBuilder(this.#tokenStack.serverKeyProvider(), {
            name: "client",
            keyOperations: this.getKeyOperations() || undefined,
            // the answer of the server is signed and not encrypted for a policy with no asymmetric encryption
            acceptSignedOnlyOpenSecureChannel: this.#_usesEcPolicy(),
            securityMode: this.securityMode,
            maxChunkSize: this.#_transport.receiveBufferSize || 0,
            maxChunkCount: smallestNonZero(this.#_transport.maxChunkCount, ownSettings.maxChunkCount),
            maxMessageSize: smallestNonZero(this.#_transport.maxMessageSize, ownSettings.maxMessageSize)
        });

        /* c8 ignore start */
        if (doTraceChunk) {
            console.log(
                chalk.cyan(timestamp()),
                "   MESSAGE BUILDER LIMITS",
                "maxMessageSize = ",
                this.#messageBuilder.maxMessageSize,
                "maxChunkCount = ",
                this.#messageBuilder.maxChunkCount,
                "maxChunkSize = ",
                this.#messageBuilder.maxChunkSize,
                "(",
                this.#messageBuilder.maxChunkSize * this.#messageBuilder.maxChunkCount,
                ")"
            );
        }
        /* c8 ignore stop */

        this.#messageBuilder
            .on("message", (response: BaseUAObject, msgType: string, securityHeader, requestId: number, channelId: number) => {
                const refusal = msgType === "OPN" ? this.#_checkAnswerOfOpenSecureChannel(securityHeader) : null;
                if (refusal) {
                    // the request fails and the channel ends, as for a message that cannot be read
                    const err = new Error(`OpenSecureChannel: ${refusal}`);
                    warningLog(err.message);
                    const requestData = this.#_requests[requestId];
                    if (requestData) {
                        delete this.#_requests[requestId];
                        requestData.callback?.(err, undefined);
                    }
                    this.#_closeWithError(err, StatusCodes.BadSecurityChecksFailed);
                    return;
                }
                this.emit("message", response, msgType, securityHeader, requestId, channelId);
                this.#_on_message_received(response as Response, msgType, securityHeader, requestId);
            })
            .on("startChunk", () => {
                //
                if (doPerfMonitoring) {
                    this.#startReceivingTick = get_clock_tick();
                }
            })
            .on("abandon", (requestId: number) => {
                const requestData = this.#_requests[requestId];

                /* c8 ignore start */
                if (doDebug) {
                    debugLog("request id = ", requestId, "message was ", requestData);
                }
                /* c8 ignore stop */

                // the request may already be gone - its own timeout removes it - in which case
                // there is nobody left to notify. The "error" handler below guards the same way.
                if (!requestData) {
                    warningLog("requestData not found for abandoned requestId = ", requestId);
                    return;
                }

                // the server sent an Abort chunk: it gave up on this request, but it did answer
                // and the connection can probably continue.
                const serviceFault = new ServiceFault({
                    responseHeader: {
                        requestHandle: requestId,
                        serviceResult: StatusCodes.BadOperationAbandoned
                    }
                });

                delete this.#_requests[requestId];
                // route it like any other ServiceFault, so callers get the usual
                // (err carrying err.response, no response argument) shape rather than a fault
                // sitting in the response slot, which reads as a plain successful transaction.
                process_request_callback(requestData, null, serviceFault);
            })
            .on("error", (err: Error, statusCode: StatusCode, requestId: number | null) => {
                if (err instanceof TCPErrorMessageReceivedError) {
                    this.#_on_error_message_received(err);
                    return;
                }
                const requestData = requestId ? this.#_requests[requestId] : undefined;

                /* c8 ignore next */
                doDebug && debugLog("request id = ", requestId, err, "message was ", requestData);

                if (doTraceClientRequestContent) {
                    errorLog(" message was 2:", requestData?.request?.toString() || "<null>");
                }

                if (requestId && requestData) {
                    const callback = requestData.callback;
                    delete this.#_requests[requestId];
                    callback?.(err, undefined);
                } else {
                    // an error found before the sequence header is read (a token that this client
                    // does not know) names no request
                    warningLog("requestData not found for requestId = ", requestId, err.message);
                }
                // the message builder drops every chunk after an error: the channel cannot carry
                // another message, and the pending requests and the renewal would wait forever
                this.#_closeWithError(err, statusCode);
            });
    }
    /**
     * OPC 10000-6 §7.1.5: when the Client receives an Error Message it reports the error to the
     * application and closes the TransportConnection gracefully. The server closes its side too:
     * whichever close comes first, the pending requests and the "close" event get this error
     * rather than a bare socket disconnection.
     */
    #_on_error_message_received(err: TCPErrorMessageReceivedError): void {
        this.#_errorMessageReceived = err;
        this.#_transport?.disconnect(() => {
            /* */
        });
    }

    #_closeWithError(err: Error, statusCode: StatusCode): void {
        if (this.#_transport) {
            this.#_transport.prematureTerminate(err, statusCode);
        }
        this.dispose();
    }

    #_on_transaction_completed(transactionStatistics: ClientTransactionStatistics) {
        /* c8 ignore start */
        if (doTraceStatistics) {
            // dump some statistics about transaction ( time and sizes )
            _dump_client_transaction_statistics(transactionStatistics);
        }
        /* c8 ignore stop */
        this.emit("end_transaction", transactionStatistics);
    }

    #_on_message_received(response: Response, msgType: string, _securityHeader: SecurityHeader, requestId: number) {
        /* c8 ignore start */
        if (response.responseHeader.requestHandle !== requestId) {
            warningLog(msgType, response.toString());
            errorLog(
                chalk.red.bgWhite.bold("xxxxx  <<<<<< _on_message_received  ERROR!   requestHandle !== requestId"),
                "requestId=",
                requestId,
                this.#_requests[requestId]?.constructor.name,
                "response.responseHeader.requestHandle=",
                response.responseHeader.requestHandle,
                response.schema.name.padStart(30)
            );
        }
        /* c8 ignore stop */

        if (response instanceof OpenSecureChannelResponse) {
            if (this.channelId === 0) {
                this.channelId = response.securityToken?.channelId || 0;
            } else {
                if (this.channelId !== response.securityToken?.channelId) {
                    warningLog("channelId is supposed to be  ", this.channelId, " but is ", response.securityToken?.channelId);
                }
            }
        } else {
        }

        /* c8 ignore start */
        if (doTraceClientMessage) {
            traceClientResponseMessage(response, this.channelId, this.#_counter);
        }
        /* c8 ignore stop */

        const requestData = this.#_requests[requestId];

        /* c8 ignore start */
        if (!requestData) {
            if (this.#__in_normal_close_operation) {
                // may be some responses that are received from the server
                // after the communication is closed. We can just ignore them
                // ( this happens with Dotnet C# stack for instance)
                return;
            }
            errorLog(
                chalk.cyan.bold("xxxxx  <<<<<< _on_message_received for unknown or timeout request "),
                requestId,
                response.schema.name.padStart(30),
                response.responseHeader.serviceResult.toString(),
                this.channelId
            );
            throw new Error(` =>  invalid requestId =${requestId}`);
        }
        /* c8 ignore stop */

        const request = requestData.request;

        /* c8 ignore start */
        if (doPerfMonitoring) {
            requestData.startReceivingTick = this.#startReceivingTick;
        }
        /* c8 ignore stop */

        delete this.#_requests[requestId];

        /* c8 ignore start */
        if (response.responseHeader.requestHandle !== request.requestHeader.requestHandle) {
            const expected = request.requestHeader.requestHandle;
            const actual = response.responseHeader.requestHandle;

            if (actual !== 0x0) {
                // note some old OPCUA Server, like siemens with OPCUA 1.2 may send 0x00 as a
                // requestHandle, this is not harmful. THis happened with OpenSecureChannelRequest
                // so we only display the warning message if we have a real random discrepancy between the two requestHandle.
                const moreInfo = `Request= ${request.schema.name} Response = ${response.schema.name}`;

                const message =
                    " WARNING SERVER responseHeader.requestHandle is invalid" +
                    ": expecting 0x" +
                    expected.toString(16) +
                    "(" +
                    expected +
                    ")" +
                    "  but got 0x" +
                    actual.toString(16) +
                    "(" +
                    actual +
                    ")" +
                    " ";

                /* c8 ignore next */
                doDebug && debugLog(chalk.red.bold(message), chalk.yellow(moreInfo));
                warningLog(chalk.red.bold(message), chalk.yellow(moreInfo));
                warningLog(request.toString());
            }
        }
        /* c8 ignore stop */

        requestData.response = response;

        /* c8 ignore start */
        if (doPerfMonitoring) {
            // record tick2 : after response message has been received, before message processing
            requestData.startReceivingTick = this.#messageBuilder?._tick1 || 0;
        }
        /* c8 ignore stop */
        requestData.bytesRead = this.#messageBuilder?.totalMessageSize || 0;

        /* c8 ignore start */
        if (doPerfMonitoring) {
            // record tick3 : after response message has been received, before message processing
            requestData.endReceivingTick = get_clock_tick();
        }
        /* c8 ignore stop */

        process_request_callback(requestData, null, response);

        if (doPerfMonitoring) {
            // record tick4 after callback
            requestData.afterProcessingTick = get_clock_tick();
        } // store some statistics
        this.#_record_transaction_statistics(requestData);

        // notify that transaction is completed
        this.#_on_transaction_completed(this.last_transaction_stats);
    }

    #_record_transaction_statistics(requestData: RequestData) {
        const request = requestData.request;
        const response = requestData.response as Response;
        // ---------------------------------------------------------------------------------------------------------|-
        //      _tick0                _tick1                         _tick2                       _tick3          _tick4
        //          sending request
        //        |---------------------|  waiting response
        //                              |------------------------------|      receiving response
        //                                                             |---------------------------| process.resp
        //                                                                                  |---------------|
        this.last_transaction_stats = {
            bytesRead: requestData.bytesRead,
            bytesWritten: requestData.bytesWritten_after - requestData.bytesWritten_before,
            lap_processing_response: requestData.afterProcessingTick - requestData.endReceivingTick,
            lap_receiving_response: requestData.endReceivingTick - requestData.startReceivingTick,
            lap_sending_request: requestData.afterSendTick - requestData.beforeSendTick,
            lap_transaction: requestData.afterProcessingTick - requestData.beforeSendTick,
            lap_waiting_response: requestData.startReceivingTick - requestData.afterSendTick,
            request,
            response,
            dump() {}
        };

        if (doTraceStatistics) {
            _dump_client_transaction_statistics(this.last_transaction_stats);
        }
    }

    #_cancel_pending_transactions(err?: Error | null) {
        if (doDebug && this.#_requests) {
            /* c8 ignore start */
            doDebug &&
                debugLog(
                    "_cancel_pending_transactions  ",
                    Object.keys(this.#_requests),
                    this.#_transport ? this.#_transport.name : "no transport"
                );
            /* c8 ignore stop */
        }

        if (this.#_requests) {
            for (const requestData of Object.values(this.#_requests)) {
                if (requestData) {
                    const request = requestData.request;
                    doDebug &&
                        debugLog("Cancelling pending transaction ", requestData.key, requestData.msgType, request?.schema.name);
                    process_request_callback(requestData, err);
                }
            }
        }

        this.#_requests = {};
    }

    #_on_transport_closed(err?: Error | null) {
        doDebug && debugLog(" =>ClientSecureChannelLayer#_on_transport_closed  err=", err ? err.message : "null");
        if (this.#_errorMessageReceived) {
            err = this.#_errorMessageReceived;
        }
        if (this.#__in_normal_close_operation) {
            err = undefined;
        }
        if (doTraceClientMessage) {
            traceClientConnectionClosed(err, this.channelId, this.#_counter);
        }
        this.emit("close", err);
        this.#_dispose_transports();
        this.#_cancel_pending_transactions(err);
        this.#_cancel_security_token_watchdog();
        this.dispose();
    }

    #_on_security_token_about_to_expire(securityToken: ChannelSecurityToken) {
        /* c8 ignore start */
        doDebug &&
            debugLog(" client: Security Token ", securityToken.tokenId, " is about to expired, let's raise lifetime_75 event ");
        /* c8 ignore stop */

        this.emit("lifetime_75", securityToken);
        this.#_renew_security_token();
    }

    #_cancel_security_token_watchdog() {
        if (this.#_securityTokenTimeoutId) {
            clearTimeout(this.#_securityTokenTimeoutId);
            this.#_securityTokenTimeoutId = null;
            // no OPN request is in flight while this timer is set: a renewal that was waiting ends here
            this.#renewalInProgress = false;
        }
    }

    #_install_security_token_watchdog(securityToken: ChannelSecurityToken, remainingLifetime?: number, minimumDelay = 50) {
        // install timer event to raise a 'lifetime_75' when security token is about to expired
        // so that client can request for a new security token
        // note that, for speedup in test,
        // it is possible to tweak this interval for test by specifying a tokenRenewalInterval value
        // remainingLifetime: when the server has not delivered a new token, the renewal is
        // scheduled from the time left before the current token expires, not from a full lifetime
        // minimumDelay: lower bound for the timeout, so that a renewal that comes back with the
        // same token again cannot turn into a retry storm
        //

        let lifeTime = remainingLifetime ?? securityToken.revisedLifetime;
        lifeTime = Math.max(lifeTime, 20);

        const percent = 75 / 100.0;
        let timeout = this.#tokenRenewalInterval || lifeTime * percent;
        // the minimumDelay floor comes first, then the cap at the time left, then the absolute
        // 50 ms floor last: a renewal is never scheduled later than the time left plus 50 ms,
        // whatever minimumDelay and tokenRenewalInterval say, and never below 50 ms. Landing up
        // to 50 ms after the expiry is harmless: the repeated-token path closes the channel when
        // the answer comes back with no time left.
        timeout = Math.max(timeout, minimumDelay);
        timeout = Math.min(timeout, (lifeTime * 75) / 100);
        timeout = Math.max(timeout, minRenewalDelay);

        /* c8 ignore start */
        if (doDebug) {
            debugLog(
                chalk.red.bold(" time until next security token renewal = "),
                timeout,
                "( lifetime = ",
                `${lifeTime} -  tokenRenewalInterval =${this.#tokenRenewalInterval}`
            );
        }
        /* c8 ignore stop */
        assert(this.#_securityTokenTimeoutId === null);
        // security token renewal should happen without overlapping
        this.#_securityTokenTimeoutId = setTimeout(() => {
            this.#_securityTokenTimeoutId = null;
            this.#_on_security_token_about_to_expire(securityToken);
        }, timeout);
    }

    /**
     * The nonce of an OpenSecureChannel request, and the function that gives the shared secret from
     * the nonce of the answer, for a policy with a key agreement. The caller keeps the two together
     * until the answer comes.
     */
    #_build_client_nonce(): { nonce: undefined | Buffer; finish: ((serverNonce: Buffer) => Buffer) | null } {
        if (this.securityMode === MessageSecurityMode.None) {
            return { nonce: undefined, finish: null };
        }
        // create a client Nonce if secure mode is requested
        // Release 1.02 page 23 OPC Unified Architecture, Part 4 Table 7 – OpenSecureChannel Service Parameters
        // clientNonce
        // "This parameter shall have a length equal to key size used for the symmetric
        //  encryption algorithm that is identified by the securityPolicyUri"
        const cryptoFactory = getCryptoFactory(this.securityPolicy);
        /* c8 ignore start */
        if (!cryptoFactory) {
            // this securityPolicy may not be support yet ... let's return null
            return { nonce: undefined, finish: null };
        }
        /* c8 ignore stop */
        // random bytes, or the nonce of the key establishment
        return makeClientSecureChannelNonce(cryptoFactory);
    }

    /**
     * The header of the answer to an OpenSecureChannel request is what ties the answer to the server
     * that this client asked for: the certificate that signs the answer must be the certificate that
     * the client used to encrypt the request (OPC 10000-6, 6.7.4). It applies to the first opening
     * and to each renewal, with every policy except None.
     * @returns the reason to refuse the answer, or null
     */
    #_checkAnswerOfOpenSecureChannel(securityHeader: SecurityHeader): string | null {
        if (this.securityMode === MessageSecurityMode.None) {
            return null;
        }
        const chain = this.#serverCertificate;
        const serverCertificate = Array.isArray(chain) ? chain[0] : chain;
        return checkOpenSecureChannelAnswerHeader(
            securityHeader,
            serverCertificate ?? null,
            this.getCertificate(),
            getCryptoFactory(this.securityPolicy)
        );
    }

    #_usesEcPolicy(): boolean {
        const cryptoFactory = this.securityMode === MessageSecurityMode.None ? null : getCryptoFactory(this.securityPolicy);
        return !!cryptoFactory && getAsymmetricKeyType(cryptoFactory) === "ec";
    }

    #_send_open_secure_channel_request(isInitial: boolean, callback: ErrorCallback) {
        // Verify that we have a valid and known Security policy
        if (this.securityPolicy !== SecurityPolicy.None) {
            const cryptoFactory = getCryptoFactory(this.securityPolicy);
            if (!cryptoFactory) {
                return callback(new Error(`_open_secure_channel_request :  invalid securityPolicy : ${this.securityPolicy} `));
            }
        }
        assert(this.securityMode !== MessageSecurityMode.Invalid, "invalid security mode");
        // from the specs:
        // The OpenSecureChannel Messages are not signed or encrypted if the SecurityMode is None. The
        // nonces  are ignored and should be set to null. The SecureChannelId and the TokenId are still
        // assigned but no security is applied to Messages exchanged via the channel.

        const msgType = "OPN";
        const requestType = isInitial ? SecurityTokenRequestType.Issue : SecurityTokenRequestType.Renew;

        const { nonce: clientNonce, finish } = this.#_build_client_nonce();
        this.#_isOpened = !isInitial;
        // OpenSecureChannel
        const msg = new OpenSecureChannelRequest({
            clientNonce,
            clientProtocolVersion: this.protocolVersion,
            requestHeader: {
                auditEntryId: null
            },
            requestType: requestType,
            requestedLifetime: this.#requestedLifetime,
            securityMode: this.securityMode
        });

        const startDate = new Date();
        this.#previousOpnSentMono = this.#lastOpnSentMono;
        this.#lastOpnSentMono = performance.now();
        this.#_performMessageTransaction(msgType, msg, (err?: Error | null, response?: Response) => {
            this.#renewalInProgress = false;
            /* c8 ignore start */
            if (response?.responseHeader && response.responseHeader.serviceResult !== StatusCodes.Good) {
                warningLog(
                    "OpenSecureChannelRequest Error: response.responseHeader.serviceResult ",
                    response.constructor.name,
                    response.responseHeader.serviceResult.toString()
                );
                err = new Error(response.responseHeader.serviceResult.toString());
            }
            /* c8 ignore stop */
            if (!err && response) {
                const openSecureChannelResponse = response as OpenSecureChannelResponse;

                // record channelId for future transactions
                this.channelId = openSecureChannelResponse.securityToken.channelId;

                /* c8 ignore start */
                if (openSecureChannelResponse.securityToken.tokenId <= 0 && msgType !== "OPN") {
                    return callback(
                        new Error(
                            `_open_secure_channel_request : response has an  invalid token ${openSecureChannelResponse.securityToken.tokenId} Id or msgType ${msgType} `
                        )
                    );
                }
                /* c8 ignore stop */

                const securityToken = openSecureChannelResponse.securityToken;

                // Check time
                const endDate = new Date();
                const midDate = new Date((startDate.getTime() + endDate.getTime()) / 2);

                /**
                 * The time left before the answered token expires, in milliseconds.
                 *
                 * The age of the token is measured in the server's own clock: the creation date
                 * and the response timestamp are two fields of the same response, so a jump of
                 * our wall clock (NTP correction, VM resume, spoofed time source) cannot
                 * inflate it and cannot cause a renewal storm. A response without a usable pair
                 * is treated as fresh. Callers decide how much of this age to trust.
                 */
                const revisedLifetime = securityToken.revisedLifetime;
                const serverNowMs = openSecureChannelResponse.responseHeader.timestamp?.getTime() ?? 0;
                const createdAtMs = securityToken.createdAt?.getTime() ?? 0;
                const serverClockAgeMs = serverNowMs > 0 && createdAtMs > 0 ? Math.max(serverNowMs - createdAtMs, 0) : 0;
                const remainingLifetimeOf = (ageMs: number): number => Math.max(revisedLifetime - ageMs, 0);

                // A renewal must come back with a token created while the server processes the
                // request. Some servers answer with a token they created earlier instead (seen
                // with OPC Foundation .NET Standard servers 1.5.375.x, corrected in later
                // versions: the renewed token is created, but the response carries the current
                // one - github issue 1422). When the token id is one we already have, there is
                // no new token to install: the creation date and the server nonce are the ones
                // of the existing token, and deriving new keys from the old nonce would break
                // the channel. Keep the current token and its keys, and schedule another
                // renewal before the current token expires.
                //
                // The time left is the earlier of two estimates, so that the retries stop when
                // the token expires even when one estimate is fooled:
                // - from the server's own clock (the timestamp and the creation date of the same
                //   response): immune to the wall clock of this machine, but read as "fresh" when
                //   the server refreshes the creation date of a token it repeats, or sends no
                //   usable timestamp ;
                // - from the monotonic end of the TokenStack entry, stamped when the token was
                //   installed: immune to any clock adjustment of this machine and to a refreshed
                //   creation date, but stamped at push time, so late for a token delivered late.
                if (!isInitial) {
                    const existingToken = this.#tokenStack.getToken(securityToken.tokenId);
                    if (existingToken) {
                        let remainingLifetime = remainingLifetimeOf(serverClockAgeMs);
                        const monotonicEnd = this.#tokenStack.getTokenEnd(securityToken.tokenId);
                        if (monotonicEnd !== null) {
                            remainingLifetime = Math.min(remainingLifetime, Math.max(monotonicEnd - performance.now(), 0));
                        }
                        if (remainingLifetime <= 0) {
                            // the server refuses messages secured with this token from now on:
                            // the channel cannot continue, close it so that the client reconnects.
                            // The channel does not survive this, so the warning is not repeated.
                            warningLog(
                                `[NODE-OPCUA-W43]  client : the server answered a security token renewal` +
                                    ` with a token it created earlier (tokenId=${securityToken.tokenId},` +
                                    ` createdAt=${securityToken.createdAt?.toISOString()}), instead of a new token.\n` +
                                    ` this token has expired ; closing the channel so the client reconnects.\n` +
                                    ` (known defect of some OPC Foundation .NET Standard servers,` +
                                    ` e.g. 1.5.375.x, corrected in later versions)`
                            );
                            this.#_closeWithError(
                                new Error(
                                    `the server answered the security token renewal with an expired token` +
                                        ` (tokenId=${securityToken.tokenId})`
                                ),
                                StatusCodes.BadSecureChannelClosed
                            );
                            return callback();
                        }
                        if (this.#lastW43TokenId !== securityToken.tokenId) {
                            // log once per token: a server that keeps answering with the same
                            // token must not flood the log with one warning per retry
                            this.#lastW43TokenId = securityToken.tokenId;
                            warningLog(
                                `[NODE-OPCUA-W43]  client : the server answered a security token renewal` +
                                    ` with a token it created earlier (tokenId=${securityToken.tokenId},` +
                                    ` createdAt=${securityToken.createdAt?.toISOString()}), instead of a new token.\n` +
                                    ` keeping the current token and its keys ; the renewal will be retried` +
                                    ` in ${Math.round(remainingLifetime)} ms, before the current token expires.\n` +
                                    ` (known defect of some OPC Foundation .NET Standard servers,` +
                                    ` e.g. 1.5.375.x, corrected in later versions)`
                            );
                        }
                        this.#_cancel_security_token_watchdog();
                        this.#_install_security_token_watchdog(
                            existingToken as ChannelSecurityToken,
                            remainingLifetime,
                            minRepeatedTokenRetryDelay
                        );
                        // the renewal is deferred, not failed: the channel is healthy and keeps
                        // its current token, so the callback carries no error
                        return callback();
                    }
                }

                if (securityToken.createdAt) {
                    const delta = securityToken.createdAt.getTime() - midDate.getTime();
                    this.#_timeDrift = delta;
                    if (Math.abs(delta) > ClientSecureChannelLayer.maxClockSkew) {
                        warningLog(
                            `[NODE-OPCUA-W33]  client : server token creation date exposes a time discrepancy ${durationToString(delta)}\n` +
                                "remote server clock doesn't match this computer date !\n" +
                                " please check both server and client clocks are properly set !\n" +
                                ` server time :${chalk.cyan(securityToken.createdAt?.toISOString())}\n` +
                                ` client time :${chalk.cyan(midDate.toISOString())}\n` +
                                ` transaction duration = ${absoluteDurationToString(endDate.getTime() - startDate.getTime())}\n` +
                                ` server URL = ${this.endpointUrl} \n` +
                                ` token.createdAt  has been updated to reflect client time`
                        );
                    }
                }

                // the time left before this token expires, to schedule the next renewal in time.
                // A new token was created while the server processed this request, so its age is
                // capped by the monotonic time since the previous OPN request: the cap bounds a
                // server that sends an implausible creation date, without delaying the renewal
                // of a token that was genuinely delivered late.
                const remainingLifetime = remainingLifetimeOf(
                    Math.min(serverClockAgeMs, Math.max(performance.now() - this.#previousOpnSentMono, 0))
                );

                securityToken.createdAt = midDate;

                const serverNonce = openSecureChannelResponse.serverNonce;

                let derivedKeys: SecureChannelKeys | null = null;
                if (this.securityMode !== MessageSecurityMode.None) {
                    // verify that server nonce if provided is at least 32 bytes long

                    /* c8 ignore start */
                    if (!openSecureChannelResponse.serverNonce) {
                        warningLog(" client : server nonce is missing !");
                        return callback(new Error(" Invalid server nonce"));
                    }
                    /* c8 ignore stop */
                    // This parameter shall have a length equal to key size used for the symmetric
                    // encryption algorithm that is identified by the securityPolicyUri.
                    if (!this.#messageBuilder?.securityPolicy) {
                        return callback(new Error(" Invalid security policy"));
                    }

                    const cryptoFactory = getCryptoFactory(this.#messageBuilder?.securityPolicy);
                    /* c8 ignore start */
                    if (!cryptoFactory) {
                        return callback(new Error(" Invalid security policy"));
                    }
                    /* c8 ignore stop */
                    /* c8 ignore start */
                    const expectedNonceLength = cryptoFactory.keyEstablishment?.responderNonceLength ?? clientNonce?.length;
                    if (openSecureChannelResponse.serverNonce.length !== expectedNonceLength) {
                        warningLog(" client : server nonce is invalid  (invalid length)!");
                        return callback(new Error(" Invalid server nonce length"));
                    }
                    /* c8 ignore stop */
                    try {
                        derivedKeys = computeSecureChannelKeys(
                            cryptoFactory,
                            this.securityMode,
                            finish ? finish(serverNonce as Buffer) : null,
                            serverNonce as Buffer,
                            clientNonce as Buffer,
                            isInitial ? null : this.#currentIkm
                        );
                    } catch (err) {
                        warningLog(" client : server nonce is invalid !", (err as Error).message);
                        return callback(new Error(" Invalid server nonce"));
                    }
                    /* c8 ignore start */
                    if (doDebug) {
                        debugLog("Server has send a new security Token");
                    }
                    /* c8 ignore stop */
                }

                if (derivedKeys) {
                    this.#currentIkm = derivedKeys.ikm ?? null;
                    const cryptoFactory = getCryptoFactory(this.securityPolicy);
                    if (isInitial && cryptoFactory && usesSecureChannelEnhancements(cryptoFactory)) {
                        // the signature of the first response, kept for the life of the channel
                        this.#channelThumbprint = this.#messageBuilder?.openSecureChannelSignature ?? null;
                    }
                }
                this.#tokenStack.pushNewToken(securityToken, derivedKeys);
                this.emit("security_token_created", securityToken);
                this.#_install_security_token_watchdog(securityToken, remainingLifetime);

                this.activeSecurityToken = securityToken;
                this.#_isOpened = true;
            }
            callback(err || undefined);
        });
    }

    /**
     * install message builder and send first OpenSecureChannelRequest
     */
    #_on_connection(transport: IClientTransport, callback: ErrorCallback) {
        assert(this.#_pending_transport === transport);
        this.#_pending_transport = undefined;
        this.#_transport = transport;
        this.#_errorMessageReceived = null;

        // Reconcile the endpoint URL with the transport's. For a normal (client-initiated)
        // transport this equals the URL passed to create(); for a reverse-connect transport it is
        // the EndpointUrl learned from the server's ReverseHello, which replaces the placeholder
        // used during create(). Downstream endpoint matching / session creation relies on this.
        if (transport.endpointUrl && transport.endpointUrl.length > 0) {
            this.endpointUrl = transport.endpointUrl;
        }

        // install message chunker limits:
        this.#messageChunker.maxMessageSize = this.#_transport?.maxMessageSize || 0;
        this.#messageChunker.maxChunkCount = this.#_transport?.maxChunkCount || 0;

        this.#_install_message_builder();

        this.#_transport.on("chunk", (messageChunk: Buffer) => {
            this.emit("receive_chunk", messageChunk);
            this.#_on_receive_message_chunk(messageChunk);
        });

        this.#_transport.on("close", (err: Error | null) => this.#_on_transport_closed(err));

        this.#_transport.on("connection_break", () => {
            doDebug && debugLog(chalk.red("Client => CONNECTION BREAK  <="));
            this.#_on_transport_closed(new Error("Connection Break"));
        });

        // `setImmediate` is Node-only; fall back to a queued microtask in browsers.
        const scheduleNext = typeof setImmediate === "function" ? setImmediate : (cb: () => void) => Promise.resolve().then(cb);
        scheduleNext(() => {
            doDebug && debugLog(chalk.red("Client now sending OpenSecureChannel"));
            // the sizes of the buffers are known now: a policy can ask for chunks of a minimum size
            const bufferSizes = this.#_transport?.parameters;
            if (bufferSizes && this.securityMode !== MessageSecurityMode.None) {
                const tooSmall = checkMinimumChunkSize(getCryptoFactory(this.securityPolicy), bufferSizes);
                if (tooSmall) {
                    return callback(new Error(tooSmall));
                }
            }
            const isInitial = true;
            this.#_send_open_secure_channel_request(isInitial, callback);
        });
    }

    #_backoff_completion(
        err: Error | undefined,
        lastError: Error | undefined,
        transport: IClientTransport,
        callback: ErrorCallback
    ) {
        // Node 20.11.1 on windows now reports a AggregateError when a connection is refused
        // this is a workaround to fix the error message, that is empty when the error is
        // an AggregateError
        const fixError = (err: Error | undefined) => {
            if (!err) return err;
            interface IAggregateError extends Error {
                errors: Error[];
            }
            if ((err as IAggregateError).errors) {
                const _err = err as IAggregateError;
                err.message = _err.errors.map((e) => e.message).join("\n");
            }
            return err;
        };

        if (this.__call && typeof this.__call !== "number") {
            doDebug && debugLog(" aborting backoff process Retry =", this.__call.getNumRetries());
            transport.numberOfRetry = transport.numberOfRetry || 0;
            transport.numberOfRetry += this.__call.getNumRetries();
            this.__call.removeAllListeners();
            this.__call = null;
        } else if (typeof this.__call === "number") {
            this.__call = null;
        }
        if (err) {
            const err_ = fixError(lastError || err);
            callback(err_);
        } else {
            callback();
        }
    }

    #_connect(transport: IClientTransport, endpointUrl: string, _i_callback: ErrorCallback) {
        const on_connect = (err?: Error | null) => {
            doDebug && debugLog("Connection => err", err ? err.message : "null");
            // force Backoff to fail if err is not ECONNRESET or ECONNREFUSED
            // this mean that the connection to the server has succeeded but for some reason
            // the server has denied the connection
            // the cause could be:
            //   - invalid protocol version specified by client
            //   - server going to shutdown
            //   - server too busy -
            //   - server shielding itself from a DDOS attack
            if (err) {
                let should_abort = this.#_isDisconnecting;

                if (err.message.match(/ECONNRESET/)) {
                    // this situation could arise when the socket try to connect and timeouts...  should_abort = false;
                }
                if (err.message.match(/BadProtocolVersionUnsupported/)) {
                    should_abort = true;
                }
                if (err.message.match(/BadTcpInternalError/)) {
                    should_abort = true;
                }
                if (err.message.match(/BadTcpMessageTooLarge/)) {
                    should_abort = true;
                }
                if (err.message.match(/BadTcpEndpointUriInvalid/)) {
                    should_abort = true;
                }
                if (err.message.match(/BadTcpMessageTypeInvalid/)) {
                    should_abort = true;
                }

                this.#lastError = err;

                if (this.__call) {
                    // connection cannot be establish ? if not, abort the backoff process
                    if (should_abort) {
                        doDebug && debugLog(" Aborting backoff process prematurely - err = ", err.message);
                        if (typeof this.__call !== "number") {
                            this.__call.abort();
                        }
                    } else {
                        doDebug && debugLog(" backoff - keep trying - err = ", err.message);
                    }
                }
            }
            _i_callback(err || undefined);
        };

        transport.connect(endpointUrl, on_connect);
    }

    #_establish_connection(transport: IClientTransport, endpointUrl: string, callback: ErrorCallback) {
        transport.protocolVersion = this.protocolVersion;

        this.#lastError = undefined;

        if (this.#connectionStrategy.maxRetry === 0) {
            doDebug && debugLog(chalk.cyan("max Retry === 0 =>  No backoff required -> call the _connect function directly"));
            this.__call = 0;
            return this.#_connect(transport, endpointUrl, callback);
        }

        const connectFunc = (callback2: ErrorCallback) => {
            return this.#_connect(transport, endpointUrl, callback2);
        };
        const completionFunc = (err?: Error) => {
            return this.#_backoff_completion(err, this.#lastError, transport, callback);
        };

        const callObj = backoff.call(connectFunc, completionFunc) as Backoff;
        this.__call = callObj;

        if (this.#connectionStrategy.maxRetry >= 0) {
            const maxRetry = Math.max(this.#connectionStrategy.maxRetry, 1);
            doDebug && debugLog(chalk.cyan("backoff will failed after "), maxRetry);
            callObj.failAfter(maxRetry);
        } else {
            // retry will be infinite
            doDebug && debugLog(chalk.cyan("backoff => starting a infinite retry"));
        }

        const onBackoffFunc = (retryCount: number, delay: number) => {
            doDebug &&
                debugLog(
                    chalk.bgWhite.cyan(" Backoff #"),
                    retryCount,
                    "delay = ",
                    delay,
                    " ms",
                    " maxRetry ",
                    this.#connectionStrategy.maxRetry
                );
            // Do something when backoff starts, e.g. show to the
            // user the delay before next reconnection attempt.
            this.emit("backoff", retryCount, delay);
        };

        callObj.on("backoff", onBackoffFunc);

        callObj.on("abort", () => {
            doDebug && debugLog(chalk.bgWhite.cyan(` abort #   after ${callObj.getNumRetries()} retries.`));
            // Do something when backoff starts, e.g. show to the
            // user the delay before next reconnection attempt.
            this.emit("abort");
            // The backoff module automatically calls the completion function upon abort.
            // Calling it here manually throws a "Callback was already called" error.
        });

        callObj.setStrategy(new backoff.ExponentialStrategy(this.#connectionStrategy));
        callObj.start();
    }

    /**
     * @private internal function
     */
    public beforeSecurityRenew = async () => {};
    #_renew_security_token() {
        this.#renewalInProgress = true;
        this.beforeSecurityRenew()
            .then(() => {
                /* c8 ignore next */
                doDebug && debugLog("ClientSecureChannelLayer#_renew_security_token");

                /* c8 ignore start */
                if (!this.isValid()) {
                    this.#renewalInProgress = false;
                    // this may happen if the communication has been closed by the client or the sever
                    warningLog("Invalid socket => Communication has been lost, cannot renew token");
                    return;
                }
                /* c8 ignore stop */

                const isInitial = false;
                const tokenBeforeRenewal = this.activeSecurityToken;
                this.#_send_open_secure_channel_request(isInitial, (err?: Error | null) => {
                    if (!err) {
                        // the event means that a new token was installed: a server that answered
                        // the renewal with a token it already has (W43) leaves it unchanged
                        if (this.activeSecurityToken && this.activeSecurityToken !== tokenBeforeRenewal) {
                            doDebug && debugLog(" token renewed");
                            this.emit("security_token_renewed", this.activeSecurityToken);
                        }
                    } else {
                        warningLog("ClientSecureChannelLayer: securityToken hasn't been renewed -> err ", err.message);
                        // the client would keep the old token, and the channel would die when it ends
                        this.#_closeWithError(err, StatusCodes.BadSecureChannelClosed);
                    }
                });
            })
            .catch((err) => {
                this.#renewalInProgress = false;
                warningLog("ClientSecureChannelLayer#beforeSecurityRenew error", err);
                this.#_closeWithError(err instanceof Error ? err : new Error(String(err)), StatusCodes.BadSecureChannelClosed);
            });
    }

    /**
     * The active token has expired: no message can be secured with it. This happens when the
     * renewal at 75% of the lifetime came too late, for example after the process was suspended.
     *
     * The token is renewed at once. The OpenSecureChannel message does not need the expired keys,
     * so the channel and its session go on when the server grants a new token. When it does not,
     * #_renew_security_token closes the channel with the error, and the client reconnects.
     *
     * A server that grants very short tokens must not cause a renewal for each refused request:
     * when the previous OPN request is less than minRenewalDelay old, the renewal waits for the
     * rest of this delay. The requests refused in the meantime share it.
     */
    #_recover_from_expired_token() {
        if (this.#renewalInProgress || this.#__in_normal_close_operation) {
            return;
        }
        this.#_cancel_security_token_watchdog();

        const timeSinceLastOpn = Math.max(performance.now() - this.#lastOpnSentMono, 0);
        const delay = Math.ceil(minRenewalDelay - timeSinceLastOpn);
        if (delay <= 0) {
            warningLog("ClientSecureChannelLayer: the security token has expired, renewing it now");
            this.#_renew_security_token();
            return;
        }
        warningLog(`ClientSecureChannelLayer: the security token has expired, renewing it in ${delay} ms`);
        this.#renewalInProgress = true;
        this.#_securityTokenTimeoutId = setTimeout(() => {
            this.#_securityTokenTimeoutId = null;
            this.#_renew_security_token();
        }, delay);
    }

    #_on_receive_message_chunk(messageChunk: Buffer) {
        /* c8 ignore start */
        if (doDebug1) {
            const _stream = new BinaryStream(messageChunk);
            const messageHeader = readMessageHeader(_stream);
            /* c8 ignore next */
            if (doDebug) {
                debugLog(`CLIENT RECEIVED ${chalk.yellow(`${JSON.stringify(messageHeader)}`)}`);
                debugLog(`\n${hexDump(messageChunk)}`);
                debugLog(messageHeaderToString(messageChunk));
            }
        }
        /* c8 ignore stop */
        this.#messageBuilder?.feed(messageChunk);
    }

    /**
     * @return  newly generated request id
     */
    #makeRequestId(): number {
        this.#_lastRequestId += 1;
        return this.#_lastRequestId;
    }

    /**
     * internal version of _performMessageTransaction.
     *
     * - this method takes a extra parameter : msgType
     * TODO:
     * - this method can be re-entrant, meaning that a new transaction can be started before any pending transaction
     *   is fully completed.
     * - Any error on transport will cause all pending transactions to be cancelled
     *
     * - the method returns a timeout Error if the server fails to return a response within the timeoutHint interval.
     *
     *
     */

    #_make_timeout_callback(request: Request, callback: PerformTransactionCallback, timeout: number): PerformTransactionCallback {
        let localCallback: PerformTransactionCallback | null = callback;

        const optionalTrace = !checkTimeout || new Error().stack;
        let hasTimedOut = false;

        let timerId: NodeJS.Timeout | null = setTimeout(() => {
            timerId = null;
            hasTimedOut = true;
            if (checkTimeout) {
                warningLog(" Timeout .... waiting for response for ", request.constructor.name, request.requestHeader.toString());
                warningLog(" Timeout was ", timeout, "ms");
                warningLog(request.toString());
                warningLog(optionalTrace);
            }
            modified_callback(
                new Error(`Transaction has timed out ( timeout = ${timeout} ms , request = ${request.constructor.name})`)
            );
            this.#_timeout_request_count += 1;
            this.emit("timed_out_request", request);
        }, timeout);

        const modified_callback = (err?: Error | null, response?: Response) => {
            /* c8 ignore start */
            if (doDebug) {
                debugLog(
                    chalk.cyan("------------------------------------- Client receiving response "),
                    request.constructor.name,
                    request.requestHeader.requestHandle,
                    response ? response.constructor.name : "null",
                    "err=",
                    err ? err.message : "null",
                    "securityTokenId=",
                    this.activeSecurityToken?.tokenId
                );
            }
            /* c8 ignore stop */
            if (response && doTraceClientResponseContent) {
                traceClientResponseContent(response, this.channelId);
            }

            if (!localCallback) {
                return; // already processed by time  out
            }
            // when response === null we are processing the timeout , therefore there is no need to clearTimeout
            if (!hasTimedOut && timerId) {
                clearTimeout(timerId);
            }
            timerId = null;

            if (!err && response) {
                this.emit("receive_response", response);
            }
            assert(!err || types.isNativeError(err));

            delete this.#_requests[request.requestHeader.requestHandle];
            // invoke user callback if it has not been intercepted first ( by a abrupt disconnection for instance )
            try {
                localCallback.call(this, err || null, response);
            } catch (err1) {
                errorLog("ERROR !!! callback has thrown en error ", err1);
            } finally {
                localCallback = null;
            }
        };
        return modified_callback;
    }

    #_adjustRequestTimeout(request: Request) {
        let timeout =
            request.requestHeader.timeoutHint ||
            this.defaultTransactionTimeout ||
            ClientSecureChannelLayer.defaultTransactionTimeout;
        timeout = Math.max(ClientSecureChannelLayer.minTransactionTimeout, timeout);
        /* c8 ignore start */
        if (request.requestHeader.timeoutHint !== timeout) {
            /* c8 ignore next */
            doDebug && debugLog("Adjusted timeout = ", request.requestHeader.timeoutHint);
        }
        /* c8 ignore stop */
        request.requestHeader.timeoutHint = timeout;
        return timeout;
    }

    #_performMessageTransaction(msgType: string, request: Request, callback: PerformTransactionCallback) {
        this.emit("beforePerformTransaction", msgType, request);

        /* c8 ignore start */
        if (!this.isValid()) {
            return callback(
                new Error(`ClientSecureChannelLayer => Socket is closed ! while processing ${request.constructor.name}`)
            );
        }
        /* c8 ignore stop */

        const timeout = this.#_adjustRequestTimeout(request);

        const modifiedCallback = this.#_make_timeout_callback(request, callback, timeout);

        const transactionData: TransactionData = {
            callback: modifiedCallback,
            msgType: msgType,
            request: request
        };

        this.#_internal_perform_transaction(transactionData);
    }

    /**
     *
     * @param transactionData
     * @param transactionData.msgType
     * @param transactionData.request
     * @param transactionData.callback
     * @private
     */

    #_internal_perform_transaction(transactionData: TransactionData) {
        if (!this.#_transport) {
            setTimeout(() => {
                transactionData.callback(new Error("Client not connected"));
            }, 100);
            return;
        }
        const msgType = transactionData.msgType;
        const request = transactionData.request;

        /* c8 ignore start */
        if (request.requestHeader.requestHandle !== requestHandleNotSetValue) {
            errorLog(
                chalk.bgRed.white("xxxxx   >>>>>> request has already been set with a requestHandle"),
                request.requestHeader.requestHandle,
                request.constructor.name
            );
            errorLog(Object.keys(this.#_requests).join(" "));
            errorLog(new Error("Investigate me"));
        }
        /* c8 ignore stop */

        // get a new requestId
        request.requestHeader.requestHandle = this.#makeRequestId();

        /* c8 ignore start */
        if (doTraceClientMessage) {
            traceClientRequestMessage(request, this.channelId, this.#_counter);
        }
        /* c8 ignore stop */

        const requestData: RequestData = {
            callback: transactionData.callback,
            msgType: msgType,
            request: request,

            bytesRead: 0,
            bytesWritten_after: 0,
            bytesWritten_before: this.bytesWritten,

            beforeSendTick: 0,
            afterSendTick: 0,
            startReceivingTick: 0,
            endReceivingTick: 0,
            afterProcessingTick: 0,
            key: "",
            chunk_count: 0
        };

        this.#_requests[request.requestHeader.requestHandle] = requestData;

        /* c8 ignore start */
        if (doPerfMonitoring) {
            const stats = requestData;
            // record tick0 : before request is being sent to server
            stats.beforeSendTick = get_clock_tick();
        }
        /* c8 ignore stop */
        // check that limits are OK
        this.#_sendSecureOpcUARequest(msgType, request);
    }

    #_send_chunk(requestId: number, chunk: Buffer | null) {
        const requestData = this.#_requests[requestId];

        if (chunk) {
            this.emit("send_chunk", chunk);

            /* c8 ignore start */
            if (checkChunks) {
                verify_message_chunk(chunk);
                /* c8 ignore next */
                if (doDebug) {
                    debugLog(chalk.yellow("CLIENT SEND chunk "));
                    debugLog(chalk.yellow(messageHeaderToString(chunk)));
                    debugLog(chalk.red(hexDump(chunk)));
                }
            }
            /* c8 ignore stop */
            assert(this.#_transport);
            this.#_transport?.write(chunk);
            requestData.chunk_count += 1;
        } else {
            // last chunk ....

            /* c8 ignore start */
            if (checkChunks) {
                /* c8 ignore next */
                doDebug && debugLog(chalk.yellow("CLIENT SEND done."));
            }
            /* c8 ignore stop */
            if (requestData) {
                if (doPerfMonitoring) {
                    requestData.afterSendTick = get_clock_tick();
                }
                requestData.bytesWritten_after = this.bytesWritten;

                if (requestData.msgType === "CLO") {
                    setTimeout(() => {
                        // We sdo not expect any response from the server for a CLO message
                        if (requestData.callback) {
                            // if server do not initiates the disconnection, we may need to call the callback
                            // from here
                            requestData.callback?.(null, undefined);
                            requestData.callback = undefined;
                        }
                    }, 100);
                }
            }
        }
    }

    #_construct_asymmetric_security_header(): AsymmetricAlgorithmSecurityHeader {
        const calculateMaxSenderCertificateSize = () => {
            /**
             * The SenderCertificate, including any chains, shall be small enough to fit
             * into a single MessageChunk and leave room for at least one byte of body
             * information.The maximum size for the SenderCertificate can be calculated
             * with this formula:
             */

            const cryptoFactory = getCryptoFactory(this.securityPolicy);
            if (!cryptoFactory) {
                // we have a unknown security policy
                // let's assume that maxSenderCertificateSize is not an issue
                return 1 * 8192;
            }
            const { signatureLength, blockPaddingSize } = cryptoFactory;
            const securityPolicyUriLength = this.securityPolicy.length;
            const messageChunkSize = this.#_transport?.parameters?.sendBufferSize || 0;
            const padding = blockPaddingSize;
            const extraPadding = 0; // ???
            const asymmetricSignatureSize = signatureLength;
            // the length of the thumbprint depends on the hash that the policy uses for it
            const receiverThumbprintLength = { sha1: 20, sha256: 32, sha384: 48 }[cryptoFactory.receiverThumbprintHash ?? "sha1"];
            const maxSenderCertificateSize =
                messageChunkSize -
                12 - // Header size
                4 - // SecurityPolicyUriLength
                securityPolicyUriLength - // UTF-8 encoded string
                4 - // SenderCertificateLength
                4 - // ReceiverCertificateThumbprintLength
                receiverThumbprintLength - // ReceiverCertificateThumbprint
                8 - // SequenceHeader size
                1 - // Minimum body size
                1 - // PaddingSize if present
                padding - // Padding if present
                extraPadding - // ExtraPadding if present
                asymmetricSignatureSize; // If present
            return maxSenderCertificateSize;
        };

        switch (this.securityMode) {
            case MessageSecurityMode.None: {
                return new AsymmetricAlgorithmSecurityHeader({
                    securityPolicyUri: toURI(this.securityPolicy),
                    receiverCertificateThumbprint: null,
                    senderCertificate: null
                });
            }
            case MessageSecurityMode.Sign:
            case MessageSecurityMode.SignAndEncrypt: {
                // get a partial portion of the client certificate chain that matches the maxSenderCertificateSize
                const maxSenderCertificateSize = calculateMaxSenderCertificateSize();
                const partialCertificateChain = getPartialCertificateChain(this.getCertificateChain(), maxSenderCertificateSize);

                // get the thumbprint of the  receiverCertificate certificate
                const evaluateReceiverThumbprint = () => {
                    if (this.securityMode === MessageSecurityMode.None) {
                        return null;
                    }
                    if (!this.#serverCertificate) {
                        throw new Error("Server certificate is null");
                    }
                    const chain = Array.isArray(this.#serverCertificate) ? this.#serverCertificate : [this.#serverCertificate];
                    assert(chain.length === 1);
                    const receiverCertificateThumbprint = makeReceiverCertificateThumbprint(
                        getCryptoFactory(this.securityPolicy),
                        chain[0]
                    );
                    doDebug && debugLog("XXXXXXserver certificate thumbprint = ", receiverCertificateThumbprint?.toString("hex"));
                    return receiverCertificateThumbprint;
                };
                const receiverCertificateThumbprint = evaluateReceiverThumbprint();
                if (this.securityPolicy === SecurityPolicy.Invalid) {
                    warningLog("SecurityPolicy is invalid", this.securityPolicy.toString());
                }
                const securityHeader = new AsymmetricAlgorithmSecurityHeader({
                    securityPolicyUri: toURI(this.securityPolicy),
                    /**
                     * The thumbprint of the X.509 v3 Certificate assigned to the receiving application Instance.
                     * The thumbprint is the CertificateDigest of the DER encoded form of the Certificate.
                     * This indicates what public key was used to encrypt the MessageChunk.
                     * This field shall be null if the Message is not encrypted.
                     */
                    receiverCertificateThumbprint,

                    /**
                     * The X.509 v3 Certificate assigned to the sending application Instance.
                     * This is a DER encoded blob.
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

                /* c8 ignore start */
                if (dumpSecurityHeader) {
                    warningLog("HEADER !!!! ", securityHeader.toString());
                }
                /* c8 ignore stop */
                return securityHeader;
            }
            default:
                /* c8 ignore next */
                throw new Error("invalid security mode");
        }
    }

    #_get_security_options_for_OPN(request?: Request): SecureMessageData | null {
        // The OpenSecureChannel Messages are signed and encrypted if the SecurityMode is
        // not None(even  if the SecurityMode is Sign). With a policy that has no asymmetric
        // encryption they are signed only.

        if (this.securityMode === MessageSecurityMode.None) {
            return null;
        }

        const cryptoFactory = getCryptoFactory(this.securityPolicy);
        /* c8 ignore start */
        if (!cryptoFactory) {
            throw new Error("Internal Error: ServerSecureChannelLayer must have a crypto strategy");
        }
        /* c8 ignore stop */
        const keyOperations = this.#_keyOperationsOfPolicy(cryptoFactory);
        /* c8 ignore start */
        if (!keyOperations) {
            throw new Error("invalid or missing key operations : necessary to sign");
        }
        /* c8 ignore stop */
        if (getAsymmetricKeyType(cryptoFactory) === "ec") {
            return makeOpenSecureChannelSecurityOptions(
                cryptoFactory,
                keyOperations,
                null,
                this.#cachedKeyMetadata,
                this.#_openSecureChannelSigning(cryptoFactory, request)
            );
        }
        // a factory with no signParams is refused before the key of the receiver is looked at, as before
        getSignParams(cryptoFactory);

        /* c8 ignore start */
        if (!this.#receiverPublicKey) {
            throw new Error("Internal error: invalid receiverPublicKey");
        }
        /* c8 ignore stop */
        // create() resolves the metadata of an asynchronous-only provider before the first OPN
        return makeOpenSecureChannelSecurityOptions(cryptoFactory, keyOperations, this.#receiverPublicKey, this.#cachedKeyMetadata);
    }

    /**
     * With SecureChannelEnhancements, the signature of the first request is what the first response
     * signs after its own bytes (OPC 10000-6, 6.7.5): the builder is told when the request is signed,
     * before the response can come.
     */
    #_openSecureChannelSigning(cryptoFactory: CryptoFactory, request?: Request): OpenSecureChannelSigning | undefined {
        if (!usesSecureChannelEnhancements(cryptoFactory) || !(request instanceof OpenSecureChannelRequest)) {
            return undefined;
        }
        if (request.requestType !== SecurityTokenRequestType.Issue) {
            return undefined;
        }
        return {
            onSignature: (signature) => {
                if (this.#messageBuilder) {
                    this.#messageBuilder.openSecureChannelSignedSuffix = Buffer.from(signature);
                }
            }
        };
    }

    #_get_security_options_for_MSG(tokenId: number): SecureMessageData | null {
        if (this.securityMode === MessageSecurityMode.None) {
            return null;
        }
        const derivedClientKeys = this.#tokenStack.clientKeyProvider().getDerivedKey(tokenId);
        /* c8 ignore start */
        if (!derivedClientKeys) {
            errorLog("derivedKeys not set but security mode = ", MessageSecurityMode[this.securityMode]);
            return null;
        }
        /* c8 ignore stop */
        const options = getOptionsForSymmetricSignAndEncrypt(this.securityMode, derivedClientKeys);

        return options;
    }

    #_get_security_options(
        msgType: string,
        request?: Request
    ): { securityHeader: SecurityHeader; securityOptions: SecureMessageData | null } {
        if (msgType === "OPN") {
            const securityHeader = this.#_construct_asymmetric_security_header();
            const securityOptions = this.#_get_security_options_for_OPN(request);
            return {
                securityHeader,
                securityOptions
            };
        } else {
            const securityToken = this.activeSecurityToken;
            const tokenId = securityToken ? securityToken.tokenId : 0;
            const securityHeader = new SymmetricAlgorithmSecurityHeader({ tokenId });
            const securityOptions = this.#_get_security_options_for_MSG(tokenId);
            return {
                securityHeader,
                securityOptions
            };
        }
    }
    #_sendSecureOpcUARequest(msgType: string, request: Request) {
        const evaluateChunkSize = () => {
            // use chunk size that has been negotiated by the transport layer
            if (this.#_transport?.parameters?.sendBufferSize) {
                return this.#_transport.parameters.sendBufferSize;
            }
            return 0;
        };
        const { securityOptions, securityHeader } = this.#_get_security_options(msgType, request);

        const requestId = request.requestHeader.requestHandle;

        const chunkSize = evaluateChunkSize();

        const options: ChunkMessageParameters = {
            channelId: this.channelId,
            securityOptions: {
                channelId: this.channelId,
                requestId,
                chunkSize,
                cipherBlockSize: 0,
                plainBlockSize: 0,
                sequenceHeaderSize: 0,
                signatureLength: 0,
                ...securityOptions
            },
            securityHeader: securityHeader
        };

        /* c8 ignore start */
        if (doTraceClientRequestContent) {
            traceClientRequestContent(request, this.channelId, this.activeSecurityToken);
        }
        /* c8 ignore stop */
        this.emit("send_request", request, msgType, securityHeader);

        const handleBadStatusCode = (
            statusCode: StatusCode,
            refusedLocally: ServiceFaultAnnotatedError["refusedLocally"] = "notSent"
        ) => {
            // the message has been refused before it was sent
            const requestData = this.#_requests[requestId];
            if (requestData) {
                requestData.refusedLocally = refusedLocally;
            }
            const response = new ServiceFault({
                responseHeader: {
                    requestHandle: requestId,
                    serviceResult: statusCode,
                    stringTable: [statusCode.toString()]
                }
            });
            this.#_on_message_received(response, "ERR", securityHeader, request.requestHeader.requestHandle);
        };

        if (!securityOptions && this.securityMode !== MessageSecurityMode.None) {
            // no keys to secure the message with: the same answer in the modes Sign and SignAndEncrypt
            if (msgType === "MSG") {
                this.#_recover_from_expired_token();
            }
            handleBadStatusCode(StatusCodes.BadTcpInternalError, "expiredToken");
            return;
        }

        if (securityOptions?.signBufferAsyncFunc) {
            // the OPN signature is produced by a remote (HSM/KMS) provider:
            // chunks are emitted as each one's signing settles, in order
            this.#messageChunker
                .chunkSecureMessageAsync(msgType, options, request as BaseUAObject, (chunk) => this.#_send_chunk(requestId, chunk))
                .then(
                    (statusCode) => {
                        if (statusCode.isNotGood()) {
                            handleBadStatusCode(statusCode);
                        }
                    },
                    (err: Error) => {
                        errorLog("asynchronous signing of the outgoing message failed: ", err.message);
                        handleBadStatusCode(StatusCodes.BadSecurityChecksFailed);
                    }
                );
            return;
        }

        const statusCode = this.#messageChunker.chunkSecureMessage(msgType, options, request as BaseUAObject, (chunk) =>
            this.#_send_chunk(requestId, chunk)
        );
        if (statusCode.isNotGood()) {
            handleBadStatusCode(statusCode);
        }
    }
    // #endregion
}

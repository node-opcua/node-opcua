// Regression test for github issue 1422: a node-opcua client loses its connection to an
// OPC Foundation .NET Standard server when the security token of the secure channel comes up
// for renewal.
//
// Root cause, on both sides:
// - The servers of OPC Foundation .NET Standard 1.5.375.x answer an OpenSecureChannel renewal
//   with the token they already have (TcpServerChannel.ProcessOpenSecureChannelRequest creates
//   the renewed token with SetRenewedToken but answers with CurrentToken), then activate the
//   renewed token once the current one is past 75% of its lifetime and refuse messages secured
//   with an expired token. Later versions of that stack answer with the renewed token, as
//   OPC 10000-6 expects. This test emulates that behavior with FakeDotnetRenewProxy below.
// - The client (before this fix) pushed the answered token unconditionally: the duplicate token
//   id tripped the assert of TokenStack.pushNewToken, the exception was thrown inside the
//   message callback and swallowed ("ERROR !!! callback has thrown en error"), so no further
//   renewal was scheduled and the session died when the current token expired.
//
// What the specification says, and what the test checks:
// - OPC 10000-6, 6.7.2: a renewal comes back with a NEW security token, and the client renews
//   its token and keeps the channel alive indefinitely. Against a server that answers with a
//   token it created earlier, the client must not crash: it keeps its current token and its
//   keys, and retries the renewal before that token expires (NODE-OPCUA-W43).
//
// The test wires a real ClientSecureChannelLayer to a real ServerSecureChannelLayer through
// FakeDotnetRenewProxy, a localhost TCP proxy that rewrites only the OpenSecureChannel
// responses (securityMode None, so they are not encrypted) and refuses messages with an
// expired or unknown token like ReadSymmetricMessage of the old servers does.
import net from "node:net";
import { promisify } from "node:util";
import { decodeExpandedNodeId, encodeExpandedNodeId } from "node-opcua-basic-types";
import { BinaryStream } from "node-opcua-binary-stream";
import { OPCUACertificateManager } from "node-opcua-certificate-manager";
import {
    type Certificate,
    CertificatePurpose,
    convertPEMtoDER,
    createSelfSignedCertificate,
    generatePrivateKey,
    keyOperationsFromPrivateKey,
    makePrivateKeyFromPem,
    type PrivateKey,
    privateKeyToPEM
} from "node-opcua-crypto";
import { describeWithLeakDetector as describe } from "node-opcua-leak-detector";
import { EndpointDescription } from "node-opcua-service-endpoints";
import {
    type ChannelSecurityToken,
    OpenSecureChannelRequest,
    OpenSecureChannelResponse,
    SecurityTokenRequestType
} from "node-opcua-service-secure-channel";
import { StatusCodes } from "node-opcua-status-code";
import { TransportPairDirect } from "node-opcua-transport/testHelpers.js";
import { ReadRequest, ReadResponse } from "node-opcua-types";
import should from "should";
import {
    ClientSecureChannelLayer,
    type ClientSecureChannelParent,
    MessageSecurityMode,
    SecurityPolicy,
    ServerSecureChannelLayer,
    type ServerSecureChannelParent
} from "../dist/source/index.js";
import { scratch } from "./paths.js";

const ISSUE = SecurityTokenRequestType.Issue;
const RENEW = SecurityTokenRequestType.Renew;

/** the fraction of its lifetime after which the old servers activate their renewed token */
const ACTIVATION_PERIOD = 0.75;

function messageType(chunk: Buffer): string {
    return chunk.toString("latin1", 0, 3);
}

/** the first complete chunk of `buffer`, or null when the buffer holds no complete chunk yet */
function firstChunk(buffer: Buffer): Buffer | null {
    if (buffer.length < 8) return null;
    const size = buffer.readUInt32LE(4);
    if (size < 8 || buffer.length < size) return null;
    return buffer.subarray(0, size);
}

/**
 * The layout of an OPN chunk up to the body: message header (8), channel id (4), asymmetric
 * security header (policy uri, sender certificate, receiver thumbprint: three length-prefixed
 * fields), sequence header (8).
 */
function parseOpnLayout(chunk: Buffer): { requestId: number; bodyStart: number } | null {
    if (messageType(chunk) !== "OPN") return null;
    let offset = 12;
    for (let i = 0; i < 3; i++) {
        const length = chunk.readInt32LE(offset);
        offset += 4;
        if (length > 0) offset += length;
    }
    offset += 8; // sequence header: sequence number, request id
    return { requestId: chunk.readUInt32LE(offset - 4), bodyStart: offset };
}

/** decode the body of an OPN chunk (type id + structure) with the generated class */
function decodeOpnBody<T>(chunk: Buffer, bodyStart: number, Constructor: new () => T): T {
    const stream = new BinaryStream(chunk.subarray(bodyStart));
    decodeExpandedNodeId(stream);
    const message = new Constructor();
    (message as unknown as { decode(stream: BinaryStream): void }).decode(stream);
    return message;
}

/** re-encode an OPN response, keeping the header and the security header of the original chunk */
function encodeOpnResponse(chunk: Buffer, bodyStart: number, response: OpenSecureChannelResponse): Buffer {
    const stream = BinaryStream.createGrowable(4096, 1 << 20);
    const encodingDefaultBinary = response.schema.encodingDefaultBinary;
    if (!encodingDefaultBinary) throw new Error("OpenSecureChannelResponse has no encodingDefaultBinary");
    encodeExpandedNodeId(encodingDefaultBinary, stream);
    response.encode(stream);
    const body = stream.buffer.subarray(0, stream.length);
    const head = Buffer.from(chunk.subarray(0, bodyStart));
    head.writeUInt32LE(head.length + body.length, 4);
    return Buffer.concat([head, body]);
}

interface EmulatedToken {
    channelId: number;
    tokenId: number;
    createdAt: Date;
    revisedLifetime: number;
}

interface ProxyState {
    currentToken: EmulatedToken | null;
    previousToken: EmulatedToken | null;
    renewedToken: EmulatedToken | null;
    issueCreatedAt: Date | null;
    requestTypes: Map<number, SecurityTokenRequestType>;
    fromClient: Buffer;
    fromServer: Buffer;
    close: () => void;
}

/** the ways a test can make the emulated server misbehave */
interface ProxyOptions {
    /** answer renewals with the new token id instead of the current one (default: the current id, the old .NET defect) */
    keepCurrentTokenId?: boolean;
    /** shift the creation date written into renewal answers, to simulate an implausible server date */
    createdAtOffsetMs?: number;
    /** write the creation date of the Issue into every renewal answer */
    freezeCreatedAt?: boolean;
    /** write the time of the answer as the creation date of every repeated token */
    refreshCreatedAt?: boolean;
    /** write the epoch as the response timestamp of every renewal answer (no usable timestamp) */
    omitResponseTimestamp?: boolean;
    /** shift the creation date and the response timestamp of renewal answers by the same offset:
     *  the clocks of the client and the server disagree, but the pair is consistent */
    serverClockOffsetMs?: number;
    /** grant a revisedLifetime of 0 on every answer, including the Issue */
    zeroLifetime?: boolean;
    /** forward MSG chunks without checking their token (default: check them like the old servers) */
    validateMsgTokens?: boolean;
    /** refuse messages secured with an expired token (default: true, like the old servers) */
    refuseExpired?: boolean;
}

function copyToken(token: { channelId: number; tokenId: number; createdAt: Date | null; revisedLifetime: number }): EmulatedToken {
    return {
        channelId: token.channelId,
        tokenId: token.tokenId,
        createdAt: token.createdAt ?? new Date(),
        revisedLifetime: token.revisedLifetime
    };
}

/**
 * A localhost TCP proxy that makes a node-opcua server answer renewals like the OPC Foundation
 * .NET Standard servers 1.5.375.x do (see the header of this file). LOCAL TEST FIXTURE: binds
 * 127.0.0.1 only, on an ephemeral port.
 */
class FakeDotnetRenewProxy {
    public stats = { issues: 0, renews: 0, answeredWithCurrentToken: 0, activations: 0, refusals: 0 };
    /** wall-clock time of the Issue request and of each renewal request, for timing assertions */
    public issueAt = 0;
    public renewAts: number[] = [];
    private server: net.Server | null = null;
    private sockets = new Set<net.Socket>();
    private serverPort: number;
    private options: ProxyOptions;

    constructor(serverPort: number, options: ProxyOptions = {}) {
        this.serverPort = serverPort;
        this.options = options;
    }

    public get port(): number {
        const address = this.server?.address();
        if (!address || typeof address === "string") throw new Error("proxy not started");
        return address.port;
    }

    public async start(): Promise<number> {
        this.server = net.createServer((clientSocket) => this.onConnection(clientSocket));
        await new Promise<void>((resolve, reject) => {
            this.server!.once("error", reject);
            // check-test-ports: dynamic-ok - asks the OS for a free port, then closes it
            this.server!.listen(0, "127.0.0.1", resolve);
        });
        return this.port;
    }

    public async stop(): Promise<void> {
        for (const socket of this.sockets) socket.destroy();
        this.sockets.clear();
        if (this.server) await new Promise<void>((resolve) => this.server!.close(() => resolve()));
        this.server = null;
    }

    private onConnection(clientSocket: net.Socket): void {
        this.sockets.add(clientSocket);
        const serverSocket = net.connect(this.serverPort, "127.0.0.1");
        this.sockets.add(serverSocket);
        const state: ProxyState = {
            currentToken: null,
            previousToken: null,
            renewedToken: null,
            issueCreatedAt: null,
            requestTypes: new Map(),
            fromClient: Buffer.alloc(0),
            fromServer: Buffer.alloc(0),
            close: () => {
                clientSocket.destroy();
                serverSocket.destroy();
            }
        };
        const closed = () => {
            this.sockets.delete(clientSocket);
            this.sockets.delete(serverSocket);
        };
        clientSocket.on("error", closed);
        serverSocket.on("error", closed);
        clientSocket.on("close", closed);
        serverSocket.on("close", closed);

        clientSocket.on("data", (data: Buffer) => {
            state.fromClient = Buffer.concat([state.fromClient, data]);
            let chunk = firstChunk(state.fromClient);
            while (chunk !== null) {
                state.fromClient = state.fromClient.subarray(chunk.length);
                if (!this.onClientChunk(state, chunk)) return; // refused: connection closed
                serverSocket.write(chunk);
                chunk = firstChunk(state.fromClient);
            }
        });
        serverSocket.on("data", (data: Buffer) => {
            state.fromServer = Buffer.concat([state.fromServer, data]);
            let chunk = firstChunk(state.fromServer);
            while (chunk !== null) {
                state.fromServer = state.fromServer.subarray(chunk.length);
                clientSocket.write(this.onServerChunk(state, chunk));
                chunk = firstChunk(state.fromServer);
            }
        });
    }

    /** a chunk from the client; returns false when the emulated server refuses it and closed the connection */
    private onClientChunk(state: ProxyState, chunk: Buffer): boolean {
        const type = messageType(chunk);
        if (type === "OPN") {
            const layout = parseOpnLayout(chunk)!;
            const request = decodeOpnBody(chunk, layout.bodyStart, OpenSecureChannelRequest);
            state.requestTypes.set(layout.requestId, request.requestType);
            if (request.requestType === ISSUE) this.issueAt = Date.now();
            if (request.requestType === RENEW) {
                this.stats.renews++;
                this.renewAts.push(Date.now());
            }
            return true;
        }
        if (type !== "MSG") return true; // HEL, ACK, CLO, ERR: forwarded unchanged
        if (this.options.validateMsgTokens === false) return true;
        // MSG: message header (8), channel id (4), token id (4)
        const tokenId = chunk.readUInt32LE(12);
        const now = Date.now();
        // ReadSymmetricMessage of the old servers: a message secured with the renewed token
        // activates it at once; then the renewed token is activated when the current one is
        // past 75% of its lifetime (ChannelToken.ActivationRequired)
        if (state.renewedToken && state.renewedToken.tokenId === tokenId) {
            this.activate(state, state.renewedToken);
        } else if (state.renewedToken && state.currentToken) {
            const age = now - state.currentToken.createdAt.getTime();
            if (age > ACTIVATION_PERIOD * state.currentToken.revisedLifetime) {
                this.activate(state, state.renewedToken);
            }
        }
        let token: EmulatedToken | null = null;
        if (state.currentToken && state.currentToken.tokenId === tokenId) token = state.currentToken;
        else if (state.previousToken && state.previousToken.tokenId === tokenId) token = state.previousToken;
        if (!token) {
            // unknown token: BadTcpSecureChannelUnknown, channel closed
            this.stats.refusals++;
            state.close();
            return false;
        }
        if (this.options.refuseExpired !== false && now - token.createdAt.getTime() > token.revisedLifetime) {
            // ChannelToken.Expired: BadTcpSecureChannelUnknown, channel closed
            this.stats.refusals++;
            state.close();
            return false;
        }
        return true;
    }

    private activate(state: ProxyState, token: EmulatedToken): void {
        state.previousToken = state.currentToken;
        state.currentToken = token;
        state.renewedToken = null;
        this.stats.activations++;
    }

    /** a chunk from the server: answer renews with the current token, like the old servers */
    private onServerChunk(state: ProxyState, chunk: Buffer): Buffer {
        const layout = parseOpnLayout(chunk);
        if (!layout) return chunk;
        const response = decodeOpnBody(chunk, layout.bodyStart, OpenSecureChannelResponse);
        const requestType = state.requestTypes.get(layout.requestId);
        const token = response.securityToken;
        if (requestType === ISSUE) {
            if (this.options.zeroLifetime) response.securityToken.revisedLifetime = 0;
            state.currentToken = copyToken(token);
            state.issueCreatedAt = state.currentToken.createdAt;
            state.previousToken = null;
            state.renewedToken = null;
            this.stats.issues++;
            return this.options.zeroLifetime ? encodeOpnResponse(chunk, layout.bodyStart, response) : chunk;
        }
        if (requestType !== RENEW) return chunk;
        // the real server answered with the new token: hide it
        state.renewedToken = copyToken(token);
        if (!state.currentToken) return chunk;
        let tokenId = state.currentToken.tokenId;
        let createdAt = state.currentToken.createdAt;
        if (this.options.keepCurrentTokenId === false) {
            // answer with the new token, but with a creation date chosen by the test
            tokenId = state.renewedToken.tokenId;
            createdAt = state.renewedToken.createdAt;
        } else {
            // the old servers answer with the current token
            this.stats.answeredWithCurrentToken++;
        }
        if (this.options.freezeCreatedAt && state.issueCreatedAt) createdAt = state.issueCreatedAt;
        if (this.options.createdAtOffsetMs) createdAt = new Date(createdAt.getTime() + this.options.createdAtOffsetMs);
        if (this.options.refreshCreatedAt) createdAt = new Date();
        if (this.options.serverClockOffsetMs) {
            // shift both dates of the pair by the same offset: the clocks disagree, the pair does not
            createdAt = new Date(createdAt.getTime() + this.options.serverClockOffsetMs);
            const responseTimestamp = response.responseHeader.timestamp;
            if (responseTimestamp) {
                response.responseHeader.timestamp = new Date(responseTimestamp.getTime() + this.options.serverClockOffsetMs);
            }
        }
        if (this.options.omitResponseTimestamp) response.responseHeader.timestamp = new Date(0);
        response.securityToken.tokenId = tokenId;
        response.securityToken.createdAt = createdAt;
        response.securityToken.revisedLifetime = state.currentToken.revisedLifetime;
        if (this.options.zeroLifetime) response.securityToken.revisedLifetime = 0;
        return encodeOpnResponse(chunk, layout.bodyStart, response);
    }
}

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** waits for `promise` and fails after `ms` when it does not settle; the guard timer is always cleared */
async function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const guard = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(message)), ms);
    });
    try {
        return await Promise.race([promise, guard]);
    } finally {
        if (timer) clearTimeout(timer);
    }
}

describe("issue 1422: a renewal answered with the current token (old .NET servers)", function (this: Mocha.Context) {
    this.timeout(60000);

    interface TestServer {
        tcpServer: net.Server;
        port: number;
        channels: ServerSecureChannelLayer[];
    }

    /** the real server: a ServerSecureChannelLayer on a TCP socket, answering reads */
    async function startTestServer(): Promise<TestServer> {
        const channels: ServerSecureChannelLayer[] = [];
        const tcpServer = net.createServer((socket) => {
            const channel = new ServerSecureChannelLayer({
                parent: null as unknown as ServerSecureChannelParent,
                timeout: 60000
            });
            channels.push(channel);
            channel.init(socket, () => {
                /* */
            });
            channel.on("message", (message) => {
                if (message.request.schema.name === "ReadRequest") {
                    const request = message.request as ReadRequest;
                    const response = new ReadResponse({
                        responseHeader: { requestHandle: request.requestHeader.requestHandle, serviceResult: StatusCodes.Good },
                        results: []
                    });
                    channel.send_response("MSG", response, message, () => {
                        /* */
                    });
                }
            });
        });
        // check-test-ports: dynamic-ok - asks the OS for a free port, then closes it
        await new Promise<void>((resolve) => tcpServer.listen(0, "127.0.0.1", resolve));
        return { tcpServer, port: (tcpServer.address() as net.AddressInfo).port, channels };
    }

    async function stopTestServer(server: TestServer): Promise<void> {
        for (const channel of server.channels) {
            await new Promise<void>((resolve) => {
                const timer = setTimeout(resolve, 2000);
                channel.close(() => {
                    clearTimeout(timer);
                    resolve();
                });
            });
            channel.dispose();
        }
        await new Promise<void>((resolve) => server.tcpServer.close(() => resolve()));
    }

    async function startProxy(port: number, options: ProxyOptions): Promise<FakeDotnetRenewProxy> {
        const proxy = new FakeDotnetRenewProxy(port, options);
        await proxy.start();
        return proxy;
    }

    async function connectClient(
        proxy: FakeDotnetRenewProxy,
        options?: { defaultSecureTokenLifetime?: number; tokenRenewalInterval?: number }
    ): Promise<ClientSecureChannelLayer> {
        const client = new ClientSecureChannelLayer({
            securityMode: MessageSecurityMode.None,
            securityPolicy: SecurityPolicy.None,
            defaultSecureTokenLifetime: options?.defaultSecureTokenLifetime ?? 3000,
            tokenRenewalInterval: options?.tokenRenewalInterval ?? 300,
            connectionStrategy: { maxRetry: 0 }
        });
        await promisify(client.create).call(client, `opc.tcp://127.0.0.1:${proxy.port}/UA/Sample`);
        return client;
    }

    async function closeClient(client: ClientSecureChannelLayer): Promise<void> {
        await new Promise<void>((resolve) => client.close(() => resolve()));
        client.dispose();
    }

    /** read traffic for `durationMs`; resolves with the number of successful and failed reads */
    async function readTraffic(channel: ClientSecureChannelLayer, durationMs: number): Promise<{ ok: number; failed: number }> {
        const start = Date.now();
        let ok = 0;
        let failed = 0;
        while (Date.now() - start < durationMs) {
            const success = await new Promise<boolean>((resolve) => {
                const request = new ReadRequest({
                    requestHeader: { timeoutHint: 1000 },
                    nodesToRead: [{ nodeId: "i=2258", attributeId: 13 }] // 13 = AttributeIds.Value
                });
                channel.performMessageTransaction(request, (err, response) => resolve(!err && !!response));
            });
            if (success) ok++;
            else failed++;
            await pause(100);
        }
        return { ok, failed };
    }

    it("keeps the channel alive and keeps renewing its token", async () => {
        const server = await startTestServer();
        const proxy = await startProxy(server.port, {});
        let client: ClientSecureChannelLayer | undefined;
        try {
            client = await connectClient(proxy);
            const channel = client;
            const tokens: number[] = [];
            channel.on("security_token_created", (token: { tokenId: number }) => tokens.push(token.tokenId));
            let closeError: Error | null = null;
            channel.on("close", (err?: Error | null) => {
                closeError = err ?? null;
            });

            // read traffic for 7 seconds: the channel must carry it across many renewals. The
            // window is deliberately wider than the 3 s token lifetime: the proxy activates the
            // hidden token when a read reaches it past 75% of the current lifetime, and if no read
            // arrives in that window the activation slips one renewal later, so the second new
            // token can show up near 5 s. 7 s keeps the assertion below stable on slow machines.
            const { ok: readsOk, failed: readsFailed } = await readTraffic(channel, 7000);

            // the emulation engaged: renewals happened and were answered with the current token
            proxy.stats.renews.should.be.greaterThanOrEqual(5);
            proxy.stats.answeredWithCurrentToken.should.be.greaterThanOrEqual(1);
            // the client kept renewing and installed new tokens as the server moved on
            // (at least two distinct tokens: before the fix, the first duplicate answer broke the
            // renewal loop and the client kept its first token forever)
            new Set(tokens).size.should.be.greaterThanOrEqual(2);
            // the channel carried the traffic across all of it, and is still open
            readsFailed.should.equal(0);
            readsOk.should.be.greaterThan(10);
            should.not.exist(closeError);
            proxy.stats.refusals.should.equal(0);
        } finally {
            if (client) await closeClient(client);
            await proxy.stop();
            await stopTestServer(server);
        }
    });

    it("bounds the renewal rate when the server sends an implausible creation date", async () => {
        // A server that stamps its tokens with a creation date hours in the past: the age
        // derived from the pair timestamp/createdAt is huge. Simulated here by shifting the
        // creation date of the renewal answers back by 3 hours (the response timestamp is not
        // shifted, so the pair itself is corrupted). The age must not drive the renewal
        // scheduling, or the client would renew at the minimum delay in a storm. The case where
        // the two clocks simply disagree is covered by the next test.
        const server = await startTestServer();
        const proxy = await startProxy(server.port, {
            keepCurrentTokenId: false,
            createdAtOffsetMs: -3 * 60 * 60 * 1000,
            validateMsgTokens: false
        });
        let client: ClientSecureChannelLayer | undefined;
        try {
            client = await connectClient(proxy);
            const channel = client;
            let closed = false;
            channel.on("close", () => {
                closed = true;
            });

            const { ok: readsOk, failed: readsFailed } = await readTraffic(channel, 5000);

            // renewals happened, at the pace of the 300 ms renewal interval (about 16 in 5 s),
            // not in a storm at the 50 ms floor (about 100 in 5 s)
            proxy.stats.renews.should.be.greaterThanOrEqual(5);
            proxy.stats.renews.should.be.lessThanOrEqual(25);
            readsFailed.should.equal(0);
            readsOk.should.be.greaterThan(10);
            closed.should.be.false();
        } finally {
            if (client) await closeClient(client);
            await proxy.stop();
            await stopTestServer(server);
        }
    });

    it("bounds the renewal rate when the server always sends the same old creation date", async () => {
        // A server that stamps every new token with the creation date of the Issue: the age
        // derived from it grows without bound, past the token lifetime. Capped by the monotonic
        // time since the previous OPN request, it must not cause a renewal storm either.
        const server = await startTestServer();
        const proxy = await startProxy(server.port, {
            keepCurrentTokenId: false,
            freezeCreatedAt: true,
            validateMsgTokens: false
        });
        let client: ClientSecureChannelLayer | undefined;
        try {
            client = await connectClient(proxy);
            const channel = client;
            let closed = false;
            channel.on("close", () => {
                closed = true;
            });

            const { ok: readsOk, failed: readsFailed } = await readTraffic(channel, 5000);

            proxy.stats.renews.should.be.greaterThanOrEqual(5);
            proxy.stats.renews.should.be.lessThanOrEqual(25);
            readsFailed.should.equal(0);
            readsOk.should.be.greaterThan(10);
            closed.should.be.false();
        } finally {
            if (client) await closeClient(client);
            await proxy.stop();
            await stopTestServer(server);
        }
    });

    it("closes the channel when the server never delivers a new token, past the token expiry", async () => {
        // A server that answers every renewal with the same token and never moves on: the client
        // keeps its token and retries, but the retries must stop when the token expires. The
        // channel is then closed, so that the client can reconnect, instead of retrying forever.
        // No read traffic here, and the emulated server tolerates expired tokens
        // (refuseExpired: false): only the client's own expiry check can close the channel.
        const server = await startTestServer();
        const proxy = await startProxy(server.port, { refuseExpired: false });
        let client: ClientSecureChannelLayer | undefined;
        try {
            client = await connectClient(proxy);
            const channel = client;
            const startedAt = Date.now();
            let closed = false;
            const closedPromise = new Promise<void>((resolve) => {
                channel.on("close", () => {
                    closed = true;
                    resolve();
                });
            });
            // fail the test rather than hang, if the channel is never closed
            await withTimeout(closedPromise, 10000, "the channel was not closed");
            const elapsed = Date.now() - startedAt;

            // the channel was closed around the expiry of the 3 s token, not before
            closed.should.be.true();
            elapsed.should.be.greaterThanOrEqual(2000);
            elapsed.should.be.lessThanOrEqual(6000);
            channel.isValid().should.be.false();
            // the retries were bounded: about 10 at the 300 ms renewal interval, not 19 per second
            proxy.stats.renews.should.be.greaterThanOrEqual(3);
            proxy.stats.renews.should.be.lessThanOrEqual(15);
            proxy.stats.answeredWithCurrentToken.should.be.greaterThanOrEqual(3);
            // the emulated server never refused anything: the client closed the channel itself
            proxy.stats.refusals.should.equal(0);
        } finally {
            if (client) await closeClient(client);
            await proxy.stop();
            await stopTestServer(server);
        }
    });

    it("keeps the renewal rate bounded when the clocks of the client and the server disagree", async () => {
        // The server dates are shifted by -3 hours as a pair (creation date and response
        // timestamp together): the clocks disagree, but the age derived from the pair is
        // unchanged. This is what a jump of the client wall clock looks like to any code that
        // mixes the two clocks; the scheduling must not notice it at all.
        const server = await startTestServer();
        const proxy = await startProxy(server.port, {
            keepCurrentTokenId: false,
            serverClockOffsetMs: -3 * 60 * 60 * 1000,
            validateMsgTokens: false
        });
        let client: ClientSecureChannelLayer | undefined;
        try {
            client = await connectClient(proxy);
            const channel = client;
            let closed = false;
            channel.on("close", () => {
                closed = true;
            });

            const { ok: readsOk, failed: readsFailed } = await readTraffic(channel, 5000);

            proxy.stats.renews.should.be.greaterThanOrEqual(5);
            proxy.stats.renews.should.be.lessThanOrEqual(25);
            readsFailed.should.equal(0);
            readsOk.should.be.greaterThan(10);
            closed.should.be.false();
        } finally {
            if (client) await closeClient(client);
            await proxy.stop();
            await stopTestServer(server);
        }
    });

    it("schedules the retry before the token expiry when tokenRenewalInterval is larger than the time left", async () => {
        // A tokenRenewalInterval larger than the time left must not push the retry past the
        // expiry of the token: the delay is capped at the time left.
        const server = await startTestServer();
        const proxy = await startProxy(server.port, { refuseExpired: false });
        let client: ClientSecureChannelLayer | undefined;
        try {
            client = await connectClient(proxy, { defaultSecureTokenLifetime: 4000, tokenRenewalInterval: 2800 });
            const channel = client;
            const closedPromise = new Promise<void>((resolve) => {
                channel.on("close", () => resolve());
            });
            await withTimeout(closedPromise, 10000, "the channel was not closed");
            const elapsed = Date.now() - proxy.issueAt;

            // the channel was closed around the expiry of the 4 s token, not long after it
            elapsed.should.be.greaterThanOrEqual(3500);
            elapsed.should.be.lessThanOrEqual(5000);
            // and no renewal request was sent after that expiry (250 ms of timer slop allowed)
            proxy.stats.renews.should.be.greaterThanOrEqual(2);
            const lastRenewAt = Math.max(...proxy.renewAts);
            (lastRenewAt - proxy.issueAt).should.be.lessThanOrEqual(4000 + 250);
            proxy.stats.renews.should.be.lessThanOrEqual(10);
        } finally {
            if (client) await closeClient(client);
            await proxy.stop();
            await stopTestServer(server);
        }
    });

    it("bounds the retry rate when tokenRenewalInterval is tiny", async () => {
        // A tiny tokenRenewalInterval is a test hook, not a retry policy: the retries of a
        // repeated token stay bounded by the fixed minimum retry delay (near the expiry the 75%
        // cap of the watchdog goes below it and the retries accelerate towards the expiry,
        // which is bounded and intended).
        const server = await startTestServer();
        const proxy = await startProxy(server.port, { refuseExpired: false });
        let client: ClientSecureChannelLayer | undefined;
        try {
            client = await connectClient(proxy, { defaultSecureTokenLifetime: 3000, tokenRenewalInterval: 10 });
            const channel = client;
            const closedPromise = new Promise<void>((resolve) => {
                channel.on("close", () => resolve());
            });
            await withTimeout(closedPromise, 10000, "the channel was not closed");
            const elapsed = Date.now() - proxy.issueAt;

            elapsed.should.be.greaterThanOrEqual(2500);
            elapsed.should.be.lessThanOrEqual(5000);
            // a handful of retries at the fixed 1 s minimum delay (faster near the expiry, where
            // the 75% cap takes over), not ~80 per second
            proxy.stats.renews.should.be.greaterThanOrEqual(3);
            proxy.stats.renews.should.be.lessThanOrEqual(10);
        } finally {
            if (client) await closeClient(client);
            await proxy.stop();
            await stopTestServer(server);
        }
    });

    it("closes around the real expiry when the server refreshes the creation date of the repeated token", async () => {
        // The server answers every renewal with the same token but stamps it with the time of
        // the answer: the pair timestamp/createdAt reads as fresh forever. The monotonic end of
        // the TokenStack entry must still stop the retries at the real expiry of the token.
        const server = await startTestServer();
        const proxy = await startProxy(server.port, { refreshCreatedAt: true, refuseExpired: false });
        let client: ClientSecureChannelLayer | undefined;
        try {
            client = await connectClient(proxy);
            const channel = client;
            const closedPromise = new Promise<void>((resolve) => {
                channel.on("close", () => resolve());
            });
            await withTimeout(closedPromise, 10000, "the channel was not closed");
            const elapsed = Date.now() - proxy.issueAt;

            elapsed.should.be.greaterThanOrEqual(2500);
            elapsed.should.be.lessThanOrEqual(5000);
            proxy.stats.renews.should.be.lessThanOrEqual(10);
            // the emulated server never refused anything: the client closed the channel itself
            proxy.stats.refusals.should.equal(0);
        } finally {
            if (client) await closeClient(client);
            await proxy.stop();
            await stopTestServer(server);
        }
    });

    it("closes around the real expiry when the response carries no usable timestamp", async () => {
        // The renewal answers carry the epoch as their response timestamp: the pair cannot be
        // used, and the monotonic end of the TokenStack entry must still stop the retries at
        // the real expiry of the token.
        const server = await startTestServer();
        const proxy = await startProxy(server.port, { omitResponseTimestamp: true, refuseExpired: false });
        let client: ClientSecureChannelLayer | undefined;
        try {
            client = await connectClient(proxy);
            const channel = client;
            const closedPromise = new Promise<void>((resolve) => {
                channel.on("close", () => resolve());
            });
            await withTimeout(closedPromise, 10000, "the channel was not closed");
            const elapsed = Date.now() - proxy.issueAt;

            elapsed.should.be.greaterThanOrEqual(2500);
            elapsed.should.be.lessThanOrEqual(5000);
            proxy.stats.renews.should.be.lessThanOrEqual(10);
            // the emulated server never refused anything: the client closed the channel itself
            proxy.stats.refusals.should.equal(0);
        } finally {
            if (client) await closeClient(client);
            await proxy.stop();
            await stopTestServer(server);
        }
    });

    it("keeps the renewal rate at the 50 ms floor when the server grants a zero lifetime", async () => {
        // A server that grants revisedLifetime = 0 on every answer, including the Issue: the
        // time left is always 0, and the renewal rate must stay at the absolute 50 ms floor of
        // the watchdog, not below it (the 75% cap of a 20 ms lifetime would give 15 ms).
        const server = await startTestServer();
        const proxy = await startProxy(server.port, {
            keepCurrentTokenId: false,
            zeroLifetime: true,
            validateMsgTokens: false
        });
        let client: ClientSecureChannelLayer | undefined;
        try {
            client = await connectClient(proxy);
            const channel = client;
            let closed = false;
            channel.on("close", () => {
                closed = true;
            });

            const start = Date.now();
            await pause(3000);
            const elapsed = Date.now() - start;

            // about 20/s at the 50 ms floor, not ~60/s at the 15 ms cap
            proxy.stats.renews.should.be.greaterThanOrEqual(10);
            (proxy.stats.renews / (elapsed / 1000)).should.be.lessThanOrEqual(25);
            closed.should.be.false();
        } finally {
            if (client) await closeClient(client);
            await proxy.stop();
            await stopTestServer(server);
        }
    });
});

/**
 * The control case in a secured mode. A proxy cannot emulate the duplicate-token answer of the
 * old servers here: in SignAndEncrypt the OPN answers are encrypted to the public key of the
 * client and signed by the server, so a man in the middle cannot rewrite them (the client
 * verifies the signer, see test 38). The duplicate-token guard runs before any key derivation,
 * so its behavior does not depend on the security mode; what this test checks is that the new
 * renewal scheduling keeps a SignAndEncrypt channel renewing its token and carrying messages.
 */
describe("issue 1422: secured mode control (SignAndEncrypt)", function (this: Mocha.Suite) {
    this.timeout(60000);

    const tokenLifetime = 1000;
    const securityPolicy = SecurityPolicy.Basic256Sha256;

    interface Identity {
        privateKey: PrivateKey;
        certificate: Certificate;
    }

    async function makeCertificate(privateKey: Awaited<ReturnType<typeof generatePrivateKey>>, name: string): Promise<Certificate> {
        const { cert } = await createSelfSignedCertificate({
            privateKey,
            subject: `CN=issue-1422-test-${name}`,
            applicationUri: `urn:issue-1422-test-${name}`,
            purpose: CertificatePurpose.ForApplication
        });
        return convertPEMtoDER(cert);
    }

    const certificateManager = new OPCUACertificateManager({
        automaticallyAcceptUnknownCertificate: true,
        rootFolder: scratch("certificates", "issue-1422")
    });
    const savedMinimumLifetime = ServerSecureChannelLayer.g_MinimumSecureTokenLifetime;

    let client: Identity;
    let server: Identity;

    before(async () => {
        certificateManager.referenceCounter++;
        await certificateManager.initialize();
        ServerSecureChannelLayer.g_MinimumSecureTokenLifetime = tokenLifetime / 2;

        const clientKey = await generatePrivateKey(2048 as never);
        client = {
            privateKey: makePrivateKeyFromPem((await privateKeyToPEM(clientKey)).privPem),
            certificate: await makeCertificate(clientKey, "client")
        };
        const serverKey = await generatePrivateKey(2048 as never);
        server = {
            privateKey: makePrivateKeyFromPem((await privateKeyToPEM(serverKey)).privPem),
            certificate: await makeCertificate(serverKey, "server")
        };
    });
    after(() => {
        ServerSecureChannelLayer.g_MinimumSecureTokenLifetime = savedMinimumLifetime;
        certificateManager.referenceCounter--;
        certificateManager.dispose();
    });

    let transportPair: TransportPairDirect;
    beforeEach((done) => {
        transportPair = new TransportPairDirect();
        transportPair.initialize(done);
    });
    afterEach((done) => {
        transportPair.shutdown(done);
    });

    it("renews the security token repeatedly and keeps carrying messages", async () => {
        const parentS: ServerSecureChannelParent = {
            certificateManager,
            getCertificate: () => server.certificate,
            getCertificateChain: () => [server.certificate],
            getEndpointDescription: () => new EndpointDescription({}),
            getKeyOperations: () => keyOperationsFromPrivateKey(server.privateKey)
        };
        const serverChannel = new ServerSecureChannelLayer({
            defaultSecureTokenLifetime: tokenLifetime,
            objectFactory: undefined,
            parent: parentS,
            timeout: 0
        });
        serverChannel.getCertificate = () => server.certificate;
        serverChannel.getCertificateChain = () => [server.certificate];
        // answer reads, to check that messages still flow after the renewals
        serverChannel.on("message", (message) => {
            if (message.request.schema.name === "ReadRequest") {
                const request = message.request as ReadRequest;
                const response = new ReadResponse({
                    responseHeader: { requestHandle: request.requestHeader.requestHandle, serviceResult: StatusCodes.Good },
                    results: []
                });
                serverChannel.send_response("MSG", response, message, () => {
                    /* */
                });
            }
        });

        const parentC: ClientSecureChannelParent = {
            getCertificate: () => client.certificate,
            getCertificateChain: () => [client.certificate],
            getPrivateKey: () => client.privateKey
        };
        const clientChannel = new ClientSecureChannelLayer({
            connectionStrategy: { maxDelay: 100, maxRetry: 0 },
            defaultSecureTokenLifetime: tokenLifetime,
            tokenRenewalInterval: 200,
            defaultTransactionTimeout: 5000,
            parent: parentC,
            securityMode: MessageSecurityMode.SignAndEncrypt,
            securityPolicy,
            serverCertificate: server.certificate,
            transportTimeout: 0,
            transportSettings: { maxChunkCount: 1000, maxMessageSize: 0, receiveBufferSize: 0, sendBufferSize: 0 }
        });

        try {
            await serverChannel.certificateManager.trustCertificate(client.certificate);
            serverChannel.init(transportPair.server, () => {
                /* */
            });
            const err = await new Promise<Error | undefined>((resolve) => {
                clientChannel.create("fake://foobar:123", (e?: Error) => resolve(e));
            });
            should(err).be.undefined();

            const renewedTokens: number[] = [];
            clientChannel.on("security_token_renewed", (token: ChannelSecurityToken) => renewedTokens.push(token.tokenId));
            let closed = false;
            clientChannel.on("close", () => {
                closed = true;
            });

            // let the channel live through several token lifetimes
            await pause(4000);

            // messages still flow after all these renewals
            const readOk = await new Promise<boolean>((resolve) => {
                const request = new ReadRequest({
                    requestHeader: { timeoutHint: 2000 },
                    nodesToRead: [{ nodeId: "i=2258", attributeId: 13 }] // 13 = AttributeIds.Value
                });
                clientChannel.performMessageTransaction(request, (e, r) => resolve(!e && !!r));
            });
            readOk.should.be.true();

            // the token was renewed over and over, each time with a new token
            renewedTokens.length.should.be.greaterThanOrEqual(2);
            new Set(renewedTokens).size.should.be.greaterThanOrEqual(2);
            closed.should.be.false();
        } finally {
            await new Promise<void>((resolve) => clientChannel.close(() => resolve()));
            clientChannel.dispose();
            await new Promise<void>((resolve) => serverChannel.close(() => resolve()));
            serverChannel.dispose();
        }
    });
});

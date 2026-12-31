// An idle session must stay alive when its keep-alive request is the one that finds the security
// token expired (follow-up of github issue 1394).
//
// The client refuses this request itself, and renews the token. The refusal is not an answer of the
// server: the next keep-alive must come soon after the renewal, before the server ends the session.
import os from "node:os";
import path from "node:path";
import {
    type ClientSecureChannelLayer,
    type ClientSession,
    MessageSecurityMode,
    OPCUACertificateManager,
    OPCUAClient,
    OPCUAServer,
    SecurityPolicy
} from "node-opcua";
import { describeWithLeakDetector as describe } from "node-opcua-leak-detector";
import "should";
import sinon from "sinon";
import { createServerCertificateManager } from "../test_helpers/createServerCertificateManager.js";

const port = 5921;

const tokenLifetime = 60 * 1000;
const sessionTimeout = 3000;

// _secureChannel is public on the client implementation but not on the OPCUAClient interface
interface ClientWithSecureChannel extends OPCUAClient {
    _secureChannel: ClientSecureChannelLayer | null;
}

const pause = (duration: number) => new Promise<void>((resolve) => setTimeout(resolve, duration));

describe("Keep-alive of an idle session whose security token has expired", function (this: Mocha.Suite) {
    this.timeout(60 * 1000);

    let server: OPCUAServer;
    before(async () => {
        server = new OPCUAServer({ port, serverCertificateManager: await createServerCertificateManager(port) });
        await server.start();
    });
    after(async () => {
        await server.shutdown();
    });
    afterEach(() => {
        sinon.restore();
    });

    /** the monotonic clock jumps, but no timer fires: what a process sees when it runs again */
    function expireToken() {
        const now = performance.now.bind(performance);
        sinon.stub(performance, "now").callsFake(() => now() + tokenLifetime * 2);
    }

    for (const securityMode of [MessageSecurityMode.Sign, MessageSecurityMode.SignAndEncrypt]) {
        it(`keeps the same session on the server (${MessageSecurityMode[securityMode]})`, async () => {
            const clientCertificateManager = new OPCUACertificateManager({
                automaticallyAcceptUnknownCertificate: true,
                rootFolder: path.join(os.tmpdir(), "node-opcua-tmp", `client${port}`)
            });
            await clientCertificateManager.initialize();
            const client = OPCUAClient.create({
                clientCertificateManager,
                defaultSecureTokenLifetime: tokenLifetime,
                endpointMustExist: false,
                keepSessionAlive: true,
                requestedSessionTimeout: sessionTimeout,
                securityMode,
                securityPolicy: SecurityPolicy.Basic256Sha256
            });
            const closedSessions: string[] = [];
            const onSessionClosed = (session: { nodeId: { toString(): string } }) => {
                closedSessions.push(session.nodeId.toString());
            };
            let session: ClientSession | undefined;
            try {
                await client.connect(`opc.tcp://localhost:${port}`);
                session = await client.createSession();
                session.timeout.should.eql(sessionTimeout);
                const sessionId = session.sessionId.toString();
                server.on("session_closed", onSessionClosed);

                let renewals = 0;
                let reconnections = 0;
                let failures = 0;
                let keepAlives = 0;
                (client as ClientWithSecureChannel)._secureChannel?.on("security_token_renewed", () => renewals++);
                client.on("start_reconnection", () => reconnections++);
                session.on("keepalive_failure", () => failures++);
                session.on("keepalive", () => keepAlives++);

                // the session is idle: the next request is the keep-alive
                expireToken();
                await pause(sessionTimeout * 2);

                closedSessions.should.eql([], "the server must keep the session");
                renewals.should.eql(1);
                reconnections.should.eql(0);
                failures.should.eql(0, "a request refused by the client is not a failure of the server");
                keepAlives.should.be.greaterThan(1);
                session.sessionId.toString().should.eql(sessionId);
            } finally {
                server.removeListener("session_closed", onSessionClosed);
                await session?.close();
                await client.disconnect();
            }
        });
    }
});

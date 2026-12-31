import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
    ClientReverseConnect,
    ClientTCP_transport,
    get_empty_nodeset_filename,
    MessageSecurityMode,
    OPCUACertificateManager,
    OPCUAClient,
    OPCUAClientBase,
    type OPCUAClientOptions,
    OPCUAServer,
    SecurityPolicy,
    StatusCodes
} from "node-opcua";
import { readCertificateChain } from "node-opcua-crypto";
import { messageLogger } from "node-opcua-debug";
import { describeWithLeakDetector as describe } from "node-opcua-leak-detector";
import should from "should";

const port = 5922;

interface Identity {
    applicationUri: string;
    certificateManager: OPCUACertificateManager;
    certificateFile: string;
    certificate: Buffer;
}

type ClientError = Error & { statusCode?: unknown };

const wait = (duration: number) => new Promise<void>((resolve) => setTimeout(resolve, duration));

/** the names *.test do not exist: this transport dials the local computer in their place */
const transportFactory = {
    create(settings?: ConstructorParameters<typeof ClientTCP_transport>[0]) {
        const transport = new ClientTCP_transport(settings);
        const connect = transport.connect.bind(transport);
        transport.connect = (endpointUrl, callback) => connect(endpointUrl.replace(/plc-[a-z]\.test/, "127.0.0.1"), callback);
        return transport;
    }
};

describe("end-to-end: server certificate and host name of the endpoint URL", function (this: Mocha.Suite) {
    this.timeout(60000);

    let folder: string;
    let plcA: Identity;
    let plcB: Identity;
    let hmi: Identity;
    let server: OPCUAServer | undefined;
    let warnings: string[] = [];
    const onWarning = (...args: unknown[]) => {
        warnings.push(String(args[0]));
    };
    const count = (code: string) => warnings.filter((message) => message.includes(code)).length;

    async function makeIdentity(name: string, dns: string): Promise<Identity> {
        const certificateManager = new OPCUACertificateManager({
            rootFolder: path.join(folder, name),
            automaticallyAcceptUnknownCertificate: false
        });
        await certificateManager.initialize();
        const certificateFile = path.join(folder, `${name}.pem`);
        const applicationUri = `urn:${name}`;
        await certificateManager.createSelfSignedCertificate({
            applicationUri,
            dns: [dns],
            outputFile: certificateFile,
            subject: `/CN=${name}`,
            startDate: new Date(Date.now() - 24 * 3600 * 1000),
            validity: 10
        });
        return { applicationUri, certificateManager, certificateFile, certificate: readCertificateChain(certificateFile)[0] };
    }

    async function startServer(identity: Identity, reverseUrl?: string) {
        server = new OPCUAServer({
            port,
            serverCertificateManager: identity.certificateManager,
            certificateFile: identity.certificateFile,
            privateKeyFile: identity.certificateManager.privateKey,
            serverInfo: { applicationUri: identity.applicationUri },
            nodeset_filename: get_empty_nodeset_filename(),
            securityModes: [MessageSecurityMode.SignAndEncrypt],
            securityPolicies: [SecurityPolicy.Basic256Sha256],
            ...(reverseUrl ? { reverseConnect: { connections: [{ endpointUrl: reverseUrl }], reconnectDelay: 200 } } : {})
        });
        await server.start();
    }

    async function stopServer() {
        const running = server;
        server = undefined;
        await running?.shutdown(0);
        running?.dispose();
    }

    function makeClient(options: OPCUAClientOptions = {}) {
        return OPCUAClient.create({
            applicationUri: hmi.applicationUri,
            clientCertificateManager: hmi.certificateManager,
            certificateFile: hmi.certificateFile,
            privateKeyFile: hmi.certificateManager.privateKey,
            connectionStrategy: { maxRetry: 1, initialDelay: 50, maxDelay: 100 },
            endpointMustExist: false,
            securityMode: MessageSecurityMode.SignAndEncrypt,
            securityPolicy: SecurityPolicy.Basic256Sha256,
            discoveryUrl: `opc.tcp://127.0.0.1:${port}`,
            transportFactory,
            ...options
        });
    }

    async function errorOf(action: Promise<unknown>): Promise<ClientError | null> {
        try {
            await action;
            return null;
        } catch (err) {
            return err as ClientError;
        }
    }

    function shouldBeRefused(err: ClientError | null) {
        should(err).be.an.Error();
        should(err?.statusCode).eql(StatusCodes.BadCertificateHostNameInvalid);
        should(err?.message).not.match(/rejected by server/);
    }

    before(async () => {
        folder = fs.mkdtempSync(path.join(os.tmpdir(), "e2e-host-name-"));
        plcA = await makeIdentity("plc-a", "plc-a.test");
        plcB = await makeIdentity("plc-b", "plc-b.test");
        hmi = await makeIdentity("hmi", "hmi.test");
        for (const plc of [plcA, plcB]) {
            await plc.certificateManager.trustCertificate(hmi.certificate);
            await hmi.certificateManager.trustCertificate(plc.certificate);
        }
        messageLogger.on("warningMessage", onWarning);
    });
    after(() => {
        messageLogger.removeListener("warningMessage", onWarning);
        for (const identity of [plcA, plcB, hmi]) {
            identity.certificateManager.dispose();
        }
        fs.rmSync(folder, { recursive: true, force: true });
    });
    beforeEach(() => {
        warnings = [];
    });
    afterEach(stopServer);

    // the server has the certificate of plc-b.test
    const urlA = `opc.tcp://plc-a.test:${port}`;
    const urlB = `opc.tcp://plc-b.test:${port}`;

    it("HNE-1 by default, the client connects and warns one time", async () => {
        await startServer(plcB);
        for (let i = 0; i < 2; i++) {
            const client = makeClient();
            await client.connect(urlA);
            const session = await client.createSession();
            await session.close();
            await client.disconnect();
        }
        should(count("NODE-OPCUA-W44")).eql(1);
    });

    it("HNE-2 no warning when the certificate contains the host, for a loopback host, or with ignore", async () => {
        await startServer(plcB);
        for (const [url, serverCertificateHostNameMismatch] of [
            [urlB, "refuse"],
            [`opc.tcp://localhost:${port}`, "refuse"],
            [`opc.tcp://127.0.0.1:${port}`, "warn"],
            // a host that no other test uses: a warning would not be a repetition
            [`opc.tcp://plc-i.test:${port}`, "ignore"]
        ] as const) {
            const client = makeClient({ serverCertificateHostNameMismatch });
            await client.connect(url);
            await client.disconnect();
        }
        should(count("NODE-OPCUA-W44")).eql(0);
    });

    it("HNE-3 refuse: connect() fails, and the same client can connect to the right host", async () => {
        await startServer(plcB);
        const client = makeClient({ serverCertificateHostNameMismatch: "refuse" });
        shouldBeRefused(await errorOf(client.connect(urlA)));
        should(client.serverCertificate).eql(undefined);
        should(count("NODE-OPCUA-W25")).eql(0);

        await client.connect(urlB);
        await client.disconnect();
    });

    it("HNE-4 refuse: a certificate given with the options is compared", async () => {
        await startServer(plcB);
        for (const serverCertificate of [plcB.certificate, [plcB.certificate]]) {
            const options = { serverCertificate, serverCertificateHostNameMismatch: "refuse" as const };
            const client = makeClient(options);
            shouldBeRefused(await errorOf(client.connect(urlA)));
            await client.disconnect();

            const client2 = makeClient(options);
            await client2.connect(urlB);
            await client2.disconnect();
        }
    });

    it("HNE-5 refuse: a certificate kept from an earlier connection is compared", async () => {
        await startServer(plcB);
        const client = makeClient({ serverCertificateHostNameMismatch: "refuse" });
        await client.connect(urlB);
        await client.disconnect();
        shouldBeRefused(await errorOf(client.connect(urlA)));
        await client.disconnect();
    });

    it("HNE-6 refuse: a reverse connection is compared with the expected endpoint URL", async () => {
        const reverseConnect = new ClientReverseConnect("opc.tcp://127.0.0.1:0");
        await reverseConnect.start();
        try {
            await startServer(plcB, `opc.tcp://127.0.0.1:${reverseConnect.listeningPort}`);
            const options = { serverCertificate: plcB.certificate, serverCertificateHostNameMismatch: "refuse" as const };

            const client = makeClient(options);
            shouldBeRefused(await errorOf(client.connectReverse(reverseConnect, { endpointUrl: urlA })));
            await client.disconnect();

            // without an expected URL there is nothing to compare
            const client2 = makeClient(options);
            await client2.connectReverse(reverseConnect, { serverUri: plcB.applicationUri });
            await client2.disconnect();
            should(count("NODE-OPCUA-W44")).eql(0);
        } finally {
            await stopServer();
            await reverseConnect.stop();
        }
    });

    it("HNE-11 nothing is compared with SecurityMode None", async () => {
        await startServer(plcB);
        const client = makeClient({
            securityMode: MessageSecurityMode.None,
            securityPolicy: SecurityPolicy.None,
            serverCertificate: plcB.certificate,
            serverCertificateHostNameMismatch: "refuse"
        });
        await client.connect(urlA);
        await client.disconnect();
        should(count("NODE-OPCUA-W44")).eql(0);
    });

    describe("reconnection", () => {
        const { retryDelay } = OPCUAClientBase;
        before(() => {
            OPCUAClientBase.retryDelay = 500;
        });
        after(() => {
            OPCUAClientBase.retryDelay = retryDelay;
        });

        /** a connected client; the server restarts with the certificate of plc-b */
        async function reconnectWithAnotherCertificate(options: OPCUAClientOptions) {
            await startServer(plcA);
            const client = makeClient({ connectionStrategy: { maxRetry: -1, initialDelay: 50, maxDelay: 100 }, ...options });
            const failures: ClientError[] = [];
            client.on("reconnection_attempt_has_failed", (err) => failures.push(err as ClientError));
            await client.connect(urlA);
            await client.createSession();
            await stopServer();
            await startServer(plcB);
            const refusals = () => failures.filter((err) => /HostNameInvalid|Untrusted/.test(err.message));
            for (let i = 0; i < 400 && refusals().length === 0; i++) {
                await wait(25);
            }
            should(refusals().length).be.greaterThan(0);
            return { client, refusals };
        }

        it("HNE-7 refuse: the client keeps its certificate, and reconnects when the server certificate contains the host again", async () => {
            const { client, refusals } = await reconnectWithAnotherCertificate({ serverCertificateHostNameMismatch: "refuse" });
            should(refusals()[0].statusCode).eql(StatusCodes.BadCertificateHostNameInvalid);
            should(Buffer.compare(client.serverCertificate as Buffer, plcA.certificate)).eql(0);

            const reestablished = new Promise<void>((resolve) => client.once("connection_reestablished", () => resolve()));
            await stopServer();
            await startServer(plcA);
            await reestablished;
            await client.disconnect();
        });

        it("HNE-8 the client waits between two attempts (host name)", async () => {
            const { client, refusals } = await reconnectWithAnotherCertificate({ serverCertificateHostNameMismatch: "refuse" });
            await wait(2000);
            should(refusals().length).be.within(2, 10);
            await client.disconnect();
        });

        it("HNE-9 the client waits between two attempts (certificate that is not trusted)", async () => {
            await hmi.certificateManager.rejectCertificate(plcB.certificate);
            try {
                const { client, refusals } = await reconnectWithAnotherCertificate({});
                await wait(2000);
                should(refusals().length).be.within(2, 10);
                await client.disconnect();
            } finally {
                await hmi.certificateManager.trustCertificate(plcB.certificate);
            }
        });

        it("HNE-10 disconnect() ends the wait, and the client can connect again", async () => {
            const { client } = await reconnectWithAnotherCertificate({ serverCertificateHostNameMismatch: "refuse" });
            const events: string[] = [];
            client.on("reconnection_canceled", () => events.push("reconnection_canceled"));
            client.on("close", () => events.push("close"));
            await wait(50); // in the delay
            await client.disconnect();
            should(events).containEql("reconnection_canceled");

            await stopServer();
            await startServer(plcA);
            events.length = 0;
            await client.connect(urlA);
            await wait(1000); // longer than the delay
            should(events).eql([]);
            const session = await client.createSession();
            await session.close();
            await client.disconnect();
        });

        it("HNE-12 disconnect() in the event reconnection_attempt_has_failed leaves no attempt behind", async () => {
            await startServer(plcA);
            const client = makeClient({
                connectionStrategy: { maxRetry: -1, initialDelay: 50, maxDelay: 100 },
                serverCertificateHostNameMismatch: "refuse"
            });
            // no session: disconnect() completes in the event
            const disconnected = new Promise<void>((resolve) => {
                const onFailure = (err: Error) => {
                    if (/HostNameInvalid/.test(err.message)) {
                        client.removeListener("reconnection_attempt_has_failed", onFailure);
                        client.disconnect(() => resolve());
                    }
                };
                client.on("reconnection_attempt_has_failed", onFailure);
            });
            await client.connect(urlA);
            await stopServer();
            await startServer(plcB);
            await disconnected;

            await stopServer();
            await startServer(plcA);
            await client.connect(urlA);
            const events: string[] = [];
            client.on("close", () => events.push("close"));
            await wait(1000); // longer than the delay
            should(events).eql([]);
            const session = await client.createSession();
            await session.close();
            await client.disconnect();
        });
    });
});

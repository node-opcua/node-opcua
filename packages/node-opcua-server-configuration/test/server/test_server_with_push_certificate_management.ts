import fs from "node:fs";
import os, { hostname } from "node:os";
import path from "node:path";
import { types } from "node:util";
import chalk from "chalk";
import { makeRoles, type UAVariable } from "node-opcua-address-space";
import { CertificateManager, OPCUACertificateManager } from "node-opcua-certificate-manager";
import { type ClientSession, makeApplicationUrn, OPCUAClient, type UserIdentityInfoUserName } from "node-opcua-client";
import { VariableIds } from "node-opcua-constants";
import {
    type Certificate,
    CertificatePurpose,
    certificateMatchesPrivateKey,
    convertPEMtoDER,
    createSelfSignedCertificate,
    exploreCertificate,
    exploreCertificateSigningRequest,
    generatePrivateKey,
    makePrivateKeyThumbPrint,
    makeSHA1Thumbprint,
    type PrivateKey,
    privateKeyToPEM,
    readCertificateChain,
    readPrivateKey,
    split_der,
    toPem,
    toPem2
} from "node-opcua-crypto";
import { AttributeIds } from "node-opcua-data-model";
import { type DataValue, TimestampsToReturn } from "node-opcua-data-value";
import { checkDebugFlag, make_debugLog, make_errorLog } from "node-opcua-debug";
import { describeWithLeakDetector as describe } from "node-opcua-leak-detector";
import { NodeId } from "node-opcua-nodeid";
import { nodesets } from "node-opcua-nodesets";
import { MessageSecurityMode, SecurityPolicy } from "node-opcua-secure-channel";
import "node-opcua-security-ecc";
import { OPCUAServer, type OPCUAServerOptions } from "node-opcua-server";
import { UserTokenType } from "node-opcua-types";
import { randomBytes } from "node-opcua-utils";
import should from "should";
import {
    ClientPushCertificateManagement,
    eccCertificateTypes,
    GLOBAL_CERTIFICATE_MANAGEMENT_PROFILE_URI,
    installPushCertificateManagementOnServer
} from "../../dist/index.js";
import {
    _getFakeAuthorityCertificate,
    initializeHelpers,
    produceCertificate,
    produceCertificateAndPrivateKey
} from "../helpers/fake_certificate_authority.js";
import { short_certificate_info_toString } from "../helpers/short_certificate_info.js";

const { readFile } = fs.promises;

const port = 20101;

const doDebug = checkDebugFlag("ServerConfiguration");
const debugLog = make_debugLog("ServerConfiguration");
const errorLog = make_errorLog("ServerConfiguration");

describe("Testing server configured with push certificate management", function (this: Mocha.Suite) {
    this.timeout(Math.max(this.timeout(), 30_000));
    let _folder: string;

    let clientCertificateFile = "";
    let _clientPrivateKeyFile = "";

    let certificateManager: OPCUACertificateManager;
    let clientCertificateManager: OPCUACertificateManager;

    before(async () => {
        await CertificateManager.disposeAll();

        _folder = await initializeHelpers("CC", 2);

        const fakeClientPKI = path.join(_folder, "FakeClientPKI");
        if (!fs.existsSync(fakeClientPKI)) {
            fs.mkdirSync(fakeClientPKI);
        }
        clientCertificateManager = new OPCUACertificateManager({
            automaticallyAcceptUnknownCertificate: true,
            rootFolder: fakeClientPKI
        });

        await clientCertificateManager.initialize();

        const fakePKI = path.join(_folder, "FakePKI");
        if (!fs.existsSync(fakePKI)) {
            fs.mkdirSync(fakePKI);
        }
        certificateManager = new OPCUACertificateManager({
            rootFolder: fakePKI
        });
        await certificateManager.initialize();

        clientCertificateFile = path.join(clientCertificateManager.rootDir, "own/certs/certificate.pem");
        // recreate certificate every time ! ( short date)
        await clientCertificateManager.createSelfSignedCertificate({
            applicationUri: makeApplicationUrn(hostname(), "NodeOPCUA-Client"),

            subject: "CN=Test",

            dns: [os.hostname()],
            ip: [],

            startDate: new Date(),
            validity: 12,

            outputFile: clientCertificateFile
        });
        _clientPrivateKeyFile = clientCertificateManager.privateKey;

        // make sure that CA Certificate and revocation list are trusted in both certificate managers
        {
            const { certificate, crl } = await _getFakeAuthorityCertificate(_folder);
            await clientCertificateManager.addIssuer(certificate);
            await clientCertificateManager.addRevocationList(crl);
            await clientCertificateManager.trustCertificate(certificate);

            await certificateManager.addIssuer(certificate);
            await certificateManager.addRevocationList(crl);
            await certificateManager.trustCertificate(certificate);
        }
    });

    after(async () => {
        // Dispose all CertificateManager instances, including
        // those created internally by OPCUAServer
        await CertificateManager.disposeAll();
        CertificateManager.checkAllDisposed();
    });

    it("SCT-1 should modify a server to support push certificate management", async () => {
        const server = new OPCUAServer({
            port,
            serverCertificateManager: certificateManager,
            userCertificateManager: certificateManager
        });

        await server.initialize();

        await installPushCertificateManagementOnServer(server);

        // the Facet is advertised by the installer itself, once, in the sorted list
        const profileArrayNode = server.engine.addressSpace?.findNode(
            VariableIds.Server_ServerCapabilities_ServerProfileArray
        ) as UAVariable | null;
        should.exist(profileArrayNode);
        const profiles = profileArrayNode?.readValue().value.value as string[];
        should(profiles.filter((p) => p === GLOBAL_CERTIFICATE_MANAGEMENT_PROFILE_URI)).eql([
            GLOBAL_CERTIFICATE_MANAGEMENT_PROFILE_URI
        ]);
        should(profiles).eql([...profiles].sort());

        const privateKey1 = readPrivateKey((server.serverCertificateManager as OPCUACertificateManager).privateKey);
        const privateKey2 = server.getPrivateKey();

        toPem2(privateKey1, "RSA PRIVATE KEY").should.eql(toPem2(privateKey2, "RSA PRIVATE KEY"));

        // now start the server
        await server.start();

        // now stop the server
        await server.shutdown();
    });

    function verifyServer(server: OPCUAServer) {
        debugLog("---------------------------------------------------------------");
        const certificateChain1 = server.getCertificateChain();
        debugLog(
            "server.getCertificateChain() =",
            `${short_certificate_info_toString(certificateChain1)} l=${certificateChain1.length}`
        );
        const privateKey1 = server.getPrivateKey();
        debugLog("server.getPrivateKey()       =", makePrivateKeyThumbPrint(privateKey1).toString("hex"));

        const match = certificateMatchesPrivateKey(certificateChain1[0], privateKey1);
        debugLog("math                         =", match);

        for (const endpoint of server.endpoints) {
            debugLog("endpoint ", endpoint.toString());

            for (const e of endpoint.endpointDescriptions()) {
                const certificateChain3 = e.serverCertificate;
                debugLog(
                    "endpoint certificate =",
                    `${makeSHA1Thumbprint(certificateChain3).toString("hex")} l=${certificateChain3.length}`
                );
                // xx console.log(e.toString());
            }
        }
        debugLog("---------------------------------------------------------------");
    }

    async function replaceServerCertificateUsingPushCertificateManagerMethod(endpointUrl: string): Promise<Certificate> {
        const client = OPCUAClient.create({
            clientCertificateManager,

            certificateFile: clientCertificateFile,

            securityMode: MessageSecurityMode.SignAndEncrypt,
            securityPolicy: SecurityPolicy.Basic256Sha256,
            clientName: `1 test_server_with_push_certificate_management`
        });

        try {
            await client.connect(endpointUrl);

            const userIdentityToken: UserIdentityInfoUserName = {
                type: UserTokenType.UserName,

                password: (() => "secret")(),
                userName: "admin"
            };

            const session = await client.createSession(userIdentityToken);

            const pm = new ClientPushCertificateManagement(session);

            const response = await pm.createSigningRequest("DefaultApplicationGroup", NodeId.nullNodeId, "CN=MyApplication");

            debugLog(" cert request status", response.statusCode.toString());
            if (response.statusCode.isNotGood()) {
                throw new Error(`Cannot get signing request from server : ${response.statusCode.toString()}`);
            }
            if (!response.certificateSigningRequest) {
                throw new Error("No certificate signing request");
            }
            debugLog(" cert signing request       ", response.certificateSigningRequest?.toString("base64"));
            const info = exploreCertificateSigningRequest(response.certificateSigningRequest);
            debugLog(JSON.stringify(info, null, " "));

            const certificateFullChain = await produceCertificate(_folder, response.certificateSigningRequest);

            const certificate = certificateFullChain[0];
            const issuerCertificates = certificateFullChain.slice(1);

            // generate some certificate
            const response2 = await pm.updateCertificate(
                "DefaultApplicationGroup",
                NodeId.nullNodeId,
                certificate,
                issuerCertificates
            );
            debugLog(" updateCertificate  status", response2.statusCode.toString());
            if (response2.statusCode.isNotGood()) {
                throw new Error(`Cannot updateCertificate ${response2.statusCode.toString()}`);
            }

            await pm.applyChanges();

            await session.close();

            return certificate;
        } catch (err) {
            console.log("err =", err);
            throw err;
        } finally {
            await client.disconnect();
        }
    }

    async function withSecureClient<T>(endpointUrl: string, func: (session: ClientSession) => Promise<T>) {
        const client = OPCUAClient.create({
            clientCertificateManager,

            certificateFile: clientCertificateFile,

            securityMode: MessageSecurityMode.SignAndEncrypt,
            securityPolicy: SecurityPolicy.Basic256Sha256,
            clientName: `1 test_server_with_push_certificate_management`
        });

        try {
            await client.connect(endpointUrl);

            const userIdentityToken: UserIdentityInfoUserName = {
                type: UserTokenType.UserName,
                password: (() => "secret")(),
                userName: "admin"
            };

            const session = await client.createSession(userIdentityToken);

            try {
                return await func(session);
            } catch (err) {
                console.log("err =", err);
                throw err;
            } finally {
                await session.close();
            }
        } catch (err) {
            console.log("err =", err);
            throw err;
        } finally {
            await client.disconnect();
        }
    }

    async function replaceServerCertificateAndPrivateKeyUsingPushCertificateManagerMethod(
        endpointUrl: string,
        applicationUri: string
    ): Promise<{ certificate: Certificate; privateKey: PrivateKey }> {
        // create a new key pair, for the same application
        const { certificate, privateKey, privateKeyPEM } = await produceCertificateAndPrivateKey(_folder, applicationUri);

        const privateKeyFormat = "PEM"; // or PFX

        await withSecureClient(endpointUrl, async (session: ClientSession) => {
            const pm = new ClientPushCertificateManagement(session);

            const issuerCertificates: Certificate[] = [];
            // generate some certificate
            const response2 = await pm.updateCertificate(
                "DefaultApplicationGroup",
                NodeId.nullNodeId,
                certificate,
                issuerCertificates,
                privateKeyFormat,
                privateKeyPEM
            );
            debugLog(" updateCertificate  status", response2.statusCode.toString());

            if (response2.statusCode.isGood()) {
                await pm.applyChanges();
            }
            if (response2.statusCode.isNotGood()) {
                throw new Error(`Cannot updateCertificate ${response2.statusCode.toString()}`);
            }
        });
        return { certificate, privateKey };
    }

    async function createSigningRequestAndNewPrivateKey(endpointUrl: string): Promise<{ certificate: Certificate }> {
        return await withSecureClient(endpointUrl, async (session: ClientSession) => {
            const pm = new ClientPushCertificateManagement(session);

            const response = await pm.createSigningRequest(
                "DefaultApplicationGroup",
                NodeId.nullNodeId,
                null,
                true,
                randomBytes(32)
            );

            debugLog(" cert request status", response.statusCode.toString());
            if (response.statusCode.isNotGood()) {
                throw new Error(`Cannot get signing request from server : ${response.statusCode.toString()}`);
            }
            debugLog(" cert signing request       ", response.certificateSigningRequest?.toString("base64"));
            if (!response.certificateSigningRequest) {
                throw new Error("No certificate signing request");
            }
            const info = exploreCertificateSigningRequest(response.certificateSigningRequest);
            debugLog(JSON.stringify(info, null, " "));

            const certificateFullChain = await produceCertificate(_folder, response.certificateSigningRequest);

            const certificate = certificateFullChain[0];
            const issuerCertificates = certificateFullChain.slice(1);

            // generate some certificate
            const response2 = await pm.updateCertificate(
                "DefaultApplicationGroup",
                NodeId.nullNodeId,
                certificate,
                issuerCertificates
            );
            debugLog(" updateCertificate  status", response2.statusCode.toString());
            if (response2.statusCode.isNotGood()) {
                throw new Error(`Cannot updateCertificate ${response2.statusCode.toString()}`);
            }

            await pm.applyChanges();

            return { certificate };
        });
    }

    async function constructServerWithPushCertificate(serverOptions: Partial<OPCUAServerOptions> = {}): Promise<OPCUAServer> {
        // given that the server user manager is able to identify a  system administrator
        const mockUserManager = {
            isValidUser: (userName: string, password: string) => {
                if (userName === "admin" && password === "secret") {
                    return true;
                }
                return false;
            },

            // see OPCUA 1.04 part 3 4.8.2 Well know role
            // Anonymous          The Role has very limited access for use when a Session has anonymous credentials.
            // AuthenticatedUser  The Role has limited access for use when a Session has valid non-anonymous credentials
            //                    but has not been explicitly granted access to a Role.
            // Observer           The Role is allowed to browse, read live data, read historical data/events or subscribe to
            //                    data/events.
            // Operator           The Role is allowed to browse, read live data, read historical data/events or subscribe to
            //                    data/events.
            //                    In addition, the Session is allowed to write some live data and call some Methods.
            // Engineer           The Role is allowed to browse, read/write configuration data, read historical data/events,
            //                    call Methods or subscribe to data/events.
            // Supervisor         The Role is allowed to browse, read live data, read historical data/events, call Methods
            //                    or subscribe to data/events.
            // ConfigureAdmin     The Role is allowed to change the non-security related configuration settings.
            // SecurityAdmin      The Role is allowed to change security related settings.

            getUserRoles(username: string): NodeId[] {
                if (username === "anonymous") {
                    return makeRoles("Anonymous");
                }
                if (username === "admin") {
                    return makeRoles("AuthenticatedUser;SecurityAdmin");
                }
                return makeRoles("Anonymous");
            }
        };

        const server = new OPCUAServer({
            port,

            nodeset_filename: nodesets.standard,
            userManager: mockUserManager,

            serverCertificateManager: certificateManager,
            userCertificateManager: certificateManager,
            ...serverOptions
        });
        await server.initialize();

        verifyServer(server);

        await installPushCertificateManagementOnServer(server);
        debugLog("private key location =  ", (server.serverCertificateManager as OPCUACertificateManager).privateKey);

        verifyServer(server);

        // Given that the server is configured to trust client certificate
        const clientCertificatePEM = await readFile(clientCertificateFile, "utf8");
        const clientCertificateDER = convertPEMtoDER(clientCertificatePEM);
        await server.serverCertificateManager.trustCertificate(clientCertificateDER);

        // also trusted newest certificate

        return server;
    }

    let onGoingClient: OPCUAClient;
    let onGoingSession: ClientSession;
    let _count = 0;

    async function testWithSimpleClient(endpointUri: string) {
        const client = OPCUAClient.create({
            clientCertificateManager,

            certificateFile: clientCertificateFile,

            securityMode: MessageSecurityMode.SignAndEncrypt,
            securityPolicy: SecurityPolicy.Basic256Sha256,

            clientName: `2 test_server_with_push_certificate_management`
        });
        try {
            await client.connect(endpointUri);
            const session = await client.createSession();

            await session.close();
        } catch (err) {
            if (types.isNativeError(err)) {
                errorLog("Cannot reconnect a client !!!! ", err.message, "\n", err);
            }
        } finally {
            await client.disconnect();
        }
    }

    async function startOnGoingConnection(endpointUri: string) {
        onGoingClient = OPCUAClient.create({
            clientCertificateManager,

            certificateFile: clientCertificateFile,

            securityMode: MessageSecurityMode.SignAndEncrypt,
            securityPolicy: SecurityPolicy.Basic256Sha256,

            clientName: `3 test_server_with_push_certificate_management`
        });
        onGoingClient.on("start_reconnection", () => {
            debugLog(chalk.bgWhite.red(" !!!!!!!!!!!!!!!!!!!!!!!!  Starting Reconnection !!!!!!!!!!!!!!!!!!!"));
        });
        onGoingClient.on("backoff", (retry: number, delay: number) => {
            debugLog(chalk.bgWhite.yellow("backoff  attempt #"), retry, " retrying in ", delay / 1000.0, " seconds");
        });
        onGoingClient.on("connection_reestablished", () => {
            debugLog(chalk.bgWhite.red(" !!!!!!!!!!!!!!!!!!!!!!!!  CONNECTION RE-ESTABLISHED !!!!!!!!!!!!!!!!!!!"));
            debugLog("    Server certificate is now ", short_certificate_info_toString(onGoingClient.serverCertificate));
        });
        onGoingClient.on("connection_lost", () => {
            debugLog(chalk.bgWhite.red("Client has lost connection ..."));
            debugLog(
                chalk.bgWhite.red("    Server certificate was ", short_certificate_info_toString(onGoingClient.serverCertificate))
            );
        });

        onGoingClient.on("close", () => {
            debugLog(chalk.bgWhite.red("client has closed the connection"));
        });

        await onGoingClient.connect(endpointUri);
        onGoingSession = await onGoingClient.createSession();

        const subscription = await onGoingSession.createSubscription2({
            requestedPublishingInterval: 500,

            maxNotificationsPerPublish: 1000,
            publishingEnabled: true,
            requestedLifetimeCount: 100,
            requestedMaxKeepAliveCount: 10
        });

        const monitoredItem = await subscription.monitor(
            {
                attributeId: AttributeIds.Value,
                nodeId: "i=2258" // Current Time
            },
            { samplingInterval: 500 },
            TimestampsToReturn.Both
        );

        _count = 0;
        monitoredItem.on("changed", (dataValue: DataValue) => {
            debugLog(" ", chalk.cyan(dataValue.value.toString()));
            _count++;
        });

        await new Promise((resolve) => setTimeout(resolve, 1500));
    }

    async function stopOnGoingConnection() {
        debugLog("stopping");
        await new Promise((resolve) => setTimeout(resolve, 5000));
        debugLog(
            "stopOnGoingConnection - Server certificate is now ",
            short_certificate_info_toString(onGoingClient.serverCertificate)
        );
        await onGoingSession.close();
        await onGoingClient.disconnect();
        await new Promise((resolve) => setTimeout(resolve, 1500));
    }

    function step(title: string) {
        if (doDebug) {
            console.log(`-------------------- ${title}`);
        }
    }
    it("SCT-2 should be possible to change the certificate of a server that supports push certificate ", async () => {
        step("Given a server with push management");
        const server = await constructServerWithPushCertificate();

        step("Given that the server is started");
        await server.start();

        step("Given that we known the server key pair before it is changed");
        const _privateKey1PEM = await readFile((server.serverCertificateManager as OPCUACertificateManager).privateKey, "utf8");
        const certificateBefore = server.getCertificate();
        split_der(certificateBefore).length.should.eql(1, "certificateBefore should be a single certificate");

        const d1 = exploreCertificate(certificateBefore);
        debugLog(d1);

        step("Given the server connection endpoint");
        const endpointUrl = server.getEndpointUrl() ?? "";

        step("Given that the sever has some client connected to it");
        await startOnGoingConnection(endpointUrl);

        try {
            step("when an administrative client replaces the certificate");
            const newCertificate = await replaceServerCertificateUsingPushCertificateManagerMethod(endpointUrl);
            split_der(newCertificate).length.should.eql(1, "newCertificate should be a single certificate");

            step("then I should verify that the server certificate has changed");
            const certificateAfter = server.getCertificate();
            split_der(certificateAfter).length.should.eql(1, "certificateAfter should be a single certificate");

            certificateBefore.toString("base64").should.not.eql(certificateAfter.toString("base64"));

            step("I should also verify that the same certificate is given by the certificateFile property ");

            const certificateBefore2Chain = readCertificateChain(server.certificateFile);
            const certificateBefore2 = certificateBefore2Chain[0];

            certificateBefore2.toString("base64").should.not.eql(certificateBefore.toString("base64"));

            step("I should also verify that the new certificate matches the server private key");
            certificateMatchesPrivateKey(certificateAfter, server.getPrivateKey()).should.eql(true);

            const d2 = exploreCertificate(certificateBefore2);
            debugLog(d2);

            step("and I should verify that the new server certificate matches the new certificate provided by the admin client");
            certificateAfter.toString("base64").should.eql(newCertificate.toString("base64"));

            await new Promise((resolve) => setTimeout(resolve, 3000));
        } catch (err) {
            console.log(err);
            throw err;
        } finally {
            await stopOnGoingConnection();
            // now stop the server
            await server.shutdown();
        }
    });

    async function simulateCertificateAndPrivateKeyChange(server: OPCUAServer) {
        // create a new key pair
        const { certificate, privateKeyPEM } = await produceCertificateAndPrivateKey(_folder);

        // Write the new certificate and private key to disk at the
        // locations the DiskCertificateKeyPairProvider will read from
        const cm = server.serverCertificateManager as OPCUACertificateManager;
        const certificateFile = path.join(cm.rootDir, "own/certs/certificate.pem");
        const privateKeyFile = cm.privateKey;
        fs.writeFileSync(certificateFile, toPem(certificate, "CERTIFICATE"), "utf8");
        fs.writeFileSync(privateKeyFile, privateKeyPEM, "utf8");

        // Invalidate cached secrets so next getCertificate()/getPrivateKey()
        // re-reads from disk
        server.invalidateCachedCertificates();

        await server.suspendEndPoints();
        await server.shutdownChannels();
        await server.resumeEndPoints();
    }

    it("SCT-3 - Client reconnection should work if server changes its private key", async () => {
        step("Given a server with push management");
        const server = await constructServerWithPushCertificate();
        step("Given that the server is started");
        await server.start();

        step("Given the server connection endpoint");
        const endpointUrl = server.getEndpointUrl() ?? "";

        step("Given a connected client");
        const client = OPCUAClient.create({
            clientCertificateManager,

            certificateFile: clientCertificateFile,

            securityMode: MessageSecurityMode.SignAndEncrypt,
            securityPolicy: SecurityPolicy.Basic256Sha256,

            clientName: `4 test_server_with_push_certificate_management`
        });

        let reconnected = false;
        client.on("start_reconnection", () => {
            debugLog(chalk.bgWhite.red(" !!!!!!!!!!!!!!!!!!!!!!!!  Starting Reconnection !!!!!!!!!!!!!!!!!!!"));
        });
        client.on("backoff", (retry: number, delay: number) => {
            debugLog(chalk.bgWhite.yellow("backoff  attempt #"), retry, " retrying in ", delay / 1000.0, " seconds");
        });
        client.on("connection_reestablished", () => {
            debugLog(chalk.bgWhite.red(" !!!!!!!!!!!!!!!!!!!!!!!!  CONNECTION RE-ESTABLISHED !!!!!!!!!!!!!!!!!!!"));
            debugLog("    Server certificate is now ", short_certificate_info_toString(client.serverCertificate));
            reconnected = true;
        });
        client.on("connection_lost", () => {
            debugLog(chalk.bgWhite.red("Client has lost connection ..."));
            debugLog(chalk.bgWhite.red("    Server certificate was ", short_certificate_info_toString(client.serverCertificate)));
        });
        client.on("close", () => {
            debugLog(chalk.bgWhite.red("Client has closed the connection"));
        });

        await client.connect(endpointUrl);

        step("When Server changes certificates");
        const certificateBefore: Certificate = server.getCertificate();
        const privateKeyBefore = server.getPrivateKey();

        await simulateCertificateAndPrivateKeyChange(server);

        const certificateAfter: Certificate = server.getCertificate();
        const privateKeyAfter = server.getPrivateKey();

        makeSHA1Thumbprint(certificateBefore).should.not.eql(makeSHA1Thumbprint(certificateAfter));
        toPem2(privateKeyBefore, "RSA PRIVATE KEY").should.not.eql(toPem2(privateKeyAfter, "RSA PRIVATE KEY"));

        step("then I should see the client being reconnected");
        // Poll for the `connection_reestablished` event (or isReconnecting
        // dropping to false on its own, in case reconnection had already
        // completed before the listener above could observe the event)
        // instead of a fixed sleep: a fixed wait is either wastefully long
        // or — under system load, where backoff/reconnect can legitimately
        // take longer — too short, making this assertion flaky.
        const deadline = Date.now() + 30_000;
        while (!reconnected && client.isReconnecting && Date.now() < deadline) {
            await new Promise((resolve) => setTimeout(resolve, 200));
        }

        client.isReconnecting.should.eql(false);

        // Tear down
        await client.disconnect();
        // now stop the server
        await server.shutdown();
    });

    it("SCT-4 should be possible to change the certificate and private key of the server", async () => {
        step("Given a server with push management");
        const server = await constructServerWithPushCertificate();

        step("Given that we known the server key pair before it is changed");
        const _privateKey1PEM = await readFile((server.serverCertificateManager as OPCUACertificateManager).privateKey, "utf8");
        const certificateBefore = server.getCertificate();
        const privateKeyBefore = server.getPrivateKey();

        step("Given that the server is started");
        await server.start();

        step("Given the server connection endpoint");
        const endpointUrl = server.getEndpointUrl() ?? "";

        step("Given that the sever has some client connected to it");
        await startOnGoingConnection(endpointUrl);

        try {
            step("when an administrative client replaces the certificate & private key");
            const { certificate, privateKey } = await replaceServerCertificateAndPrivateKeyUsingPushCertificateManagerMethod(
                endpointUrl,
                server.serverInfo.applicationUri ?? ""
            );

            await new Promise((resolve) => setTimeout(resolve, 3000));

            step("then I should verify that the server certificate has changed");
            const certificateAfter = server.getCertificate();
            certificateBefore.toString("base64").should.not.eql(certificateAfter.toString("base64"));

            step("and I should verify that the new server certificate matches the new certificate provided by the admin client");
            certificateAfter.toString("base64").should.eql(certificate.toString("base64"));

            step("then I should verify that the server private key has changed");
            const privateKeyAfter = server.getPrivateKey();
            toPem2(privateKeyBefore, "RSA PRIVATE KEY").should.not.eql(toPem2(privateKeyAfter, "RSA PRIVATE KEY"));

            step("and I should verify that the new server private key matches the new private key provided by the admin client");
            toPem2(privateKeyAfter, "RSA PRIVATE KEY").should.eql(toPem2(privateKey, "RSA PRIVATE KEY"));

            if (!certificateMatchesPrivateKey(certificateAfter, privateKey)) {
                throw new Error("The new certificate doesn't match with the new private key");
            }

            await new Promise((resolve) => setTimeout(resolve, 3000));

            await testWithSimpleClient(endpointUrl);

            await new Promise((resolve) => setTimeout(resolve, 500));
            onGoingClient.isReconnecting.should.eql(false, "client shall not be reconnecting anymore");
        } catch (err) {
            errorLog("---------------------------------------------- ERROR ! in Test ");
            errorLog(err);
            throw err;
        } finally {
            await stopOnGoingConnection();
            // now stop the server
            await server.shutdown();
            await new Promise((resolve) => setTimeout(resolve, 500));
        }
    });

    it("SCT-5 create signing request and regnerate private key", async () => {
        step("Given a server with push management");
        const server = await constructServerWithPushCertificate();

        step("Given that we known the server key pair before it is changed");
        const _privateKey1PEM = await readFile((server.serverCertificateManager as OPCUACertificateManager).privateKey, "utf8");
        const certificateBefore = server.getCertificate();
        const privateKeyBefore = server.getPrivateKey();
        step("Given that the server is started");
        await server.start();

        step("Given the server connection endpoint");
        const endpointUrl = server.getEndpointUrl() ?? "";

        step("Given that the sever has some client connected to it");
        await startOnGoingConnection(endpointUrl);

        try {
            step("when an administrative client replaces the certificate & private key");
            const { certificate } = await createSigningRequestAndNewPrivateKey(endpointUrl);

            step("then I should verify that the server certificate has changed");
            const certificateAfter = server.getCertificate();
            certificateBefore.toString("base64").should.not.eql(certificateAfter.toString("base64"));

            step("and I should verify that the new server certificate matches the new certificate provided by the admin client");
            certificateAfter.toString("base64").should.eql(certificate.toString("base64"));

            step("then I should verify that the server private key has changed");
            const privateKeyAfter = server.getPrivateKey();
            toPem2(privateKeyBefore, "RSA PRIVATE KEY").should.not.eql(toPem2(privateKeyAfter, "RSA PRIVATE KEY"));

            await new Promise((resolve) => setTimeout(resolve, 3000));

            await testWithSimpleClient(endpointUrl);

            await new Promise((resolve) => setTimeout(resolve, 3000));

            onGoingClient.isReconnecting.should.eql(false, "client shall not be reconnected");
        } catch (err) {
            errorLog("---------------------------------------------- ERROR ! in Test ");
            errorLog(err);
            throw err;
        } finally {
            await stopOnGoingConnection();
            // now stop the server
            await server.shutdown();
        }
    });
    it("SCT-6 a new P-256 certificate pushed to the second certificate of a server serves the new ECC_nistP256 channels", async () => {
        step("Given a server with an RSA certificate and a P-256 certificate, with push management");
        // a store of its own: the slot of the P-256 certificate stays out of the store of the other tests
        const eccServerCertificateManager = new OPCUACertificateManager({ rootFolder: path.join(_folder, "FakePKI-ecc") });
        await eccServerCertificateManager.initialize();
        const { certificate: caCertificate, crl } = await _getFakeAuthorityCertificate(_folder);
        await eccServerCertificateManager.addIssuer(caCertificate);
        await eccServerCertificateManager.addRevocationList(crl);
        await eccServerCertificateManager.trustCertificate(caCertificate);
        const server = await constructServerWithPushCertificate({
            serverCertificateManager: eccServerCertificateManager,
            userCertificateManager: eccServerCertificateManager,
            securityPolicies: [SecurityPolicy.Basic256Sha256, SecurityPolicy.ECC_nistP256]
        });
        const p256Type = eccCertificateTypes.EccNistP256ApplicationCertificateType;
        await server.start();
        const endpointUrl = server.getEndpointUrl() ?? "";
        const rsaCertificateBefore = server.getCertificate();
        const eccCertificateBefore = split_der(
            server.endpoints[0].getCombinedCertificate(SecurityPolicy.ECC_nistP256) as Buffer
        )[0];

        try {
            step("When an administrative client renews the P-256 certificate by push, over an RSA channel");
            const client = OPCUAClient.create({
                clientCertificateManager,
                certificateFile: clientCertificateFile,
                securityMode: MessageSecurityMode.SignAndEncrypt,
                securityPolicy: SecurityPolicy.Basic256Sha256,
                clientName: "6 test_server_with_push_certificate_management"
            });
            let newCertificate: Certificate = Buffer.alloc(0);
            await client.connect(endpointUrl);
            try {
                const session = await client.createSession({ type: UserTokenType.UserName, userName: "admin", password: "secret" });
                const pm = new ClientPushCertificateManagement(session);
                const request = await pm.createSigningRequest("DefaultApplicationGroup", p256Type, "CN=MyEccApplication");
                should(request.statusCode.name).eql("Good");
                should(
                    exploreCertificateSigningRequest(request.certificateSigningRequest as Buffer).subjectPublicKeyInfo.algorithm
                ).eql("prime256v1");
                const chain = await produceCertificate(_folder, request.certificateSigningRequest);
                newCertificate = chain[0];
                const update = await pm.updateCertificate("DefaultApplicationGroup", p256Type, chain[0], chain.slice(1));
                should(update.statusCode.name).eql("Good");
                should((await pm.applyChanges()).name).eql("Good");
                await session.close();
            } finally {
                await client.disconnect();
            }
            await new Promise((resolve) => setTimeout(resolve, 1000));

            step("Then the endpoint gives the new certificate for ECC_nistP256, and the RSA certificate did not change");
            const eccCertificateAfter = split_der(
                server.endpoints[0].getCombinedCertificate(SecurityPolicy.ECC_nistP256) as Buffer
            )[0];
            should(eccCertificateAfter.toString("hex")).eql(newCertificate.toString("hex"));
            should(eccCertificateAfter.toString("hex")).not.eql(eccCertificateBefore.toString("hex"));
            should(server.getCertificate().toString("hex")).eql(rsaCertificateBefore.toString("hex"));

            step("And a new client channel with ECC_nistP256 sees the new certificate and has a session");
            const cryptoKey = await generatePrivateKey({ type: "ec", namedCurve: "prime256v1" } as never);
            const { privPem } = await privateKeyToPEM(cryptoKey);
            const curveApplicationUri = "urn:test_server_with_push_certificate_management:ecc-client";
            const { cert } = await createSelfSignedCertificate({
                privateKey: cryptoKey,
                subject: "CN=ecc-client",
                applicationUri: curveApplicationUri,
                purpose: CertificatePurpose.ForApplication
            });
            const curveCertificateFile = path.join(_folder, "ecc_client_certificate.pem");
            const curvePrivateKeyFile = path.join(_folder, "ecc_client_private_key.pem");
            fs.writeFileSync(curveCertificateFile, cert);
            fs.writeFileSync(curvePrivateKeyFile, privPem);
            await server.serverCertificateManager.trustCertificate(convertPEMtoDER(cert));

            const curveClient = OPCUAClient.create({
                clientCertificateManager,
                applicationUri: curveApplicationUri,
                certificateFile: curveCertificateFile,
                privateKeyFile: curvePrivateKeyFile,
                securityMode: MessageSecurityMode.SignAndEncrypt,
                securityPolicy: SecurityPolicy.ECC_nistP256,
                connectionStrategy: { maxRetry: 0 },
                endpointMustExist: false,
                clientName: "7 test_server_with_push_certificate_management"
            });
            await curveClient.connect(endpointUrl);
            try {
                const serverCertificate = split_der(curveClient.serverCertificate as Buffer)[0];
                should(serverCertificate.toString("hex")).eql(newCertificate.toString("hex"));
                const session = await curveClient.createSession();
                const dataValue = await session.read({ nodeId: "i=2259", attributeId: AttributeIds.Value });
                should(dataValue.statusCode.name).eql("Good");
                await session.close();
            } finally {
                await curveClient.disconnect();
            }
        } finally {
            await server.shutdown();
        }
    });
});

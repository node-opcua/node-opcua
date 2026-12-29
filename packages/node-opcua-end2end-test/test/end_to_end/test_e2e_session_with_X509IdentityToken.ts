import fs from "node:fs";
import path from "node:path";
import {
    AttributeIds,
    get_empty_nodeset_filename,
    OPCUACertificateManager,
    OPCUAClient,
    OPCUAServer,
    type ServerSession,
    StatusCodes,
    type UserIdentityInfo
} from "node-opcua";
import { type ClientSession, type UserIdentityInfoX509, UserTokenType } from "node-opcua-client";
import { coercePrivateKeyPem, readCertificateChain, readCertificateRevocationList, readPrivateKey } from "node-opcua-crypto";
import should from "should";

const empty_nodeset_filename = get_empty_nodeset_filename();
fs.existsSync(certificateFolder).should.eql(true, `expecting certificate store at ${certificateFolder}`);

const port = 2231;

let server: OPCUAServer;
let endpointUrl: string;
// openssl req -x509 -newkey rsa:4096 -sha256 -nodes -keyout example.pem \
//        -outform der -out example.der -subj "/CN=example.com" -days 3650
async function startServer(): Promise<OPCUAServer> {
    const serverCertificateManager = new OPCUACertificateManager({
        rootFolder: path.join(tmpFolder, `serverPKI${port}`),
        automaticallyAcceptUnknownCertificate: false
    });
    await serverCertificateManager.initialize();

    const userCertificateManager = new OPCUACertificateManager({
        rootFolder: path.join(tmpFolder, `userPKI${port}`),
        automaticallyAcceptUnknownCertificate: false
    });
    await userCertificateManager.initialize();

    server = new OPCUAServer({
        userCertificateManager,

        serverCertificateManager,

        serverCapabilities: {
            maxSessions: 10
        },

        userManager: {
            isValidUser: (userName: string, password: string) => userName === "user1" && password === (() => "password1")()
        },

        nodeset_filename: empty_nodeset_filename,
        port
    });
    await server.start();

    const issuerCertificateFile = path.join(certificateFolder, "CA/public/cacert.pem");

    const issuerCertificateChain = readCertificateChain(issuerCertificateFile);
    should(issuerCertificateChain).be.instanceOf(Array);
    should(issuerCertificateChain.length).be.eql(1);
    const issuerCertificate = issuerCertificateChain[0];
    should(issuerCertificate).not.be.null();

    await server.userCertificateManager.addIssuer(issuerCertificate);
    await server.serverCertificateManager.addIssuer(issuerCertificate);

    const issuerCertificateRevocationListFile = path.join(certificateFolder, "CA/crl/revocation_list.der");
    const crl = await readCertificateRevocationList(issuerCertificateRevocationListFile);
    await server.userCertificateManager.addRevocationList(crl);
    await server.serverCertificateManager.addRevocationList(crl);

    endpointUrl = server.getEndpointUrl();
    return server;
}

async function endServer() {
    if (server) {
        await server.shutdown(1);
    }
}

import { describeWithLeakDetector as describe } from "node-opcua-leak-detector";
import { certificateFolder, tmpFolder } from "../../test_helpers/paths.js";

describe("Testing Session with user certificate", () => {
    before(startServer);
    after(endServer);

    const clientPrivateKeyFilename = path.join(certificateFolder, "client_key_2048.pem");
    const privateKey1 = readPrivateKey(clientPrivateKeyFilename);
    const privateKeyPem = coercePrivateKeyPem(privateKey1);

    const wrongClientPrivateKeyFilename = path.join(certificateFolder, "server_key_2048.pem");

    const wrongPrivateKey1 = readPrivateKey(wrongClientPrivateKeyFilename);
    const wrongPrivateKey = coercePrivateKeyPem(wrongPrivateKey1);

    const clientCertificateFilename = path.join(certificateFolder, "client_cert_2048.pem");
    const clientCertificateChain = readCertificateChain(clientCertificateFilename);
    should(clientCertificateChain).be.instanceOf(Array);
    should(clientCertificateChain.length).be.eql(2);
    const clientCertificate = clientCertificateChain[0]; // leaf certificate only

    const invalidClientCertificateFilename = path.join(certificateFolder, "client_cert_2048_outofdate.pem");
    const invalidClientCertificateChain = readCertificateChain(invalidClientCertificateFilename);
    should(invalidClientCertificateChain).be.instanceOf(Array);
    should(invalidClientCertificateChain.length).be.eql(2);
    const invalidClientCertificate = invalidClientCertificateChain[0]; // leaf certificate only

    const notActiveClientCertificateFilename = path.join(certificateFolder, "client_cert_2048_not_active_yet.pem");
    const notActiveClientCertificateChain = readCertificateChain(notActiveClientCertificateFilename);
    should(notActiveClientCertificateChain).be.instanceOf(Array);
    should(notActiveClientCertificateChain.length).be.eql(2);
    const notActiveClientCertificate = notActiveClientCertificateChain[0]; // leaf certificate only

    let client: OPCUAClient | null = null;

    beforeEach(async () => {
        client = OPCUAClient.create({});
        await client.connect(endpointUrl);

        // make sure all certificates are "trusted", regardless of their validity period
        // and regardless of their issuer status
        await server.userCertificateManager.trustCertificate(clientCertificate);
        await server.userCertificateManager.trustCertificate(invalidClientCertificate);
        await server.userCertificateManager.trustCertificate(notActiveClientCertificate);
    });

    afterEach(async () => {
        await server.userCertificateManager.trustCertificate(clientCertificate);
        await server.userCertificateManager.trustCertificate(invalidClientCertificate);
        await server.userCertificateManager.trustCertificate(notActiveClientCertificate);
        if (client) {
            await client.disconnect();
        }
        client = null;
    });

    it("should create a session with a trusted client certificate", async () => {
        if (!client) {
            throw new Error("client is null");
        }
        await server.userCertificateManager.trustCertificate(clientCertificate);

        const userIdentity: UserIdentityInfoX509 = {
            certificateData: clientCertificate,
            privateKey: privateKeyPem,
            type: UserTokenType.Certificate
        };
        const session = await client.createSession(userIdentity);
        await session.close();
    });

    it("should fail to create a session with a valid client certificate which is untrusted", async () => {
        if (!client) {
            throw new Error("client is null");
        }
        await server.userCertificateManager.rejectCertificate(clientCertificate);

        const userIdentity: UserIdentityInfoX509 = {
            certificateData: clientCertificate,
            privateKey: privateKeyPem,
            type: UserTokenType.Certificate
        };
        let exceptionCaught: Error | null = null;
        try {
            const session = await client.createSession(userIdentity);
            await session.close();
        } catch (err) {
            exceptionCaught = err as Error;
        }
        should(exceptionCaught).not.be.null();

        await server.userCertificateManager.trustCertificate(clientCertificate);
    });

    it("should fail to create a session with a invalid client certificate (out-of-date)", async () => {
        if (!client) {
            throw new Error("client is null");
        }
        const userIdentity: UserIdentityInfoX509 = {
            certificateData: invalidClientCertificate,
            privateKey: privateKeyPem,
            type: UserTokenType.Certificate
        };
        let exceptionCaught: Error | null = null;
        try {
            const session = await client.createSession(userIdentity);
            await session.close();
        } catch (err) {
            exceptionCaught = err as Error;
        }
        should(exceptionCaught).not.be.null();
    });

    it("should fail to create a session with a invalid client certificate (not_active_yet)", async () => {
        if (!client) {
            throw new Error("client is null");
        }
        const userIdentity: UserIdentityInfoX509 = {
            certificateData: notActiveClientCertificate,
            privateKey: privateKeyPem,
            type: UserTokenType.Certificate
        };
        let exceptionCaught: Error | null = null;
        try {
            const session = await client.createSession(userIdentity);
            await session.close();
        } catch (err) {
            exceptionCaught = err as Error;
        }
        should(exceptionCaught).not.be.null();
    });
    it("should fail to create a session with a  client certificate and wrong privateKey", async () => {
        if (!client) {
            throw new Error("client is null");
        }
        const userIdentity: UserIdentityInfoX509 = {
            certificateData: clientCertificate,
            privateKey: wrongPrivateKey,
            type: UserTokenType.Certificate
        };
        let exceptionCaught: Error | null = null;
        try {
            const session = await client.createSession(userIdentity);
            await session.close();
        } catch (err) {
            exceptionCaught = err as Error;
        }
        should(exceptionCaught).not.be.null();
    });

    describe("activating again a session opened with a user certificate", () => {
        const certificateUser = (): UserIdentityInfoX509 => ({
            certificateData: clientCertificate,
            privateKey: privateKeyPem,
            type: UserTokenType.Certificate
        });

        /**
         * opens a session with the certificate, runs `action`, checks that the session can still read,
         * and returns how many times the server has seen a change of user
         */
        async function countUserChanges(action: (session: ClientSession) => Promise<void>): Promise<number> {
            if (!client) {
                throw new Error("client is null");
            }
            let userChanges = 0;
            server.once("session_activated", (serverSession: ServerSession) => {
                const original = serverSession.invalidateValuesReadForPreviousUser.bind(serverSession);
                serverSession.invalidateValuesReadForPreviousUser = () => {
                    userChanges++;
                    original();
                };
            });
            const session = await client.createSession(certificateUser());
            try {
                await action(session);
                const dataValue = await session.read({ nodeId: "i=84", attributeId: AttributeIds.BrowseName });
                should(dataValue.statusCode).eql(StatusCodes.Good);
            } finally {
                await session.close();
            }
            return userChanges;
        }

        const changeUser = (userIdentity: UserIdentityInfo) =>
            countUserChanges(async (session) => {
                should(await session.changeUser(userIdentity)).eql(StatusCodes.Good);
            });

        it("should accept the same certificate, and see the same user", async () => {
            should(await changeUser(certificateUser())).eql(0);
        });

        it("should accept another certificate, and see another user", async () => {
            const otherCertificate = readCertificateChain(path.join(certificateFolder, "client_cert_3072.pem"))[0];
            await server.userCertificateManager.trustCertificate(otherCertificate);
            const otherUser: UserIdentityInfoX509 = {
                certificateData: otherCertificate,
                privateKey: coercePrivateKeyPem(readPrivateKey(path.join(certificateFolder, "client_key_3072.pem"))),
                type: UserTokenType.Certificate
            };
            should(await changeUser(otherUser)).eql(1);
        });

        it("should accept a user name, and see another user", async () => {
            const userIdentity = { type: UserTokenType.UserName, userName: "user1", password: (() => "password1")() } as const;
            should(await changeUser(userIdentity)).eql(1);
        });

        it("should accept an anonymous user, and see another user", async () => {
            should(await changeUser({ type: UserTokenType.Anonymous })).eql(1);
        });

        it("should move the session to another channel with the same certificate", async () => {
            const otherClient = OPCUAClient.create({});
            await otherClient.connect(endpointUrl);
            try {
                const userChanges = await countUserChanges((session) => otherClient.reactivateSession(session));
                should(userChanges).eql(0);
            } finally {
                await otherClient.disconnect();
            }
        });
    });
});

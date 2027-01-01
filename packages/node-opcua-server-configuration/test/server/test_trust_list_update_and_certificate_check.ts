/**
 * A certificate check that runs while CloseAndUpdate writes the TrustList
 * waits for the end of the update.
 *
 * The update empties the CRL folders, then writes the uploaded CRLs. A check
 * between these two steps found no CRL for the issuer of a CA-issued client
 * certificate. Its answer was BadCertificateRevocationUnknown: the re-check
 * of the open channels closed the channel of the administrator in the middle
 * of its CloseAndUpdate ("socket has been disconnected by third party"), and
 * a new client was refused. The tests start the check between the two steps
 * every time.
 *
 * To see them fail: make asOneTrustListOperation call the operation directly.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { makeRoles } from "node-opcua-address-space";
import { CertificateManager, OPCUACertificateManager } from "node-opcua-certificate-manager";
import { makeApplicationUrn, OPCUAClient, type UserIdentityInfoUserName } from "node-opcua-client";
import { makeSHA1Thumbprint, readCertificateChain, readCertificateSigningRequest, toPem } from "node-opcua-crypto";
import { describeWithLeakDetector as describe } from "node-opcua-leak-detector";
import type { NodeId } from "node-opcua-nodeid";
import { nodesets } from "node-opcua-nodesets";
import { MessageSecurityMode, SecurityPolicy } from "node-opcua-secure-channel";
import { OPCUAServer } from "node-opcua-server";
import { type StatusCode, StatusCodes } from "node-opcua-status-code";
import { TrustListDataType, UserTokenType } from "node-opcua-types";
import should from "should";

import {
    ClientPushCertificateManagement,
    closeChannelsNoLongerTrusted,
    installPushCertificateManagementOnServer
} from "../../dist/index.js";
import { recordProvisionalTrust, withdrawProvisionalTrust } from "../../dist/server/application_setup.js";
import { TrustListMasks } from "../../dist/server/trust_list_server.js";
import { _getFakeAuthorityCertificate, initializeHelpers, produceCertificate } from "../helpers/fake_certificate_authority.js";

const port = 5926;
const applicationUri = makeApplicationUrn(os.hostname(), "TrustListUpdateAdmin");
const admin: UserIdentityInfoUserName = { type: UserTokenType.UserName, userName: "admin", password: (() => "secret")() };

const userManager = {
    isValidUser: (userName: string, password: string) => userName === "admin" && password === "secret",
    getUserRoles: (userName: string): NodeId[] =>
        userName === "admin" ? makeRoles("AuthenticatedUser;SecurityAdmin") : makeRoles("Anonymous")
};

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

describe("A certificate check during a TrustList update", function (this: Mocha.Suite) {
    this.timeout(Math.max(this.timeout(), 60_000));

    let folder: string;
    let server: OPCUAServer;
    let serverCm: OPCUACertificateManager;
    let clientCm: OPCUACertificateManager;
    let certificateFile: string;

    async function makeCertificateManager(name: string, automaticallyAcceptUnknownCertificate: boolean) {
        const rootFolder = path.join(folder, name);
        fs.mkdirSync(rootFolder, { recursive: true });
        const cm = new OPCUACertificateManager({ rootFolder, automaticallyAcceptUnknownCertificate });
        await cm.initialize();
        return cm;
    }

    /** a client whose certificate comes from the test CA: to check it, the server needs the CRL of this CA */
    async function connect() {
        const client = OPCUAClient.create({
            clientCertificateManager: clientCm,
            certificateFile,
            applicationUri,
            securityMode: MessageSecurityMode.SignAndEncrypt,
            securityPolicy: SecurityPolicy.Basic256Sha256,
            endpointMustExist: false,
            connectionStrategy: { maxRetry: 0 }
        });
        await client.connect(server.getEndpointUrl());
        return client;
    }

    before(async () => {
        await CertificateManager.disposeAll();
        folder = await initializeHelpers("TrustListUpdateAndCheck", 0);

        clientCm = await makeCertificateManager("ClientPKI", true);
        const csrFile = await clientCm.createCertificateRequest({
            applicationUri,
            subject: "CN=TrustListUpdateAdmin",
            dns: [os.hostname()],
            startDate: new Date(),
            validity: 30
        });
        const chain = await produceCertificate(folder, await readCertificateSigningRequest(csrFile));
        certificateFile = path.join(clientCm.rootDir, "own/certs/certificate.pem");
        fs.writeFileSync(certificateFile, chain.map((c) => toPem(c, "CERTIFICATE")).join("\n"));
    });
    after(async () => {
        await CertificateManager.disposeAll();
    });

    beforeEach(async () => {
        serverCm = await makeCertificateManager(`ServerPKI_${Math.random().toString(36).slice(2, 10)}`, false);
        const { certificate, crl } = await _getFakeAuthorityCertificate(folder);
        await serverCm.trustCertificate(certificate);
        await serverCm.addRevocationList(crl, "trusted");
        server = new OPCUAServer({
            port,
            nodeset_filename: nodesets.standard,
            userManager,
            serverCertificateManager: serverCm,
            userCertificateManager: await makeCertificateManager("UserPKI", false)
        });
        await server.initialize();
        await installPushCertificateManagementOnServer(server);
        await server.start();
    });
    afterEach(async () => {
        await server.shutdown();
    });

    /** ends when the server verifies a certificate, or asks for the whole TrustList */
    function firstReadOfTheStore(): Promise<void> {
        const { verifyCertificate, updateTrustList } = serverCm;
        return new Promise<void>((resolve) => {
            serverCm.verifyCertificate = (...args) => {
                resolve();
                return verifyCertificate.apply(serverCm, args);
            };
            let updates = 0;
            serverCm.updateTrustList = <T>(update: () => Promise<T>): Promise<T> => {
                // the first one is the update itself
                if (++updates > 1) resolve();
                return updateTrustList.call(serverCm, update) as Promise<T>;
            };
        });
    }

    /**
     * Write the TrustList, and start `check` when the CRLs of before are
     * gone and the uploaded ones are not there yet.
     */
    async function writeTrustListAnd<T>(check: () => Promise<T>): Promise<T> {
        const { certificate, crl } = await _getFakeAuthorityCertificate(folder);
        const client = await connect();
        try {
            const session = await client.createSession(admin);
            const trustList = await (await new ClientPushCertificateManagement(session).getApplicationGroup()).getTrustList();

            const reachesTheStore = firstReadOfTheStore();
            let started: Promise<{ value: T } | { error: Error }> | undefined;
            const addRevocationList = serverCm.addRevocationList;
            serverCm.addRevocationList = async (...args) => {
                if (!started) {
                    should(fs.readdirSync(serverCm.crlFolder)).eql([], "the CRLs of before must be gone");
                    started = check().then(
                        (value) => ({ value }),
                        (error: Error) => ({ error })
                    );
                    // the connection of a new client takes a moment to get to the check of its certificate
                    await Promise.race([reachesTheStore, sleep(3000)]);
                    await sleep(200);
                }
                return await addRevocationList.apply(serverCm, args);
            };

            const data = new TrustListDataType({
                specifiedLists: TrustListMasks.All,
                trustedCertificates: [certificate],
                trustedCrls: [crl],
                issuerCertificates: [],
                issuerCrls: []
            });
            should(await trustList.writeTrustedCertificateList(data)).eql(false);
            await session.close();

            should.exist(started, "the check never started");
            const outcome = await started!;
            if ("error" in outcome) {
                throw outcome.error;
            }
            return outcome.value;
        } finally {
            await client.disconnect();
        }
    }

    it("TLU-1 the re-check of the open channels keeps the channel of the client that writes the TrustList", async () => {
        should(await writeTrustListAnd(() => closeChannelsNoLongerTrusted(server))).eql(0);
    });

    it("TLU-2 a client that connects during the update is admitted", async () => {
        const client = await writeTrustListAnd(connect);
        await client.disconnect();
    });

    it("TLU-3 a client that opens the TrustList during the update reads the whole list", async () => {
        const reader = await connect();
        try {
            const session = await reader.createSession(admin);
            const trustList = await (await new ClientPushCertificateManagement(session).getApplicationGroup()).getTrustList();
            const read = await writeTrustListAnd(() => trustList.readTrustedCertificateList());
            should(read.trustedCertificates?.length).eql(1);
            should(read.trustedCrls?.length).eql(1);
            await session.close();
        } finally {
            await reader.disconnect();
        }
    });

    it("TLU-4 a check finds the issuer that the end of the setup removes and adds again", async () => {
        const { certificate: issuer, crl } = await _getFakeAuthorityCertificate(folder);
        const [certificate] = readCertificateChain(certificateFile);
        const cm = await makeCertificateManager("SetupPKI", false);
        await cm.trustCertificate(certificate);
        await cm.addIssuer(issuer);
        await cm.addRevocationList(crl);
        await recordProvisionalTrust(cm, "issuers", makeSHA1Thumbprint(issuer).toString("hex"));
        should(await cm.checkCertificate(certificate)).eql(StatusCodes.Good);

        let check: Promise<StatusCode> | undefined;
        const isIssuerInUse = cm.isIssuerInUseByTrustedCertificate;
        cm.isIssuerInUseByTrustedCertificate = async (...args) => {
            check = cm.checkCertificate(certificate);
            await sleep(200);
            return await isIssuerInUse.apply(cm, args);
        };
        should(await withdrawProvisionalTrust(cm)).eql(0);
        should(await check).eql(StatusCodes.Good);
    });
});

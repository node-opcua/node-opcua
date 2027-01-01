/**
 * An administrator's trust decision stays when a certificate check runs at the
 * same time, or when the check gives another verdict than Good (issue #2091).
 */
import fs from "node:fs";
import path from "node:path";
import "mocha";
import { type Certificate, readCertificate, readCertificateChain } from "node-opcua-crypto";
import { describeWithLeakDetector as describe } from "node-opcua-leak-detector";
import { CertificateAuthority } from "node-opcua-pki";
import { StatusCodes } from "node-opcua-status-code";
import should from "should";
import { OPCUACertificateManager } from "../source/index.js";
import { scratch } from "./paths.js";

const tmpFolder = scratch("temp", "stays_trusted");

describe("An automatic certificate check never takes trust away", function (this: Mocha.Suite) {
    this.timeout(60_000);

    let peer: OPCUACertificateManager;
    let selfSigned: Certificate;
    let signedByCA: Certificate;

    let rootFolder: string;
    let manager: OPCUACertificateManager;
    let n = 0;

    // no file watchers: the index of a manager does not follow what another manager does
    const makeManager = async (folder: string) => {
        const cm = new OPCUACertificateManager({
            rootFolder: folder,
            automaticallyAcceptUnknownCertificate: false,
            disableFileWatchers: true
        });
        await cm.initialize();
        return cm;
    };
    const shouldBe = (trusted: number, rejected: number) => {
        should(fs.readdirSync(path.join(rootFolder, "trusted/certs")).length).eql(trusted, "files in trusted/certs");
        should(fs.readdirSync(path.join(rootFolder, "rejected")).length).eql(rejected, "files in rejected");
    };

    before(async () => {
        fs.rmSync(tmpFolder, { recursive: true, force: true });
        fs.mkdirSync(tmpFolder, { recursive: true });
        peer = await makeManager(path.join(tmpFolder, "peer"));

        const selfSignedFile = path.join(tmpFolder, "self_signed.pem");
        await peer.createSelfSignedCertificate({
            applicationUri: "urn:peer",
            dns: [],
            subject: "/CN=peer",
            startDate: new Date(),
            validity: 100,
            outputFile: selfSignedFile
        });
        selfSigned = readCertificate(selfSignedFile);

        const ca = new CertificateAuthority({ keySize: 2048, location: path.join(tmpFolder, "CA") });
        await ca.initialize();
        const params = { applicationUri: "urn:peer", dns: [], subject: "/CN=peerWithCA", startDate: new Date(), validity: 100 };
        const signedFile = path.join(tmpFolder, "signed_by_ca.pem");
        await ca.signCertificateRequest(signedFile, await peer.createCertificateRequest(params), params);
        // the file also holds the issuer: keep the leaf alone
        signedByCA = readCertificateChain(signedFile)[0];
    });
    after(async () => {
        await peer.dispose();
    });

    beforeEach(async () => {
        rootFolder = path.join(tmpFolder, `store${n++}`);
        manager = await makeManager(rootFolder);
    });
    afterEach(async () => {
        await manager.dispose();
    });

    it("TST01 - a certificate that is trusted while a check is running stays trusted", async () => {
        should(await manager.checkCertificate(selfSigned)).eql(StatusCodes.BadCertificateUntrusted);
        shouldBe(0, 1);

        // trust the certificate at the worst moment: the check has its verdict, and has not recorded it yet
        const verifyCertificate = manager.verifyCertificate.bind(manager);
        const verdicts: string[] = [];
        manager.verifyCertificate = async (certificate, options) => {
            const verdict = await verifyCertificate(certificate, options);
            verdicts.push(verdict);
            if (verdicts.length === 1) {
                await manager.trustCertificate(selfSigned);
            }
            return verdict;
        };

        should(await manager.checkCertificate(selfSigned)).eql(StatusCodes.Good);
        should(verdicts).eql(["BadCertificateUntrusted", "Good"]);
        shouldBe(1, 0);
    });

    it("TST02 - a certificate that another manager trusted on the same folder stays trusted", async () => {
        should(await manager.checkCertificate(selfSigned)).eql(StatusCodes.BadCertificateUntrusted);

        const other = await makeManager(rootFolder);
        await other.trustCertificate(selfSigned);
        await other.dispose();

        should(await manager.checkCertificate(selfSigned)).eql(StatusCodes.Good);
        shouldBe(1, 0);
    });

    it("TST03 - a trusted certificate whose issuer is not in the store stays trusted", async () => {
        await manager.trustCertificate(signedByCA);

        should(await manager.checkCertificate(signedByCA)).eql(StatusCodes.BadCertificateChainIncomplete);
        shouldBe(1, 0);
    });

    it("TST04 - rejectCertificate still takes trust away", async () => {
        await manager.trustCertificate(selfSigned);
        await manager.rejectCertificate(selfSigned);

        shouldBe(0, 1);
        should(await manager.checkCertificate(selfSigned)).eql(StatusCodes.BadCertificateUntrusted);
    });
});

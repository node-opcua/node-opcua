/**
 * OPCUACertificateManager.updateTrustList: a change of the trust list in many
 * steps, which checkCertificate never sees half done.
 */
import fs from "node:fs";
import path from "node:path";
import "mocha";
import { describeWithLeakDetector as describe } from "node-opcua-leak-detector";
import { type CertificateManager, VerificationStatus } from "node-opcua-pki";
import { StatusCodes } from "node-opcua-status-code";
import should from "should";
import { OPCUACertificateManager } from "../source/index.js";
import { scratch } from "./paths.js";

const rootFolder = scratch("temp", "update_trust_list");
const certificate = Buffer.from("not read: verifyCertificateAsync is replaced");

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** a promise, and the function that resolves it */
function signal() {
    let resolve: () => void = () => undefined;
    const promise = new Promise<void>((r) => {
        resolve = r;
    });
    return { promise, resolve };
}

describe("OPCUACertificateManager#updateTrustList", function (this: Mocha.Suite) {
    this.timeout(20_000);

    const { bookkeepingTimeout } = OPCUACertificateManager;
    let manager: OPCUACertificateManager;
    /** the verdict that depends on the trust list */
    let status: VerificationStatus;
    /** what a verification waits for before it reads the trust list */
    let beforeReading: Promise<void> | undefined;
    let verifications: number;

    beforeEach(() => {
        fs.mkdirSync(path.join(rootFolder), { recursive: true });
        manager = new OPCUACertificateManager({ rootFolder, disableFileWatchers: true });
        status = VerificationStatus.Good;
        beforeReading = undefined;
        verifications = 0;
        const verifyCertificateAsync: CertificateManager["verifyCertificate"] = async () => {
            verifications++;
            await beforeReading;
            return status;
        };
        (manager as unknown as { verifyCertificateAsync: unknown }).verifyCertificateAsync = verifyCertificateAsync;
    });
    afterEach(async () => {
        OPCUACertificateManager.bookkeepingTimeout = bookkeepingTimeout;
        await manager.dispose();
    });

    /** a change with a moment when the CRL is missing */
    const replaceCrl = (until: Promise<void>) => async () => {
        status = VerificationStatus.BadCertificateRevocationUnknown;
        await until;
        status = VerificationStatus.Good;
    };

    it("makes a check wait for the end of the update", async () => {
        const written = signal();
        const update = manager.updateTrustList(replaceCrl(written.promise));
        await sleep(10);
        should(status).eql(VerificationStatus.BadCertificateRevocationUnknown);
        const check = manager.checkCertificate(certificate);
        const verification = manager.verifyCertificate(certificate);
        await sleep(20);
        should(verifications).eql(0);
        written.resolve();
        await update;
        should(await check).eql(StatusCodes.Good);
        should(await verification).eql(VerificationStatus.Good);
    });

    it("waits for a check that has started", async () => {
        const read = signal();
        beforeReading = read.promise;
        const check = manager.checkCertificate(certificate);
        await sleep(10);
        should(verifications).eql(1);
        const update = manager.updateTrustList(replaceCrl(sleep(20)));
        await sleep(20);
        should(status).eql(VerificationStatus.Good, "the update must not start yet");
        read.resolve();
        should(await check).eql(StatusCodes.Good);
        await update;
    });

    it("lets no check in between, whatever the moment when the two start", async () => {
        for (let ticks = 0; ticks < 12; ticks++) {
            beforeReading = sleep(2);
            const first = manager.updateTrustList(replaceCrl(sleep(3)));
            const check = manager.checkCertificate(certificate);
            const wait = first.then(async () => {
                for (let i = 0; i < ticks; i++) await undefined;
                await manager.updateTrustList(replaceCrl(sleep(5)));
            });
            should(await check).eql(StatusCodes.Good, `after ${ticks} ticks`);
            await wait;
        }
    });

    it("runs the updates one after the other, and gives their results", async () => {
        const steps: string[] = [];
        const update = (name: string) => async () => {
            steps.push(`${name} starts`);
            await sleep(10);
            steps.push(`${name} ends`);
            return name;
        };
        const results = await Promise.all([manager.updateTrustList(update("first")), manager.updateTrustList(update("second"))]);
        should(results).eql(["first", "second"]);
        should(steps).eql(["first starts", "first ends", "second starts", "second ends"]);
    });

    it("gives the error of an update, and the checks and the next updates go on", async () => {
        const failing = manager.updateTrustList(async () => {
            throw new Error("disk full");
        });
        const next = manager.updateTrustList(async () => "done");
        const check = manager.checkCertificate(certificate);
        await should(failing).be.rejectedWith("disk full");
        should(await next).eql("done");
        should(await check).eql(StatusCodes.Good);
    });

    it("answers a check when the update does not end", async () => {
        OPCUACertificateManager.bookkeepingTimeout = 50;
        const written = signal();
        const update = manager.updateTrustList(() => written.promise);
        should(await manager.checkCertificate(certificate)).eql(StatusCodes.Good);
        written.resolve();
        await update;
    });

    it("runs an update when a verification does not end", async () => {
        OPCUACertificateManager.bookkeepingTimeout = 50;
        const read = signal();
        beforeReading = read.promise;
        const check = manager.checkCertificate(certificate);
        await sleep(10);
        should(await manager.updateTrustList(async () => "done")).eql("done");
        read.resolve();
        should(await check).eql(StatusCodes.Good);
    });
});

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { OPCUACertificateManager } from "node-opcua-certificate-manager";
import { exploreCertificate } from "node-opcua-crypto/web";
import should from "should";
import { OPCUAClient } from "../dist/index.js";

const oneMinute = 60 * 1000;

describe("start date of the self-signed certificate of a client", function (this: Mocha.Suite) {
    this.timeout(Math.max(60000, this.timeout()));

    let folder: string;
    before(() => {
        folder = fs.mkdtempSync(path.join(os.tmpdir(), "node-opcua-client-start-date-"));
    });
    after(() => fs.rmSync(folder, { recursive: true, force: true }));

    it("is 5 minutes before the creation of the certificate", async () => {
        const clientCertificateManager = new OPCUACertificateManager({
            rootFolder: path.join(folder, "PKI"),
            automaticallyAcceptUnknownCertificate: true,
            disableFileWatchers: true
        });
        await clientCertificateManager.initialize();
        const client = OPCUAClient.create({
            clientCertificateManager,
            applicationName: "StartDateClient",
            connectionStrategy: { maxRetry: 0 }
        });
        try {
            await (client as unknown as { createDefaultCertificate(): Promise<void> }).createDefaultCertificate();
            const { notBefore } = exploreCertificate(client.getCertificate()).tbsCertificate.validity;
            // a certificate holds whole seconds: the date is rounded down
            const age = Date.now() - notBefore.getTime();
            should(age).be.within(4 * oneMinute + 50 * 1000, 6 * oneMinute);
        } finally {
            await client.disconnect();
        }
    });
});

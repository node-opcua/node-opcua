import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { OPCUACertificateManager } from "node-opcua-certificate-manager";
import { exploreCertificate } from "node-opcua-crypto/web";
import should from "should";
import { OPCUABaseServer } from "../source/index.js";

const oneMinute = 60 * 1000;

describe("start date of the self-signed certificate of a server", function (this: Mocha.Suite) {
    this.timeout(Math.max(60000, this.timeout()));

    let folder: string;
    before(() => {
        folder = fs.mkdtempSync(path.join(os.tmpdir(), "node-opcua-server-start-date-"));
    });
    after(() => fs.rmSync(folder, { recursive: true, force: true }));

    it("is 5 minutes before the creation of the certificate", async () => {
        const serverCertificateManager = new OPCUACertificateManager({
            rootFolder: path.join(folder, "PKI"),
            disableFileWatchers: true
        });
        await serverCertificateManager.initialize();
        const certificateFile = path.join(folder, "certificate.pem");
        const server = new OPCUABaseServer({ serverCertificateManager, certificateFile });
        try {
            const params = (
                server as unknown as {
                    makeDefaultCertificateParams(): Parameters<OPCUACertificateManager["createSelfSignedCertificate"]>[0];
                }
            ).makeDefaultCertificateParams();
            await serverCertificateManager.createSelfSignedCertificate({ ...params, outputFile: certificateFile });
            const { notBefore } = exploreCertificate(server.getCertificate()).tbsCertificate.validity;
            // a certificate holds whole seconds: the date is rounded down
            const age = Date.now() - notBefore.getTime();
            should(age).be.within(4 * oneMinute + 50 * 1000, 6 * oneMinute);
        } finally {
            await new Promise<void>((resolve, reject) => server.shutdown((err) => (err ? reject(err) : resolve())));
        }
    });
});

import { CertificatePurpose, convertPEMtoDER, createSelfSignedCertificate, generatePrivateKey } from "node-opcua-crypto";
import type { Certificate } from "node-opcua-crypto/web";
import { extractFullyQualifiedDomainName, getFullyQualifiedDomainName, getHostname } from "node-opcua-hostname";
import { describeWithLeakDetector as describe } from "node-opcua-leak-detector";
import should from "should";
import { OPCUABaseServer } from "../source/base_server.js";

const configuredHost = "configured-host.example.com";

async function makeCertificate(dns: string[]): Promise<Certificate> {
    const privateKey = await generatePrivateKey(2048);
    const { cert } = await createSelfSignedCertificate({
        privateKey,
        subject: "CN=san-argument-test",
        applicationUri: "urn:san-argument-test",
        purpose: CertificatePurpose.ForApplication,
        dns
    });
    return convertPEMtoDER(cert) as Certificate;
}

describe("OPCUABaseServer#checkCertificateSAN with a certificate as argument", function (this: Mocha.Suite) {
    this.timeout(Math.max(30000, this.timeout()));

    // the host name of the machine and its full name are always expected: the test certificates carry them
    let machineNames: string[];
    let firstCertificate: Certificate;
    let otherCertificate: Certificate;
    let server: OPCUABaseServer;

    before(async () => {
        await extractFullyQualifiedDomainName();
        machineNames = [getFullyQualifiedDomainName(), getHostname()];
        firstCertificate = await makeCertificate([...machineNames]);
        otherCertificate = await makeCertificate([...machineNames, configuredHost]);
        server = Object.create(OPCUABaseServer.prototype) as OPCUABaseServer;
        const stub = server as unknown as {
            getCertificate: () => Certificate;
            getConfiguredHostnames: () => string[];
            getConfiguredIPs: () => string[];
        };
        stub.getCertificate = () => firstCertificate;
        stub.getConfiguredHostnames = () => [configuredHost];
        stub.getConfiguredIPs = () => [];
    });

    it("answers for the first certificate when it has no argument", () => {
        should(server.checkCertificateSAN()).eql([configuredHost]);
    });

    it("answers for the certificate that it gets", () => {
        should(server.checkCertificateSAN(firstCertificate)).eql([configuredHost]);
        should(server.checkCertificateSAN(otherCertificate)).eql([]);
    });
});

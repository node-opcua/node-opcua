import {
    CertificatePurpose,
    convertPEMtoDER,
    createCertificateFromCsr,
    createCertificateSigningRequest,
    createSelfSignedCertificate,
    generateKeyPair,
    generatePrivateKey
} from "node-opcua-crypto";
import type { Certificate } from "node-opcua-crypto/web";
import { messageLogger } from "node-opcua-debug";
import { extractFullyQualifiedDomainName, getFullyQualifiedDomainName, getHostname } from "node-opcua-hostname";
import { describeWithLeakDetector as describe } from "node-opcua-leak-detector";
import should from "should";
import sinon from "sinon";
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

// A certificate that a certificate authority issued: it is not self-signed.
async function makeCaSignedCertificate(): Promise<Certificate> {
    const caKeys = await generateKeyPair(2048);
    const ca = await createSelfSignedCertificate({
        privateKey: caKeys.privateKey,
        subject: "/CN=SanTestCA/O=SanTestOrg",
        purpose: CertificatePurpose.ForCertificateAuthority
    });
    const leafKeys = await generateKeyPair(2048);
    const { csr } = await createCertificateSigningRequest({
        privateKey: leafKeys.privateKey,
        subject: "/CN=SanTestLeaf/O=SanTestOrg",
        applicationUri: "urn:san-argument-test:leaf",
        purpose: CertificatePurpose.ForApplication
    });
    const leaf = await createCertificateFromCsr({
        csr,
        issuerName: ca.der.subjectName,
        issuerPublicKey: caKeys.publicKey,
        signingKey: caKeys.privateKey,
        signingAlgorithm: { name: "RSASSA-PKCS1-v1_5", hash: { name: "SHA-256" } },
        purpose: CertificatePurpose.ForApplication,
        applicationUri: "urn:san-argument-test:leaf"
    });
    return convertPEMtoDER(leaf.cert) as Certificate;
}

type Checks = {
    _checkCertificateSanMismatch(certificate?: Certificate, certificateFile?: string): void;
    _checkOwnCertificateChainCompleteness(certificateChain?: Certificate[], certificateFile?: string): void;
};

function warningsOf(action: () => void, code: string): string[] {
    const spy = sinon.spy();
    messageLogger.on("warningMessage", spy);
    try {
        action();
    } finally {
        messageLogger.removeListener("warningMessage", spy);
    }
    return spy
        .getCalls()
        .map((call) => String(call.args[0]))
        .filter((message) => message.includes(code));
}

describe("OPCUABaseServer#checkCertificateSAN with a certificate as argument", function (this: Mocha.Suite) {
    this.timeout(Math.max(30000, this.timeout()));

    // the host name of the machine and its full name are always expected: the test certificates carry them
    let machineNames: string[];
    let firstCertificate: Certificate;
    let otherCertificate: Certificate;
    let caSignedCertificate: Certificate;
    let server: OPCUABaseServer;

    before(async () => {
        await extractFullyQualifiedDomainName();
        machineNames = [getFullyQualifiedDomainName(), getHostname()];
        firstCertificate = await makeCertificate([...machineNames]);
        otherCertificate = await makeCertificate([...machineNames, configuredHost]);
        caSignedCertificate = await makeCaSignedCertificate();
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

    describe("the warning NODE-OPCUA-W26 says what to do", () => {
        const checks = () => server as unknown as Checks;

        it("tells to use regenerateSelfSignedCertificate for the first certificate", () => {
            const warnings = warningsOf(() => checks()._checkCertificateSanMismatch(), "NODE-OPCUA-W26");
            should(warnings.length).eql(1);
            should(warnings[0]).containEql(configuredHost);
            should(warnings[0]).containEql("server.regenerateSelfSignedCertificate()");
            should(warnings[0]).not.containEql("can be removed");
        });

        it("tells that the file can be removed for a self-signed certificate in a file", () => {
            const warnings = warningsOf(
                () => checks()._checkCertificateSanMismatch(firstCertificate, "second/certificate.pem"),
                "NODE-OPCUA-W26"
            );
            should(warnings.length).eql(1);
            should(warnings[0]).containEql("The certificate file second/certificate.pem can be removed");
            should(warnings[0]).not.containEql("regenerateSelfSignedCertificate");
        });

        it("tells to issue the certificate again when it is not self-signed", () => {
            const warnings = warningsOf(
                () => checks()._checkCertificateSanMismatch(caSignedCertificate, "second/certificate.pem"),
                "NODE-OPCUA-W26"
            );
            should(warnings.length).eql(1);
            should(warnings[0]).containEql("The certificate of the file second/certificate.pem must be issued again");
            should(warnings[0]).not.containEql("can be removed");
        });
    });

    describe("the warning NODE-OPCUA-W60 names the file", () => {
        it("names the base name of the file that it gets", () => {
            const warnings = warningsOf(
                () =>
                    (server as unknown as Checks)._checkOwnCertificateChainCompleteness(
                        [caSignedCertificate],
                        "some/folder/second_certificate.pem"
                    ),
                "NODE-OPCUA-W60"
            );
            should(warnings.length).eql(1);
            should(warnings[0]).containEql("but second_certificate.pem contains only the leaf certificate");
        });
    });
});

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
    type ICertificateStore,
    type OPCUASecureObject,
    OpaqueCertificateKeyPairProvider,
    StaticCertificateChainProvider
} from "node-opcua-common";
import {
    CertificatePurpose,
    convertPEMtoDER,
    createSelfSignedCertificate,
    generatePrivateKey,
    keyOperationsFromPrivateKey,
    makePrivateKeyFromPem,
    privateKeyToPEM
} from "node-opcua-crypto";
import type { Certificate } from "node-opcua-crypto/web";
import { messageLogger } from "node-opcua-debug";
import { describeWithLeakDetector as describe } from "node-opcua-leak-detector";
import should from "should";
import sinon from "sinon";
import { performCertificateSanityCheck, rsaKeyLengthInBitsOfCertificate } from "../dist/index.js";

const tmpDir = path.join(os.tmpdir(), `test-certificate-key-length-${process.pid}`);

async function makeIdentity(algorithm: number | { type: "ec"; namedCurve: "prime256v1" }, name: string) {
    const cryptoKey = await generatePrivateKey(algorithm as never);
    const { privPem } = await privateKeyToPEM(cryptoKey);
    const { cert } = await createSelfSignedCertificate({
        privateKey: cryptoKey,
        subject: `CN=key-length-${name}`,
        applicationUri: `urn:key-length-${name}`,
        purpose: CertificatePurpose.ForApplication
    });
    const certificateFile = path.join(tmpDir, `${name}.pem`);
    fs.writeFileSync(certificateFile, cert);
    return { certificate: convertPEMtoDER(cert) as Certificate, certificateFile, privateKey: makePrivateKeyFromPem(privPem) };
}

describe("key length of the certificate of an application", function (this: Mocha.Suite) {
    this.timeout(Math.max(60000, this.timeout()));

    before(() => fs.mkdirSync(tmpDir, { recursive: true }));
    after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

    describe("rsaKeyLengthInBitsOfCertificate", () => {
        it("gives 2048 for an RSA key of 2048 bits", async () => {
            const { certificate } = await makeIdentity(2048, "rsa2048");
            should(rsaKeyLengthInBitsOfCertificate(certificate)).eql(2048);
        });
        it("gives 1024 for an RSA key of 1024 bits", async () => {
            const { certificate } = await makeIdentity(1024, "rsa1024");
            should(rsaKeyLengthInBitsOfCertificate(certificate)).eql(1024);
        });
        it("gives 0 for a key on the curve prime256v1", async () => {
            const { certificate } = await makeIdentity({ type: "ec", namedCurve: "prime256v1" }, "ec256");
            should(rsaKeyLengthInBitsOfCertificate(certificate)).eql(0);
        });
    });

    describe("performCertificateSanityCheck with a key that the process can read", () => {
        const certificateStore = { verifyCertificate: async () => "Good" } as unknown as ICertificateStore;

        async function w04Warnings(modulusLength: number, name: string): Promise<string[]> {
            const { certificate, privateKey } = await makeIdentity(modulusLength, name);
            const provider = new StaticCertificateChainProvider([certificate], privateKey);
            const spy = sinon.spy();
            messageLogger.on("warningMessage", spy);
            try {
                await performCertificateSanityCheck(
                    provider as unknown as OPCUASecureObject,
                    "server",
                    certificateStore,
                    `urn:key-length-${name}`
                );
            } finally {
                messageLogger.removeListener("warningMessage", spy);
            }
            return spy
                .getCalls()
                .map((call) => String(call.args[0]))
                .filter((message) => message.includes("NODE-OPCUA-W04"));
        }

        it("logs NODE-OPCUA-W04 for a key of 1024 bits", async () => {
            const warnings = await w04Warnings(1024, "readable1024");
            should(warnings.length).eql(1);
            should(warnings[0]).match(/key length was 1024 \)/);
        });
        it("logs nothing about the key length for a key of 2048 bits", async () => {
            should(await w04Warnings(2048, "readable2048")).eql([]);
        });
    });

    describe("performCertificateSanityCheck with a key that the process cannot read", () => {
        const certificateStore = { verifyCertificate: async () => "Good" } as unknown as ICertificateStore;

        async function w04Warnings(algorithm: number | { type: "ec"; namedCurve: "prime256v1" }, name: string): Promise<string[]> {
            const { certificateFile, privateKey } = await makeIdentity(algorithm, name);
            const keyOperations = keyOperationsFromPrivateKey(privateKey);
            const provider = new OpaqueCertificateKeyPairProvider({
                certificateFile,
                keyOperations,
                keyMetadata: await keyOperations.getKeyMetadata()
            });
            const spy = sinon.spy();
            messageLogger.on("warningMessage", spy);
            try {
                await performCertificateSanityCheck(
                    provider as unknown as OPCUASecureObject,
                    "server",
                    certificateStore,
                    `urn:key-length-${name}`
                );
            } finally {
                messageLogger.removeListener("warningMessage", spy);
            }
            return spy
                .getCalls()
                .map((call) => String(call.args[0]))
                .filter((message) => message.includes("NODE-OPCUA-W04"));
        }

        it("logs NODE-OPCUA-W04 for a key of 1024 bits", async () => {
            const warnings = await w04Warnings(1024, "opaque1024");
            should(warnings.length).eql(1);
            should(warnings[0]).match(/key length was 1024 \)/);
        });
        it("logs nothing about the key length for a key of 2048 bits", async () => {
            should(await w04Warnings(2048, "opaque2048")).eql([]);
        });
    });
});

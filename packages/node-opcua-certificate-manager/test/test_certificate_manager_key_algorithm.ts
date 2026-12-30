import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import "mocha";

import { describeWithLeakDetector as describe } from "node-opcua-leak-detector";
import should from "should";
import { OPCUACertificateManager, type OPCUACertificateManagerOptions } from "../source/index.js";
import { scratch } from "./paths.js";

const folder = scratch("temp", "key_algorithm");

function privateKeyOf(certificateManager: OPCUACertificateManager): crypto.KeyObject {
    return crypto.createPrivateKey(fs.readFileSync(certificateManager.privateKey, "utf-8"));
}

/** What to keep of a certificate that does not verify. It never contains the private key. */
function describeVerification(certificate: crypto.X509Certificate, privateKey: crypto.KeyObject): string {
    const publicKey = crypto.createPublicKey(privateKey);
    return [
        "the self-signed certificate does not verify with the public key of the store",
        `node ${process.version}, openssl ${process.versions.openssl}, ${process.platform} ${process.arch}`,
        `second verify: ${certificate.verify(publicKey)}`,
        `verify with the key of the certificate: ${certificate.verify(certificate.publicKey)}`,
        `the private key matches the certificate: ${certificate.checkPrivateKey(privateKey)}`,
        certificate.toString(),
        publicKey.export({ type: "spki", format: "pem" })
    ].join("\n");
}

describe("OPCUACertificateManager: the keyAlgorithm option", function (this: Mocha.Suite) {
    this.timeout(60000);

    const managers: OPCUACertificateManager[] = [];
    function make(name: string, options: Pick<OPCUACertificateManagerOptions, "keyAlgorithm" | "keySize">) {
        const certificateManager = new OPCUACertificateManager({ rootFolder: path.join(folder, name), ...options });
        managers.push(certificateManager);
        return certificateManager;
    }

    before(() => {
        fs.rmSync(folder, { recursive: true, force: true });
    });
    afterEach(async () => {
        for (const certificateManager of managers.splice(0)) {
            await certificateManager.dispose();
        }
    });

    it("KA-1 generates an RSA key of 2048 bits when no key option is given", async () => {
        const certificateManager = make("default", {});
        await certificateManager.initialize();

        should(certificateManager.keyAlgorithm).eql({ type: "rsa", modulusLength: 2048 });
        should(certificateManager.keySize).eql(2048);
        should(await certificateManager.getPrivateKeyDescription()).eql({ type: "rsa", modulusLength: 2048 });
    });

    it("KA-2 keeps keySize as the RSA form of the option", async () => {
        const certificateManager = make("key_size", { keySize: 3072 });
        await certificateManager.initialize();

        should(certificateManager.keyAlgorithm).eql({ type: "rsa", modulusLength: 3072 });
        should(certificateManager.keySize).eql(3072);
        should(privateKeyOf(certificateManager).asymmetricKeyDetails?.modulusLength).eql(3072);
    });

    it("KA-3 generates an RSA key of the length that keyAlgorithm gives", async () => {
        const certificateManager = make("rsa", { keyAlgorithm: { type: "rsa", modulusLength: 3072 } });
        await certificateManager.initialize();

        should(certificateManager.keySize).eql(3072);
        should(await certificateManager.getPrivateKeyDescription()).eql({ type: "rsa", modulusLength: 3072 });
    });

    for (const namedCurve of ["prime256v1", "brainpoolP384r1"] as const) {
        it(`KA-4 generates a key on ${namedCurve} and makes a self-signed certificate with it`, async () => {
            const certificateManager = make(namedCurve, { keyAlgorithm: { type: "ec", namedCurve } });
            await certificateManager.initialize();

            should(certificateManager.keyAlgorithm).eql({ type: "ec", namedCurve });
            should(await certificateManager.getPrivateKeyDescription()).eql({ type: "ec", namedCurve });
            const privateKey = privateKeyOf(certificateManager);
            should(privateKey.asymmetricKeyType).eql("ec");
            should(privateKey.asymmetricKeyDetails?.namedCurve).eql(namedCurve);

            const certificateFile = path.join(certificateManager.rootDir, "own/certs/certificate.pem");
            await certificateManager.createSelfSignedCertificate({
                applicationUri: "urn:node-opcua:test:key-algorithm",
                dns: ["localhost"],
                ip: [],
                validity: 30,
                subject: "/CN=KeyAlgorithm",
                startDate: new Date(),
                outputFile: certificateFile
            });
            const certificate = new crypto.X509Certificate(fs.readFileSync(certificateFile, "utf-8"));
            should(certificate.publicKey.asymmetricKeyDetails?.namedCurve).eql(namedCurve);
            if (!certificate.verify(crypto.createPublicKey(privateKey))) {
                throw new Error(describeVerification(certificate, privateKey));
            }
        });
    }

    it("KA-5 has no keySize when it generates a key on a curve", () => {
        const certificateManager = make("no_key_size", { keyAlgorithm: { type: "ec", namedCurve: "secp384r1" } });
        should(() => certificateManager.keySize).throw(/keySize/);
    });

    it("KA-6 refuses keyAlgorithm together with keySize", () => {
        should(
            () =>
                new OPCUACertificateManager({
                    rootFolder: path.join(folder, "both"),
                    keyAlgorithm: { type: "ec", namedCurve: "prime256v1" },
                    keySize: 2048
                })
        ).throw(/keySize/);
    });

    it("KA-7 keeps the private key that the store already holds", async () => {
        const first = make("kept", { keyAlgorithm: { type: "ec", namedCurve: "prime256v1" } });
        await first.initialize();
        const before = fs.readFileSync(first.privateKey, "utf-8");
        await first.dispose();
        managers.splice(0);

        const second = make("kept", {});
        await second.initialize();

        should(fs.readFileSync(second.privateKey, "utf-8")).eql(before);
        should(await second.getPrivateKeyDescription()).eql({ type: "ec", namedCurve: "prime256v1" });
    });

    it("KA-8 refuses an RSA modulusLength that is not 2048, 3072 or 4096", () => {
        should(
            () =>
                new OPCUACertificateManager({
                    rootFolder: path.join(folder, "short"),
                    keyAlgorithm: { type: "rsa", modulusLength: 1024 } as unknown as { type: "rsa"; modulusLength: 2048 }
                })
        ).throw(/2048, 3072 or 4096/);
    });
});

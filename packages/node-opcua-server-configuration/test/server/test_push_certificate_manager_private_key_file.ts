import { createPrivateKey, createPublicKey } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { CertificateManager, OPCUACertificateManager, type OPCUACertificateManagerOptions } from "node-opcua-certificate-manager";
import { describeWithLeakDetector as describe } from "node-opcua-leak-detector";
import { StatusCodes } from "node-opcua-status-code";
import should from "should";
import { PushCertificateManagerServerImpl } from "../../dist/index.js";
import type { FileTransactionManager } from "../../dist/server/file_transaction_manager.js";
import { initializeHelpers, produceCertificateAndPrivateKey } from "../helpers/fake_certificate_authority.js";

const passphrase = "private-key-file-passphrase";
const applicationUri = "urn:NodeOPCUA-Server-private-key-file";
const nonce = Buffer.alloc(32, 1);

// Each check reads the key file itself, not through a certificate store.
describe("Testing Server Side PushCertificateManager: the file of a new private key", function (this: Mocha.Suite) {
    this.timeout(120000);

    let folder: string;
    let count = 0;

    before(async () => {
        await CertificateManager.disposeAll();
        folder = await initializeHelpers("PKF", 1);
    });
    after(async () => {
        await CertificateManager.disposeAll();
        CertificateManager.checkAllDisposed();
    });

    const newLocation = () => path.join(folder, `store${++count}`);
    const opcuaStore = (options: Partial<OPCUACertificateManagerOptions>) =>
        new OPCUACertificateManager({ rootFolder: newLocation(), automaticallyAcceptUnknownCertificate: true, ...options });

    async function setup(applicationGroup: CertificateManager) {
        const pushManager = new PushCertificateManagerServerImpl({ applicationGroup, applicationUri });
        await pushManager.initialize();
        const context = (pushManager as unknown as { _context: { fileTransactionManager: FileTransactionManager } })._context;
        const keyFile = applicationGroup.privateKey;
        return {
            pushManager,
            transaction: context.fileTransactionManager,
            keyFile,
            pemBefore: fs.readFileSync(keyFile, "utf8"),
            requestNewKey: () =>
                pushManager.createSigningRequest("DefaultApplicationGroup", "", "/CN=private-key-file", true, nonce),
            pushNewKey: async () => {
                const { certificate, privateKeyPEM } = await produceCertificateAndPrivateKey(folder, applicationUri);
                return await pushManager.updateCertificate("DefaultApplicationGroup", "", certificate, [], "PEM", privateKeyPEM);
            }
        };
    }
    const isEncrypted = (pem: string) => pem.startsWith("-----BEGIN ENCRYPTED PRIVATE KEY-----");

    function modeShouldBePrivate(file: string) {
        // Windows has no such file mode
        if (process.platform !== "win32") {
            should((fs.statSync(file).mode & 0o777).toString(8)).eql("600", file);
        }
    }
    /** the files with a private key below a folder */
    function keyFilesBelow(dir: string): string[] {
        return fs
            .readdirSync(dir, { recursive: true, withFileTypes: true })
            .filter((entry) => entry.isFile())
            .map((entry) => path.join(entry.parentPath, entry.name))
            .filter((file) => fs.readFileSync(file, "latin1").includes("PRIVATE KEY-----"));
    }

    const encryptedStores: { name: string; expected: string; options: Partial<OPCUACertificateManagerOptions> }[] = [
        { name: "RSA", expected: passphrase, options: { privateKeyPassphrase: passphrase } },
        {
            name: "P-256",
            expected: passphrase,
            options: { privateKeyPassphrase: passphrase, keyAlgorithm: { type: "ec", namedCurve: "prime256v1" } }
        },
        { name: "RSA, passphrase function", expected: passphrase, options: { privateKeyPassphrase: async () => passphrase } },
        { name: "RSA, empty passphrase", expected: "", options: { privateKeyPassphrase: "" } }
    ];

    for (const { name, expected, options } of encryptedStores) {
        it(`PKF-1 a new key made by CreateSigningRequest is written with the passphrase of the store (${name})`, async () => {
            const t = await setup(opcuaStore(options));
            should(isEncrypted(t.pemBefore)).eql(true);

            const result = await t.requestNewKey();
            should(result.statusCode).eql(StatusCodes.Good);

            // the transaction holds no other form of the key
            const pending = keyFilesBelow(await t.transaction.getTmpDir());
            should(pending.length).be.greaterThan(0);
            for (const file of pending) {
                should(isEncrypted(fs.readFileSync(file, "utf8"))).eql(true, file);
                modeShouldBePrivate(file);
            }
            should(fs.readFileSync(t.keyFile, "utf8")).eql(t.pemBefore);

            should(await t.pushManager.applyChanges()).eql(StatusCodes.Good);
            const pem = fs.readFileSync(t.keyFile, "utf8");
            should(isEncrypted(pem)).eql(true);
            should(pem).not.eql(t.pemBefore);
            modeShouldBePrivate(t.keyFile);
            // it is the key of the request
            const publicKey = createPublicKey(createPrivateKey({ key: pem, passphrase: expected }));
            should(publicKey.asymmetricKeyType).eql(name === "P-256" ? "ec" : "rsa");
            const spki = publicKey.export({ type: "spki", format: "der" });
            should((result.certificateSigningRequest as Buffer).includes(spki)).eql(true);
        });
    }

    for (const { name, expected, options } of encryptedStores.filter((s) => s.name !== "P-256")) {
        it(`PKF-2 a key given to UpdateCertificate is written with the passphrase of the store (${name})`, async () => {
            const t = await setup(opcuaStore(options));
            should((await t.pushNewKey()).statusCode).eql(StatusCodes.Good);
            should(await t.pushManager.applyChanges()).eql(StatusCodes.Good);
            const pem = fs.readFileSync(t.keyFile, "utf8");
            should(isEncrypted(pem)).eql(true);
            should(pem).not.eql(t.pemBefore);
            createPrivateKey({ key: pem, passphrase: expected }); // throws with another passphrase
            modeShouldBePrivate(t.keyFile);
        });
    }

    for (const operation of ["requestNewKey", "pushNewKey"] as const) {
        it(`PKF-3 a store without a passphrase takes a new key, in a private file (${operation})`, async () => {
            const t = await setup(new CertificateManager({ location: newLocation() }));
            should((await t[operation]()).statusCode).eql(StatusCodes.Good);
            should(await t.pushManager.applyChanges()).eql(StatusCodes.Good);
            const pem = fs.readFileSync(t.keyFile, "utf8");
            should(isEncrypted(pem)).eql(false);
            should(pem).not.eql(t.pemBefore);
            modeShouldBePrivate(t.keyFile);
        });

        it(`PKF-4 a store that does not give its passphrase keeps its key (${operation})`, async () => {
            // a plain CertificateManager has no accessor for the passphrase
            const t = await setup(new CertificateManager({ location: newLocation(), privateKeyPassphrase: passphrase }));
            should(isEncrypted(t.pemBefore)).eql(true);
            should((await t[operation]()).statusCode).eql(StatusCodes.BadNotSupported);
            should(await t.pushManager.applyChanges()).eql(StatusCodes.BadNothingToDo);
            should(fs.readFileSync(t.keyFile, "utf8")).eql(t.pemBefore);
        });
    }

    for (const operation of ["requestNewKey", "pushNewKey"] as const) {
        it(`PKF-5 a passphrase function that fails gives BadInternalError, and nothing is staged (${operation})`, async () => {
            let available = true;
            const privateKeyPassphrase = async () => {
                if (!available) {
                    throw new Error("the vault does not answer");
                }
                return passphrase;
            };
            const t = await setup(opcuaStore({ privateKeyPassphrase }));
            available = false;
            should((await t[operation]()).statusCode).eql(StatusCodes.BadInternalError);
            should(t.transaction.pendingTasksCount).eql(0);
            should(await t.pushManager.applyChanges()).eql(StatusCodes.BadNothingToDo);
            should(fs.readFileSync(t.keyFile, "utf8")).eql(t.pemBefore);
        });
    }

    it("PKF-6 a key that UpdateCertificate cannot stage ends the transaction", async () => {
        let available = true;
        const privateKeyPassphrase = async () => {
            if (!available) {
                throw new Error("the vault does not answer");
            }
            return passphrase;
        };
        const t = await setup(opcuaStore({ privateKeyPassphrase }));
        should((await t.requestNewKey()).statusCode).eql(StatusCodes.Good);
        available = false;
        should((await t.pushNewKey()).statusCode).eql(StatusCodes.BadInternalError);
        should(await t.pushManager.applyChanges()).eql(StatusCodes.BadNothingToDo);
        should(fs.readFileSync(t.keyFile, "utf8")).eql(t.pemBefore);
    });

    it("PKF-7 a store that does not give its passphrase takes no new key when its key file is absent", async () => {
        const t = await setup(new CertificateManager({ location: newLocation(), privateKeyPassphrase: passphrase }));
        fs.unlinkSync(t.keyFile);
        should((await t.requestNewKey()).statusCode).eql(StatusCodes.BadNotSupported);
        should(await t.pushManager.applyChanges()).eql(StatusCodes.BadNothingToDo);
        should(fs.existsSync(t.keyFile)).eql(false);
    });
});

Error.stackTraceLimit = Infinity;

import fs from "node:fs";
import path from "node:path";
import { AddressSpace, type UAObject, type UAVariable } from "node-opcua-address-space";
import { generateAddressSpace } from "node-opcua-address-space/nodeJS.js";
import { CertificateManager, OPCUACertificateManager } from "node-opcua-certificate-manager";
import {
    type Certificate,
    certificateMatchesPrivateKey,
    convertPEMtoDER,
    exploreCertificate,
    exploreCertificateSigningRequest,
    readCertificateChain,
    readPrivateKey
} from "node-opcua-crypto";
import { describeWithLeakDetector as describe } from "node-opcua-leak-detector";
import type { NodeId } from "node-opcua-nodeid";
import { nodesets } from "node-opcua-nodesets";
import { StatusCodes } from "node-opcua-status-code";
import should from "should";
import {
    eccCertificateTypes,
    installPushCertificateManagement,
    PushCertificateManagerServerImpl,
    rsaCertificateTypes
} from "../../dist/index.js";
import { initializeHelpers, produceCertificate } from "../helpers/fake_certificate_authority.js";

const p256Type = eccCertificateTypes.EccNistP256ApplicationCertificateType;
const p384Type = eccCertificateTypes.EccNistP384ApplicationCertificateType;
const rsaType = rsaCertificateTypes.RsaSha256ApplicationCertificateType;
const nonce = Buffer.alloc(32, 7);

describe("Testing PushCertificateManager with the second certificate of a store (a slot)", function (this: Mocha.Suite) {
    this.timeout(120000);

    let _folder: string;
    let counter = 0;

    before(async () => {
        await CertificateManager.disposeAll();
        _folder = await initializeHelpers("SSL", 1);
    });

    after(async () => {
        await CertificateManager.disposeAll();
        CertificateManager.checkAllDisposed();
    });

    /** A store with an RSA first certificate and a slot of EccNistP256 with a self-signed certificate. */
    async function makeManager() {
        const name = `application-${counter++}`;
        const applicationUri = `urn:NodeOPCUA-Server-SecondSlot-${name}`;
        const applicationGroup = new CertificateManager({
            location: path.join(_folder, name),
            slots: [{ certificateType: "EccNistP256" }]
        });
        const pushManager = new PushCertificateManagerServerImpl({ applicationGroup, applicationUri });
        await pushManager.initialize();
        await applicationGroup.createSelfSignedCertificate({
            applicationUri,
            subject: "/CN=first",
            dns: [],
            startDate: new Date(),
            validity: 365,
            outputFile: path.join(applicationGroup.rootDir, "own/certs/certificate.pem")
        });
        const slot = applicationGroup.getSlot("EccNistP256");
        if (!slot) {
            throw new Error("the store has no slot EccNistP256");
        }
        await slot.createSelfSignedCertificate({
            applicationUri,
            subject: "/CN=second",
            dns: [],
            startDate: new Date(),
            validity: 365
        });
        const firstCertificateFile = path.join(applicationGroup.rootDir, "own/certs/certificate.pem");
        return { applicationGroup, pushManager, slot, applicationUri, firstCertificateFile };
    }

    async function signRequest(certificateSigningRequest: Buffer | undefined): Promise<Certificate[]> {
        return await produceCertificate(_folder, certificateSigningRequest);
    }

    it("SS-1 CreateSigningRequest with the P-256 type gives a request over the key of the slot", async () => {
        const { applicationGroup, pushManager, slot } = await makeManager();

        const result = await pushManager.createSigningRequest("DefaultApplicationGroup", p256Type, "/CN=second");

        should(result.statusCode).eql(StatusCodes.Good);
        const request = exploreCertificateSigningRequest(result.certificateSigningRequest as Buffer);
        should(request.subjectPublicKeyInfo.algorithm).eql("prime256v1");
        const chain = await signRequest(result.certificateSigningRequest);
        should(certificateMatchesPrivateKey(chain[0], await slot.getPrivateKey())).eql(true);
        should(certificateMatchesPrivateKey(chain[0], await applicationGroup.getPrivateKey())).eql(false);
    });

    it("SS-2 UpdateCertificate and ApplyChanges with the P-256 type change the certificate of the slot only", async () => {
        const { applicationGroup, pushManager, slot, firstCertificateFile } = await makeManager();
        const firstCertificateBefore = await fs.promises.readFile(firstCertificateFile);
        const storeKeyBefore = await fs.promises.readFile(applicationGroup.privateKey);
        const slotKeyBefore = await fs.promises.readFile(slot.privateKey);

        const request = await pushManager.createSigningRequest("DefaultApplicationGroup", p256Type, null);
        should(request.statusCode).eql(StatusCodes.Good);
        const chain = await signRequest(request.certificateSigningRequest);

        const update = await pushManager.updateCertificate("DefaultApplicationGroup", p256Type, chain[0], chain.slice(1));
        should(update.statusCode).eql(StatusCodes.Good);
        should(update.applyChangesRequired).eql(true);
        should(await pushManager.applyChanges()).eql(StatusCodes.Good);

        // the slot file holds the new chain: the leaf, then its issuers
        const slotChain = readCertificateChain(slot.certificateFile);
        should(slotChain.map((c) => c.toString("hex"))).eql(chain.map((c) => c.toString("hex")));
        should(await slot.getStatus()).eql("issued");
        // the first certificate and the keys are not changed
        should((await fs.promises.readFile(firstCertificateFile)).equals(firstCertificateBefore)).eql(true);
        should((await fs.promises.readFile(applicationGroup.privateKey)).equals(storeKeyBefore)).eql(true);
        should((await fs.promises.readFile(slot.privateKey)).equals(slotKeyBefore)).eql(true);

        // GetCertificates gives the old RSA certificate and the new P-256 one
        const certificates = await pushManager.getCertificates("DefaultApplicationGroup");
        should(certificates.statusCode).eql(StatusCodes.Good);
        const typeIds = certificates.certificateTypeIds ?? [];
        should(typeIds.length).eql(2);
        should(Object.values(rsaCertificateTypes).some((t) => t.toString() === typeIds[0].toString())).eql(true);
        should(typeIds[1].toString()).eql(p256Type.toString());
        should(certificates.certificates?.[0].toString("hex")).eql(readCertificateChain(firstCertificateFile)[0].toString("hex"));
        should(certificates.certificates?.[1].toString("hex")).eql(chain[0].toString("hex"));
    });

    it("SS-3 a new key for the slot is on P-256 and replaces the key of the slot at ApplyChanges only", async () => {
        const { applicationGroup, pushManager, slot } = await makeManager();
        const slotKeyFileBefore = await fs.promises.readFile(slot.privateKey);
        const storeKeyBefore = await fs.promises.readFile(applicationGroup.privateKey);
        const keyBefore = await slot.getPrivateKey(); // the slot keeps this key until it is told to read it again

        const request = await pushManager.createSigningRequest("DefaultApplicationGroup", p256Type, "/CN=new-key", true, nonce);
        should(request.statusCode).eql(StatusCodes.Good);
        should(exploreCertificateSigningRequest(request.certificateSigningRequest as Buffer).subjectPublicKeyInfo.algorithm).eql(
            "prime256v1"
        );
        const chain = await signRequest(request.certificateSigningRequest);
        should(certificateMatchesPrivateKey(chain[0], keyBefore)).eql(false);

        // the key file of the slot is not changed before ApplyChanges
        should((await fs.promises.readFile(slot.privateKey)).equals(slotKeyFileBefore)).eql(true);

        const update = await pushManager.updateCertificate("DefaultApplicationGroup", p256Type, chain[0], chain.slice(1));
        should(update.statusCode).eql(StatusCodes.Good);
        should((await fs.promises.readFile(slot.privateKey)).equals(slotKeyFileBefore)).eql(true);

        should(await pushManager.applyChanges()).eql(StatusCodes.Good);

        should((await fs.promises.readFile(slot.privateKey)).equals(slotKeyFileBefore)).eql(false);
        should((await fs.promises.readFile(applicationGroup.privateKey)).equals(storeKeyBefore)).eql(true);
        if (process.platform !== "win32") {
            should((await fs.promises.stat(slot.privateKey)).mode & 0o777).eql(0o600);
        }
        // the slot gives the new key: it read its key file again
        const keyAfter = await slot.getPrivateKey();
        should(certificateMatchesPrivateKey(chain[0], keyAfter)).eql(true);
        should(await slot.getPrivateKeyDescription()).eql({ type: "ec", namedCurve: "prime256v1" });
    });

    it("SS-4 a type for which the group has no certificate gives BadNotSupported", async () => {
        const { pushManager, slot } = await makeManager();

        const request = await pushManager.createSigningRequest("DefaultApplicationGroup", p384Type, "/CN=p384");
        should(request.statusCode).eql(StatusCodes.BadNotSupported);
        const newKey = await pushManager.createSigningRequest("DefaultApplicationGroup", p384Type, "/CN=p384", true, nonce);
        should(newKey.statusCode).eql(StatusCodes.BadNotSupported);

        // a P-384 certificate, under the P-384 type: no slot holds that type
        const otherStore = new CertificateManager({
            location: path.join(_folder, `p384-${counter++}`),
            keyAlgorithm: { type: "ec", namedCurve: "secp384r1" }
        });
        await otherStore.initialize();
        const csrFile = await otherStore.createCertificateRequest({ applicationUri: "urn:p384", subject: "/CN=p384", dns: [] });
        const chain = await signRequest(await readRequest(csrFile));
        await otherStore.dispose();

        const update = await pushManager.updateCertificate("DefaultApplicationGroup", p384Type, chain[0], chain.slice(1));
        should(update.statusCode).eql(StatusCodes.BadNotSupported);
        should(update.applyChangesRequired).eql(false);
        should(await pushManager.applyChanges()).eql(StatusCodes.BadNothingToDo);
        should(await slot.getStatus()).eql("selfSigned");
    });

    it("SS-5 one transaction renews the first certificate and the slot, each with a new key of its own", async () => {
        const { applicationGroup, pushManager, slot, firstCertificateFile } = await makeManager();

        const rsaRequest = await pushManager.createSigningRequest("DefaultApplicationGroup", rsaType, "/CN=first", true, nonce);
        should(rsaRequest.statusCode).eql(StatusCodes.Good);
        const eccRequest = await pushManager.createSigningRequest("DefaultApplicationGroup", p256Type, "/CN=second", true, nonce);
        should(eccRequest.statusCode).eql(StatusCodes.Good);
        should(exploreCertificateSigningRequest(rsaRequest.certificateSigningRequest as Buffer).subjectPublicKeyInfo.algorithm).eql(
            "rsaEncryption"
        );
        const rsaChain = await signRequest(rsaRequest.certificateSigningRequest);
        const eccChain = await signRequest(eccRequest.certificateSigningRequest);

        // a certificate under the type of the other certificate is refused
        const crossed = await pushManager.updateCertificate("DefaultApplicationGroup", rsaType, eccChain[0], eccChain.slice(1));
        should(crossed.statusCode).eql(StatusCodes.BadCertificateInvalid);

        should(
            (await pushManager.updateCertificate("DefaultApplicationGroup", rsaType, rsaChain[0], rsaChain.slice(1))).statusCode
        ).eql(StatusCodes.Good);
        should(
            (await pushManager.updateCertificate("DefaultApplicationGroup", p256Type, eccChain[0], eccChain.slice(1))).statusCode
        ).eql(StatusCodes.Good);
        should(await pushManager.applyChanges()).eql(StatusCodes.Good);

        should(readCertificateChain(firstCertificateFile)[0].toString("hex")).eql(rsaChain[0].toString("hex"));
        should(readCertificateChain(slot.certificateFile)[0].toString("hex")).eql(eccChain[0].toString("hex"));
        should(certificateMatchesPrivateKey(eccChain[0], await slot.getPrivateKey())).eql(true);
        // the key file of the store holds the new RSA key
        const storeAfter = new CertificateManager({ location: applicationGroup.rootDir });
        try {
            await storeAfter.initialize();
            should(certificateMatchesPrivateKey(rsaChain[0], await storeAfter.getPrivateKey())).eql(true);
        } finally {
            await storeAfter.dispose();
        }
    });

    it("SS-6 a P-256 certificate over another key is refused, and nothing is staged", async () => {
        const { pushManager, slot, applicationUri } = await makeManager();
        const otherStore = new CertificateManager({
            location: path.join(_folder, `other-p256-${counter++}`),
            keyAlgorithm: { type: "ec", namedCurve: "prime256v1" }
        });
        await otherStore.initialize();
        const csrFile = await otherStore.createCertificateRequest({ applicationUri, subject: "/CN=other", dns: [] });
        const chain = await signRequest(await readRequest(csrFile));
        await otherStore.dispose();

        const update = await pushManager.updateCertificate("DefaultApplicationGroup", p256Type, chain[0], chain.slice(1));

        should(update.statusCode).eql(StatusCodes.BadSecurityChecksFailed);
        should(update.applyChangesRequired).eql(false);
        should(await pushManager.applyChanges()).eql(StatusCodes.BadNothingToDo);
        should(await slot.getStatus()).eql("selfSigned");
    });

    it("SS-7 the CertificateTypes property lists the RSA type and the P-256 type", async () => {
        const { applicationGroup, pushManager, applicationUri } = await makeManager();
        await pushManager.dispose();
        const addressSpace = AddressSpace.create();
        addressSpace.registerNamespace("Private");
        try {
            await generateAddressSpace(addressSpace, [nodesets.standard]);
            await installPushCertificateManagement(addressSpace, { applicationGroup, applicationUri });

            const serverConfiguration = addressSpace.rootFolder.objects.server.getChildByName("ServerConfiguration") as UAObject;
            const group = (serverConfiguration.getChildByName("CertificateGroups") as UAObject).getChildByName(
                "DefaultApplicationGroup"
            ) as UAObject;
            const property = group.getPropertyByName("CertificateTypes") as UAVariable;
            const types = property.readValue().value.value as NodeId[];
            should(types.map((t) => t.toString())).eql([rsaType.toString(), p256Type.toString()]);
        } finally {
            await addressSpace.shutdown();
            addressSpace.dispose();
        }
    });

    it("SS-8 a slot of a store with a private key passphrase takes no new key", async () => {
        const name = `application-passphrase-${counter++}`;
        const applicationUri = `urn:NodeOPCUA-Server-SecondSlot-${name}`;
        const applicationGroup = new OPCUACertificateManager({
            rootFolder: path.join(_folder, name),
            privateKeyPassphrase: "a passphrase of the test",
            slots: [{ certificateType: "EccNistP256" }]
        });
        const pushManager = new PushCertificateManagerServerImpl({ applicationGroup, applicationUri });
        await pushManager.initialize();
        const slot = applicationGroup.getSlot("EccNistP256");
        should(slot).not.be.undefined();
        const slotKeyFileBefore = await fs.promises.readFile(slot?.privateKey as string);

        const newKey = await pushManager.createSigningRequest("DefaultApplicationGroup", p256Type, "/CN=second", true, nonce);
        should(newKey.statusCode).eql(StatusCodes.BadNotSupported);

        // a renewal over the key of the slot is allowed: the slot signs the request with its own key
        const renewal = await pushManager.createSigningRequest("DefaultApplicationGroup", p256Type, "/CN=second");
        should(renewal.statusCode).eql(StatusCodes.Good);
        const renewed = await signRequest(renewal.certificateSigningRequest);
        should(certificateMatchesPrivateKey(renewed[0], await (slot as NonNullable<typeof slot>).getPrivateKey())).eql(true);

        // a certificate with its private key is refused too
        const otherStore = new CertificateManager({
            location: path.join(_folder, `other-key-${counter++}`),
            keyAlgorithm: { type: "ec", namedCurve: "prime256v1" }
        });
        await otherStore.initialize();
        const csrFile = await otherStore.createCertificateRequest({ applicationUri, subject: "/CN=other", dns: [] });
        const chain = await signRequest(await readRequest(csrFile));
        const privateKeyPEM = await fs.promises.readFile(otherStore.privateKey, "utf8");
        await otherStore.dispose();
        const update = await pushManager.updateCertificate(
            "DefaultApplicationGroup",
            p256Type,
            chain[0],
            chain.slice(1),
            "PEM",
            privateKeyPEM
        );
        should(update.statusCode).eql(StatusCodes.BadNotSupported);
        should(await pushManager.applyChanges()).eql(StatusCodes.BadNothingToDo);
        should((await fs.promises.readFile(slot?.privateKey as string)).equals(slotKeyFileBefore)).eql(true);
        await pushManager.dispose();
    });

    it("SS-9 a certificate type in the list given to the group, with no slot, gives BadNotSupported", async () => {
        const { applicationGroup, pushManager, applicationUri } = await makeManager();
        await pushManager.dispose();
        // the list of the group has the P-256 type, and the group is not told about the slot
        const listManager = new PushCertificateManagerServerImpl({
            applicationGroup,
            applicationUri,
            applicationGroupCertificateTypes: [rsaType]
        });
        const request = await listManager.createSigningRequest("DefaultApplicationGroup", p256Type, "/CN=second");
        should(request.statusCode).eql(StatusCodes.BadNotSupported);
        await listManager.dispose();
    });

    async function readRequest(csrFile: string): Promise<Buffer> {
        return convertPEMtoDER(await fs.promises.readFile(csrFile, "utf8"));
    }

    it("SS-10 the slot certificate keeps the ApplicationUri check of the first certificate", async () => {
        const { pushManager, slot } = await makeManager();
        const request = await pushManager.createSigningRequest("DefaultApplicationGroup", p256Type, "/CN=second");
        const chain = await signRequest(request.certificateSigningRequest);
        should(exploreCertificate(chain[0]).tbsCertificate.extensions?.subjectAltName?.uniformResourceIdentifier?.length).be.above(
            0
        );
        // a group whose server has another ApplicationUri refuses the certificate
        const otherUriManager = new PushCertificateManagerServerImpl({
            applicationGroup: (pushManager as unknown as { applicationGroup: CertificateManager }).applicationGroup,
            applicationUri: "urn:somebody:else"
        });
        const update = await otherUriManager.updateCertificate("DefaultApplicationGroup", p256Type, chain[0], chain.slice(1));
        should(update.statusCode).eql(StatusCodes.BadCertificateUriInvalid);
        should(await slot.getStatus()).eql("selfSigned");
        await otherUriManager.dispose();
    });

    it("SS-11 a P-256 key given to UpdateCertificate goes to the key file of the slot only", async () => {
        const { applicationGroup, pushManager, slot, applicationUri } = await makeManager();
        const storeKeyBefore = await fs.promises.readFile(applicationGroup.privateKey);
        // Given a certificate and its key, made outside the server
        const other = new CertificateManager({
            location: path.join(_folder, `other-${counter++}`),
            keyAlgorithm: { type: "ec", namedCurve: "prime256v1" }
        });
        await other.initialize();
        const certificateFile = path.join(other.rootDir, "own/certs/certificate.pem");
        await other.createSelfSignedCertificate({
            applicationUri,
            subject: "/CN=given",
            dns: [],
            startDate: new Date(),
            validity: 365,
            outputFile: certificateFile
        });
        const certificate = readCertificateChain(certificateFile)[0];
        const givenKey = await fs.promises.readFile(other.privateKey, "utf8");

        const update = await pushManager.updateCertificate("DefaultApplicationGroup", p256Type, certificate, [], "PEM", givenKey);
        should(update.statusCode).eql(StatusCodes.Good);
        should(await pushManager.applyChanges()).eql(StatusCodes.Good);

        should(certificateMatchesPrivateKey(certificate, readPrivateKey(slot.privateKey))).eql(true);
        if (process.platform !== "win32") {
            should((await fs.promises.stat(slot.privateKey)).mode & 0o777).eql(0o600);
        }
        should((await fs.promises.readFile(applicationGroup.privateKey)).equals(storeKeyBefore)).eql(true);
    });
});

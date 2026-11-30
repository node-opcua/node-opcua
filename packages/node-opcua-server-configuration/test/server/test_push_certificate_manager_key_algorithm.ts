Error.stackTraceLimit = Infinity;

import fs from "node:fs";
import path from "node:path";
import { AddressSpace, type UAObject, type UAVariable } from "node-opcua-address-space";
import { generateAddressSpace } from "node-opcua-address-space/nodeJS.js";
import { CertificateManager } from "node-opcua-certificate-manager";
import { exploreCertificateSigningRequest, readCertificateChain } from "node-opcua-crypto";
import { describeWithLeakDetector as describe } from "node-opcua-leak-detector";
import type { NodeId } from "node-opcua-nodeid";
import { nodesets } from "node-opcua-nodesets";
import type { PrivateKeyAlgorithm } from "node-opcua-pki";
import { StatusCodes } from "node-opcua-status-code";
import should from "should";
import {
    eccCertificateTypes,
    installPushCertificateManagement,
    PushCertificateManagerServerImpl,
    rsaCertificateTypes
} from "../../dist/index.js";
import { initializeHelpers } from "../helpers/fake_certificate_authority.js";

describe("Testing Server Side PushCertificateManager: the new private key follows the keyAlgorithm of the store", function (this: Mocha.Suite) {
    this.timeout(120000);

    let _folder: string;

    before(async () => {
        await CertificateManager.disposeAll();
        _folder = await initializeHelpers("KAL", 1);
    });

    after(async () => {
        await CertificateManager.disposeAll();
        CertificateManager.checkAllDisposed();
    });

    const cases: { name: string; keyAlgorithm: PrivateKeyAlgorithm; algorithm: string }[] = [
        { name: "rsa3072", keyAlgorithm: { type: "rsa", modulusLength: 3072 }, algorithm: "rsaEncryption" },
        { name: "prime256v1", keyAlgorithm: { type: "ec", namedCurve: "prime256v1" }, algorithm: "prime256v1" },
        { name: "brainpoolP384r1", keyAlgorithm: { type: "ec", namedCurve: "brainpoolP384r1" }, algorithm: "brainpoolP384r1" }
    ];

    for (const { name, keyAlgorithm, algorithm } of cases) {
        it(`KAL-1 createSigningRequest with regeneratePrivateKey makes a new key: ${name}`, async () => {
            // Given an application store that generates this key
            const applicationGroup = new CertificateManager({
                location: path.join(_folder, `application-${name}`),
                keyAlgorithm
            });
            const pushManager = new PushCertificateManagerServerImpl({
                applicationGroup,
                applicationUri: `urn:NodeOPCUA-Server-${name}`
            });
            await pushManager.initialize();
            const keyBefore = await applicationGroup.getPrivateKeyDescription();
            should(keyBefore).eql(keyAlgorithm);

            // When a signing request is asked with a new private key
            const result = await pushManager.createSigningRequest(
                "DefaultApplicationGroup",
                "",
                `/O=NodeOPCUA/CN=urn:NodeOPCUA-Server-${name}`,
                true,
                Buffer.alloc(32, 1)
            );

            // Then the request carries a key of the kind the store generates
            should(result.statusCode).eql(StatusCodes.Good);
            should(result.certificateSigningRequest).be.instanceOf(Buffer);
            const request = exploreCertificateSigningRequest(result.certificateSigningRequest as Buffer);
            should(request.subjectPublicKeyInfo.algorithm).eql(algorithm);

            // And the new key is the one of the temporary store, of the same kind
            const context = (pushManager as unknown as { _context: { tmpCertificateManager?: CertificateManager } })._context;
            should(context.tmpCertificateManager).not.be.undefined();
            should(await context.tmpCertificateManager?.getPrivateKeyDescription()).eql(keyAlgorithm);

            await pushManager.applyChanges();
        });
    }

    it("KAL-2 createSigningRequest without regeneratePrivateKey signs with the key on a curve of the store", async () => {
        const applicationGroup = new CertificateManager({
            location: path.join(_folder, "application-renew"),
            keyAlgorithm: { type: "ec", namedCurve: "secp384r1" }
        });
        const pushManager = new PushCertificateManagerServerImpl({
            applicationGroup,
            applicationUri: "urn:NodeOPCUA-Server-renew"
        });
        await pushManager.initialize();

        const result = await pushManager.createSigningRequest(
            "DefaultApplicationGroup",
            "",
            "/O=NodeOPCUA/CN=urn:NodeOPCUA-Server-renew"
        );

        should(result.statusCode).eql(StatusCodes.Good);
        const request = exploreCertificateSigningRequest(result.certificateSigningRequest as Buffer);
        should(request.subjectPublicKeyInfo.algorithm).eql("secp384r1");
        should(request.signatureAlgorithm?.identifier).eql("ecdsaWithSHA384");
    });

    for (const namedCurve of ["prime256v1", "brainpoolP256r1"] as const) {
        it(`KAL-3 a key on ${namedCurve} does not go with an RSA certificate type`, async () => {
            const applicationUri = `urn:NodeOPCUA-Server-type-${namedCurve}`;
            const applicationGroup = new CertificateManager({
                location: path.join(_folder, `application-type-${namedCurve}`),
                keyAlgorithm: { type: "ec", namedCurve }
            });
            const pushManager = new PushCertificateManagerServerImpl({ applicationGroup, applicationUri });
            await pushManager.initialize();
            const rsaType = rsaCertificateTypes.RsaSha256ApplicationCertificateType;

            // CreateSigningRequest refuses the type, for the key in use and for a new key
            const renew = await pushManager.createSigningRequest("DefaultApplicationGroup", rsaType, "/CN=type");
            should(renew.statusCode).eql(StatusCodes.BadNotSupported);
            const newKey = await pushManager.createSigningRequest(
                "DefaultApplicationGroup",
                rsaType,
                "/CN=type",
                true,
                Buffer.alloc(32, 1)
            );
            should(newKey.statusCode).eql(StatusCodes.BadNotSupported);

            // UpdateCertificate refuses a certificate on the curve under that type,
            // and goes past the type check when no type is given
            const certificateFile = path.join(_folder, `certificate-type-${namedCurve}.pem`);
            await applicationGroup.createSelfSignedCertificate({
                applicationUri,
                dns: [],
                ip: [],
                validity: 30,
                subject: "/CN=type",
                startDate: new Date(),
                outputFile: certificateFile
            });
            const certificate = readCertificateChain(certificateFile)[0];
            const refused = await pushManager.updateCertificate("DefaultApplicationGroup", rsaType, certificate, []);
            should(refused.statusCode).eql(StatusCodes.BadCertificateInvalid);
            const noType = await pushManager.updateCertificate("DefaultApplicationGroup", "", certificate, []);
            should(noType.statusCode).not.eql(StatusCodes.BadCertificateInvalid);
            await pushManager.applyChanges();
        });
    }

    const typeOfCurve = [
        { namedCurve: "prime256v1", type: eccCertificateTypes.EccNistP256ApplicationCertificateType },
        { namedCurve: "secp384r1", type: eccCertificateTypes.EccNistP384ApplicationCertificateType },
        { namedCurve: "brainpoolP256r1", type: eccCertificateTypes.EccBrainpoolP256r1ApplicationCertificateType },
        { namedCurve: "brainpoolP384r1", type: eccCertificateTypes.EccBrainpoolP384r1ApplicationCertificateType }
    ] as const;

    typeOfCurve.forEach(({ namedCurve, type }, index) => {
        it(`KAL-4 a group with no list of types takes the certificate type of its curve: ${namedCurve}`, async () => {
            const applicationUri = `urn:NodeOPCUA-Server-curve-type-${namedCurve}`;
            const applicationGroup = new CertificateManager({
                location: path.join(_folder, `application-curve-type-${namedCurve}`),
                keyAlgorithm: { type: "ec", namedCurve }
            });
            const pushManager = new PushCertificateManagerServerImpl({ applicationGroup, applicationUri });
            await pushManager.initialize();
            const typeOfAnotherCurve = typeOfCurve[(index + 1) % typeOfCurve.length].type;

            // CreateSigningRequest takes the type of the curve, for the key in use and for a new key
            const renew = await pushManager.createSigningRequest("DefaultApplicationGroup", type, "/CN=curve");
            should(renew.statusCode).eql(StatusCodes.Good);
            const request = exploreCertificateSigningRequest(renew.certificateSigningRequest as Buffer);
            should(request.subjectPublicKeyInfo.algorithm).eql(namedCurve);
            const newKey = await pushManager.createSigningRequest(
                "DefaultApplicationGroup",
                type,
                "/CN=curve",
                true,
                Buffer.alloc(32, 1)
            );
            should(newKey.statusCode).eql(StatusCodes.Good);
            await pushManager.applyChanges();

            // and refuses the type of another curve, and the type that is the parent of all of them
            for (const otherType of [typeOfAnotherCurve, eccCertificateTypes.EccApplicationCertificateType]) {
                const refused = await pushManager.createSigningRequest("DefaultApplicationGroup", otherType, "/CN=curve");
                should(refused.statusCode).eql(StatusCodes.BadNotSupported);
            }

            // UpdateCertificate takes a certificate on the curve under the type of the curve only
            const certificateFile = path.join(_folder, `certificate-curve-type-${namedCurve}.pem`);
            await applicationGroup.createSelfSignedCertificate({
                applicationUri,
                dns: [],
                ip: [],
                validity: 30,
                subject: "/CN=curve",
                startDate: new Date(),
                outputFile: certificateFile
            });
            const certificate = readCertificateChain(certificateFile)[0];
            const accepted = await pushManager.updateCertificate("DefaultApplicationGroup", type, certificate, []);
            should(accepted.statusCode).not.eql(StatusCodes.BadCertificateInvalid);
            await pushManager.applyChanges();
            const refused = await pushManager.updateCertificate("DefaultApplicationGroup", typeOfAnotherCurve, certificate, []);
            should(refused.statusCode).eql(StatusCodes.BadCertificateInvalid);
        });
    });

    it("KAL-5 a key on a curve that has no certificate type is renewed with no type only", async () => {
        const applicationGroup = new CertificateManager({
            location: path.join(_folder, "application-no-type"),
            keyAlgorithm: { type: "ec", namedCurve: "secp521r1" }
        });
        const pushManager = new PushCertificateManagerServerImpl({
            applicationGroup,
            applicationUri: "urn:NodeOPCUA-Server-no-type"
        });
        await pushManager.initialize();

        for (const type of Object.values(eccCertificateTypes)) {
            const refused = await pushManager.createSigningRequest("DefaultApplicationGroup", type, "/CN=no-type");
            should(refused.statusCode).eql(StatusCodes.BadNotSupported);
        }
        const noType = await pushManager.createSigningRequest("DefaultApplicationGroup", "", "/CN=no-type");
        should(noType.statusCode).eql(StatusCodes.Good);
    });

    it("KAL-6 a list of types given for the group is used as it is", async () => {
        // Given a group on a curve whose list has the RSA types only
        const applicationGroup = new CertificateManager({
            location: path.join(_folder, "application-given-list"),
            keyAlgorithm: { type: "ec", namedCurve: "prime256v1" }
        });
        const pushManager = new PushCertificateManagerServerImpl({
            applicationGroup,
            applicationUri: "urn:NodeOPCUA-Server-given-list",
            applicationGroupCertificateTypes: Object.values(rsaCertificateTypes)
        });
        await pushManager.initialize();

        // Then the type of the curve is not in the list, and an RSA type does not go with the key
        for (const type of [
            eccCertificateTypes.EccNistP256ApplicationCertificateType,
            rsaCertificateTypes.RsaSha256ApplicationCertificateType
        ]) {
            const refused = await pushManager.createSigningRequest("DefaultApplicationGroup", type, "/CN=given-list");
            should(refused.statusCode).eql(StatusCodes.BadNotSupported);
        }
    });

    it("KAL-7 a private key on a curve enters a store only if the store generates a key on a curve", async () => {
        // Given a certificate and its private key, on a curve
        const applicationUri = "urn:NodeOPCUA-Server-pushed-key";
        const source = new CertificateManager({
            location: path.join(_folder, "application-pushed-key-source"),
            keyAlgorithm: { type: "ec", namedCurve: "prime256v1" }
        });
        await source.initialize();
        const certificateFile = path.join(_folder, "certificate-pushed-key.pem");
        await source.createSelfSignedCertificate({
            applicationUri,
            dns: [],
            ip: [],
            validity: 30,
            subject: "/CN=pushed",
            startDate: new Date(),
            outputFile: certificateFile
        });
        const certificate = readCertificateChain(certificateFile)[0];
        const privateKey = fs.readFileSync(source.privateKey, "utf-8");
        const type = eccCertificateTypes.EccNistP256ApplicationCertificateType;

        async function push(name: string, keyAlgorithm: PrivateKeyAlgorithm, certificateTypeId: NodeId | string) {
            const applicationGroup = new CertificateManager({
                location: path.join(_folder, `application-pushed-key-${name}`),
                keyAlgorithm
            });
            const pushManager = new PushCertificateManagerServerImpl({ applicationGroup, applicationUri });
            await pushManager.initialize();
            const result = await pushManager.updateCertificate(
                "DefaultApplicationGroup",
                certificateTypeId,
                certificate,
                [],
                "PEM",
                privateKey
            );
            if (result.statusCode.isGood()) {
                await pushManager.applyChanges();
            }
            return { statusCode: result.statusCode, key: fs.readFileSync(applicationGroup.privateKey, "utf-8").trim() };
        }

        // Then a store that generates an RSA key refuses them, with the type of the curve and with no type
        for (const [name, certificateTypeId] of [
            ["rsa-typed", type],
            ["rsa-no-type", ""]
        ] as const) {
            const refused = await push(name, { type: "rsa", modulusLength: 2048 }, certificateTypeId);
            should(refused.statusCode).eql(StatusCodes.BadNotSupported);
            should(refused.key).not.eql(privateKey.trim());
        }
        // And a store that generates a key on a curve takes them
        const accepted = await push("curve", { type: "ec", namedCurve: "secp384r1" }, type);
        should(accepted.statusCode).eql(StatusCodes.Good);
        should(accepted.key).eql(privateKey.trim());
    });

    it("KAL-8 the types of Curve25519 and Curve448 do not go with a key on a NIST curve", async () => {
        // Given a group whose list has all the ECC types
        const applicationGroup = new CertificateManager({
            location: path.join(_folder, "application-other-curves"),
            keyAlgorithm: { type: "ec", namedCurve: "prime256v1" }
        });
        const pushManager = new PushCertificateManagerServerImpl({
            applicationGroup,
            applicationUri: "urn:NodeOPCUA-Server-other-curves",
            applicationGroupCertificateTypes: Object.values(eccCertificateTypes)
        });
        await pushManager.initialize();

        for (const type of [
            eccCertificateTypes.EccCurve25519ApplicationCertificateType,
            eccCertificateTypes.EccCurve448ApplicationCertificateType
        ]) {
            const refused = await pushManager.createSigningRequest("DefaultApplicationGroup", type, "/CN=other");
            should(refused.statusCode).eql(StatusCodes.BadNotSupported);
        }
        // the parent of the ECC types takes a key on any curve
        const parent = await pushManager.createSigningRequest(
            "DefaultApplicationGroup",
            eccCertificateTypes.EccApplicationCertificateType,
            "/CN=other"
        );
        should(parent.statusCode).eql(StatusCodes.Good);
    });

    it("KAL-9 UpdateCertificate refuses a certificate type that is not a NodeId", async () => {
        const applicationUri = "urn:NodeOPCUA-Server-bad-type";
        const applicationGroup = new CertificateManager({ location: path.join(_folder, "application-bad-type") });
        const pushManager = new PushCertificateManagerServerImpl({ applicationGroup, applicationUri });
        await pushManager.initialize();
        const certificateFile = path.join(_folder, "certificate-bad-type.pem");
        await applicationGroup.createSelfSignedCertificate({
            applicationUri,
            dns: [],
            ip: [],
            validity: 30,
            subject: "/CN=bad-type",
            startDate: new Date(),
            outputFile: certificateFile
        });
        const certificate = readCertificateChain(certificateFile)[0];

        const refused = await pushManager.updateCertificate("DefaultApplicationGroup", "ns=0;x=not-a-node-id", certificate, []);
        should(refused.statusCode).eql(StatusCodes.BadCertificateInvalid);
    });

    it("KAL-10 the CertificateTypes property of DefaultApplicationGroup holds the type of the key in use", async () => {
        // Given a store whose key is on secp384r1
        const applicationGroup = new CertificateManager({
            location: path.join(_folder, "application-property"),
            keyAlgorithm: { type: "ec", namedCurve: "secp384r1" }
        });
        await applicationGroup.initialize();
        const addressSpace = AddressSpace.create();
        addressSpace.registerNamespace("Private");
        try {
            await generateAddressSpace(addressSpace, [nodesets.standard]);

            // When push certificate management is installed
            await installPushCertificateManagement(addressSpace, {
                applicationGroup,
                applicationUri: "urn:NodeOPCUA-Server-property"
            });

            // Then the property holds the certificate type of the curve
            const serverConfiguration = addressSpace.rootFolder.objects.server.getChildByName("ServerConfiguration") as UAObject;
            const group = (serverConfiguration.getChildByName("CertificateGroups") as UAObject).getChildByName(
                "DefaultApplicationGroup"
            ) as UAObject;
            const property = group.getPropertyByName("CertificateTypes") as UAVariable;
            const types = property.readValue().value.value as NodeId[];
            should(types.map((t) => t.toString())).eql([eccCertificateTypes.EccNistP384ApplicationCertificateType.toString()]);
        } finally {
            await addressSpace.shutdown();
            addressSpace.dispose();
        }
    });
});

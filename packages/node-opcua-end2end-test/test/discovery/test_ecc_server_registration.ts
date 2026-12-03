import fs from "node:fs";
import os from "node:os";
import {
    type EndpointDescription,
    findServers,
    MessageSecurityMode,
    nodesets,
    OPCUACertificateManager,
    OPCUADiscoveryServer,
    OPCUAServer,
    RegisterServerMethod,
    SecurityPolicy
} from "node-opcua";
import { CertificatePurpose, createSelfSignedCertificate, generatePrivateKey, privateKeyToPEM } from "node-opcua-crypto";
import { exploreCertificate, split_der } from "node-opcua-crypto/web";
import { describeWithLeakDetector as describe } from "node-opcua-leak-detector";
import should from "should";
import "mocha";
import { scratch } from "../../test_helpers/paths.js";

const portDiscovery = 5885;
const portServer = 5886;

/** a self-signed application certificate with a key on the curve P-256, in two files of `folder` */
async function makeCurveIdentity(folder: string, name: string) {
    const applicationUri = `urn:ecc-registration-test:${name}`;
    const cryptoKey = await generatePrivateKey({ type: "ec", namedCurve: "prime256v1" } as never);
    const { privPem } = await privateKeyToPEM(cryptoKey);
    const { cert } = await createSelfSignedCertificate({
        privateKey: cryptoKey,
        subject: `CN=ecc-registration-test-${name}`,
        applicationUri,
        dns: [os.hostname(), "localhost"],
        purpose: CertificatePurpose.ForApplication
    });
    const certificateFile = `${folder}/${name}_certificate.pem`;
    const privateKeyFile = `${folder}/${name}_private_key.pem`;
    fs.writeFileSync(certificateFile, cert);
    fs.writeFileSync(privateKeyFile, privPem);
    return { applicationUri, certificateFile, privateKeyFile };
}

/** the family of the key of the first certificate of an endpoint description: "rsa" or "ec" */
function keyTypeOf(endpoint: EndpointDescription): string {
    const leaf = split_der(endpoint.serverCertificate as Buffer)[0];
    return exploreCertificate(leaf).tbsCertificate.subjectPublicKeyInfo.keyType ?? "";
}

describe("a discovery server with an RSA certificate and a policy for a key on a curve (experimental)", function (this: Mocha.Suite) {
    this.timeout(120 * 1000);

    const tmpFolder = scratch("tmp_ecc_server_registration");
    let discoveryServer: OPCUADiscoveryServer;
    let discoveryCertificateManager: OPCUACertificateManager;
    let userCertificateManager: OPCUACertificateManager;
    /** the policy of each SecureChannel that the discovery server opens */
    const policiesOfChannels: string[] = [];

    before(async () => {
        fs.rmSync(tmpFolder, { recursive: true, force: true });
        fs.mkdirSync(tmpFolder, { recursive: true });

        discoveryCertificateManager = new OPCUACertificateManager({
            rootFolder: `${tmpFolder}/discovery-pki`,
            automaticallyAcceptUnknownCertificate: true
        });
        await discoveryCertificateManager.initialize();
        const discoveryCertificateFile = `${tmpFolder}/discovery_certificate.pem`;
        const discoveryApplicationUri = "urn:ecc-registration-test:discovery";
        await discoveryCertificateManager.createSelfSignedCertificate({
            applicationUri: discoveryApplicationUri,
            dns: [os.hostname(), "localhost"],
            outputFile: discoveryCertificateFile,
            subject: "/CN=ecc-registration-test-discovery",
            startDate: new Date(),
            validity: 365
        });

        // an RSA policy and a policy for a key on a curve with SignAndEncrypt, and None for GetEndpoints
        discoveryServer = new OPCUADiscoveryServer({
            port: portDiscovery,
            serverInfo: { applicationUri: discoveryApplicationUri, productUri: "ecc-registration-test-discovery" },
            certificateFile: discoveryCertificateFile,
            serverCertificateManager: discoveryCertificateManager,
            securityPolicies: [SecurityPolicy.None, SecurityPolicy.Basic256Sha256, SecurityPolicy.ECC_nistP256_AesGcm],
            securityModes: [MessageSecurityMode.None, MessageSecurityMode.SignAndEncrypt]
        });
        await discoveryServer.start();
        for (const endpoint of discoveryServer.endpoints) {
            endpoint.on("newChannel", (channel: { securityPolicy: string; once(event: "open", listener: () => void): void }) => {
                channel.once("open", () => policiesOfChannels.push(channel.securityPolicy));
            });
        }
        userCertificateManager = new OPCUACertificateManager({ rootFolder: `${tmpFolder}/user-pki` });
    });
    after(async () => {
        await discoveryServer?.shutdown();
        discoveryCertificateManager?.dispose();
        userCertificateManager?.dispose();
    });

    /** start `server`, wait until it has registered, and return the policies of the channels opened meanwhile */
    async function registerAndCollectPolicies(server: OPCUAServer, applicationUri: string): Promise<string[]> {
        policiesOfChannels.length = 0;
        const registered = new Promise<void>((resolve) => server.once("serverRegistered", () => resolve()));
        await server.start();
        await registered;
        const policies = [...policiesOfChannels];
        const { servers } = await findServers(discoveryServer.getEndpointUrl());
        should(servers.map((s) => s.applicationUri)).containEql(applicationUri);
        return policies;
    }

    it("ECCREG-1 the discovery server offers each policy with a certificate of its family", () => {
        const descriptions = discoveryServer.endpoints.flatMap((endpoint) => endpoint.endpointDescriptions());
        const keyTypesOf = (policy: SecurityPolicy) => [
            ...new Set(descriptions.filter((d) => d.securityPolicyUri === policy).map(keyTypeOf))
        ];
        should(keyTypesOf(SecurityPolicy.ECC_nistP256_AesGcm)).eql(["ec"]);
        should(keyTypesOf(SecurityPolicy.Basic256Sha256)).eql(["rsa"]);
    });

    it("ECCREG-2 a server with a key on a curve registers through the endpoint of ECC_nistP256_AesGcm", async () => {
        const serverCertificateManager = new OPCUACertificateManager({
            rootFolder: `${tmpFolder}/ec-server-pki`,
            automaticallyAcceptUnknownCertificate: true
        });
        const identity = await makeCurveIdentity(tmpFolder, "ec-server");
        const server = new OPCUAServer({
            port: portServer,
            nodeset_filename: [nodesets.standard],
            serverCertificateManager,
            userCertificateManager,
            certificateFile: identity.certificateFile,
            privateKeyFile: identity.privateKeyFile,
            serverInfo: { applicationUri: identity.applicationUri, productUri: "ecc-registration-test-ec-server" },
            securityPolicies: [SecurityPolicy.ECC_nistP256_AesGcm],
            securityModes: [MessageSecurityMode.SignAndEncrypt],
            registerServerMethod: RegisterServerMethod.LDS,
            discoveryServerEndpointUrl: discoveryServer.getEndpointUrl()
        });
        try {
            const policies = await registerAndCollectPolicies(server, identity.applicationUri);
            should(policies).containEql(SecurityPolicy.ECC_nistP256_AesGcm);
            should(policies).not.containEql(SecurityPolicy.Basic256Sha256);
        } finally {
            await server.shutdown();
            serverCertificateManager.dispose();
        }
    });

    it("ECCREG-3 a server with an RSA key registers through the endpoint of Basic256Sha256", async () => {
        const serverCertificateManager = new OPCUACertificateManager({
            rootFolder: `${tmpFolder}/rsa-server-pki`,
            automaticallyAcceptUnknownCertificate: true
        });
        const applicationUri = "urn:ecc-registration-test:rsa-server";
        const server = new OPCUAServer({
            port: portServer,
            nodeset_filename: [nodesets.standard],
            serverCertificateManager,
            userCertificateManager,
            serverInfo: { applicationUri, productUri: "ecc-registration-test-rsa-server" },
            securityPolicies: [SecurityPolicy.Basic256Sha256],
            securityModes: [MessageSecurityMode.SignAndEncrypt],
            registerServerMethod: RegisterServerMethod.LDS,
            discoveryServerEndpointUrl: discoveryServer.getEndpointUrl()
        });
        try {
            const policies = await registerAndCollectPolicies(server, applicationUri);
            should(policies).containEql(SecurityPolicy.Basic256Sha256);
            should(policies).not.containEql(SecurityPolicy.ECC_nistP256_AesGcm);
        } finally {
            await server.shutdown();
            serverCertificateManager.dispose();
        }
    });
});

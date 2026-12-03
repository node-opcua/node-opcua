import fs from "node:fs";
import os from "node:os";
import {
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

describe("a server with a key on a curve registers with a discovery server (experimental)", function (this: Mocha.Suite) {
    this.timeout(120 * 1000);

    const tmpFolder = scratch("tmp_ecc_server_registration");
    let discoveryServer: OPCUADiscoveryServer;
    let discoveryCertificateManager: OPCUACertificateManager;
    let serverCertificateManager: OPCUACertificateManager;
    let userCertificateManager: OPCUACertificateManager;

    before(async () => {
        fs.rmSync(tmpFolder, { recursive: true, force: true });
        fs.mkdirSync(tmpFolder, { recursive: true });

        discoveryCertificateManager = new OPCUACertificateManager({
            rootFolder: `${tmpFolder}/discovery-pki`,
            automaticallyAcceptUnknownCertificate: true
        });
        await discoveryCertificateManager.initialize();
        const discovery = await makeCurveIdentity(tmpFolder, "discovery");

        // a discovery server whose certificate has a key on a curve: the endpoint of
        // ECC_nistP256_AesGcm with SignAndEncrypt, and the endpoint None for GetEndpoints
        discoveryServer = new OPCUADiscoveryServer({
            port: portDiscovery,
            serverInfo: { applicationUri: discovery.applicationUri, productUri: "ecc-registration-test-discovery" },
            certificateFile: discovery.certificateFile,
            privateKeyFile: discovery.privateKeyFile,
            serverCertificateManager: discoveryCertificateManager,
            securityPolicies: [SecurityPolicy.None, SecurityPolicy.ECC_nistP256_AesGcm],
            securityModes: [MessageSecurityMode.None, MessageSecurityMode.SignAndEncrypt]
        });
        await discoveryServer.start();

        serverCertificateManager = new OPCUACertificateManager({
            rootFolder: `${tmpFolder}/server-pki`,
            automaticallyAcceptUnknownCertificate: true
        });
        userCertificateManager = new OPCUACertificateManager({ rootFolder: `${tmpFolder}/user-pki` });
    });
    after(async () => {
        await discoveryServer?.shutdown();
        discoveryCertificateManager?.dispose();
        serverCertificateManager?.dispose();
        userCertificateManager?.dispose();
    });

    it("ECCREG-1 the server registers through the endpoint of a policy for its key, and the discovery server lists it", async () => {
        // the policy of each SecureChannel that the discovery server opens
        const policiesOfChannels: string[] = [];
        for (const endpoint of discoveryServer.endpoints) {
            endpoint.on("newChannel", (channel: { securityPolicy: string; once(event: "open", listener: () => void): void }) => {
                channel.once("open", () => policiesOfChannels.push(channel.securityPolicy));
            });
        }

        const identity = await makeCurveIdentity(tmpFolder, "server");
        const server = new OPCUAServer({
            port: portServer,
            nodeset_filename: [nodesets.standard],
            serverCertificateManager,
            userCertificateManager,
            certificateFile: identity.certificateFile,
            privateKeyFile: identity.privateKeyFile,
            serverInfo: { applicationUri: identity.applicationUri, productUri: "ecc-registration-test-server" },
            securityPolicies: [SecurityPolicy.ECC_nistP256_AesGcm],
            securityModes: [MessageSecurityMode.SignAndEncrypt],
            registerServerMethod: RegisterServerMethod.LDS,
            discoveryServerEndpointUrl: discoveryServer.getEndpointUrl()
        });
        try {
            const registered = new Promise<void>((resolve) => server.once("serverRegistered", () => resolve()));
            await server.start();
            await registered;

            const { servers } = await findServers(discoveryServer.getEndpointUrl());
            should(servers.map((s) => s.applicationUri)).containEql(identity.applicationUri);
            // GetEndpoints goes through None, and the registration through the policy for the key
            should(policiesOfChannels).containEql(SecurityPolicy.ECC_nistP256_AesGcm);
        } finally {
            await server.shutdown();
        }
    });
});

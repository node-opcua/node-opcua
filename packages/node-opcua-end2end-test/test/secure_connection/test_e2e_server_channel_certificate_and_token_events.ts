/**
 * The server raises "certificateRefused" when it refuses the certificate of a
 * client during OpenSecureChannel, and "securityTokenRenewed" when a client
 * renews the security token of an open channel.
 */
import fs from "node:fs";
import path from "node:path";
import {
    type ChannelSecurityToken,
    get_empty_nodeset_filename,
    MessageSecurityMode,
    OPCUACertificateManager,
    OPCUAClient,
    OPCUAServer,
    SecurityPolicy,
    type ServerSecureChannelLayer,
    type StatusCode,
    StatusCodes
} from "node-opcua";
import { makeSHA1Thumbprint, readCertificate, split_der } from "node-opcua-crypto";
import { describeWithLeakDetector as describe } from "node-opcua-leak-detector";
import should from "should";
import { tmpFolderFor } from "../../test_helpers/paths.js";

const port = 5835;

describe("Server events for a refused client certificate and a renewed security token", function (this: Mocha.Suite) {
    this.timeout(Math.max(60_000, this.timeout()));

    const tmpFolder = tmpFolderFor("certificate-token-events");
    let server: OPCUAServer;
    let endpointUrl: string;
    let serverCertificateManager: OPCUACertificateManager;
    let clientCertificateManager: OPCUACertificateManager;

    const refused: { statusCode: StatusCode; certificate: Buffer | null; channel: ServerSecureChannelLayer }[] = [];
    const renewed: { securityToken: ChannelSecurityToken; channel: ServerSecureChannelLayer }[] = [];

    before(async () => {
        fs.rmSync(tmpFolder, { recursive: true, force: true });
        serverCertificateManager = new OPCUACertificateManager({
            rootFolder: path.join(tmpFolder, "server-pki"),
            automaticallyAcceptUnknownCertificate: false
        });
        await serverCertificateManager.initialize();
        clientCertificateManager = new OPCUACertificateManager({
            rootFolder: path.join(tmpFolder, "client-pki"),
            automaticallyAcceptUnknownCertificate: true
        });
        await clientCertificateManager.initialize();

        server = new OPCUAServer({
            port,
            serverCertificateManager,
            nodeset_filename: get_empty_nodeset_filename(),
            securityPolicies: [SecurityPolicy.Basic256Sha256],
            securityModes: [MessageSecurityMode.SignAndEncrypt]
        });
        server.on("certificateRefused", (statusCode, certificate, channel) => refused.push({ statusCode, certificate, channel }));
        server.on("securityTokenRenewed", (securityToken, channel) => renewed.push({ securityToken, channel }));
        await server.start();
        endpointUrl = server.getEndpointUrl();
    });

    after(async () => {
        await server.shutdown();
        await serverCertificateManager.dispose();
        await clientCertificateManager.dispose();
    });

    beforeEach(() => {
        refused.length = 0;
        renewed.length = 0;
    });

    function secureClient(defaultSecureTokenLifetime?: number): OPCUAClient {
        return OPCUAClient.create({
            clientCertificateManager,
            securityMode: MessageSecurityMode.SignAndEncrypt,
            securityPolicy: SecurityPolicy.Basic256Sha256,
            endpointMustExist: false,
            connectionStrategy: { maxRetry: 0 },
            defaultSecureTokenLifetime
        });
    }

    function thumbprintOfLeaf(certificate: Buffer): string {
        return makeSHA1Thumbprint(split_der(certificate)[0]).toString("hex");
    }

    it("CRTE-1 an untrusted client certificate raises certificateRefused once, with the certificate of the client", async () => {
        const client = secureClient();
        await should(client.connect(endpointUrl)).be.rejected();

        should(refused.length).eql(1);
        should(refused[0].statusCode).eql(StatusCodes.BadCertificateUntrusted);
        should.exist(refused[0].certificate);
        const certificate = refused[0].certificate ?? Buffer.alloc(0);
        should(thumbprintOfLeaf(certificate)).eql(thumbprintOfLeaf(readCertificate(client.certificateFile)));
        should(renewed.length).eql(0);
    });

    it("CRTE-2 a client with a short token lifetime raises securityTokenRenewed with an increasing tokenId", async () => {
        const client = secureClient(3000);
        await serverCertificateManager.trustCertificate(readCertificate(client.certificateFile));

        // a token of 3000 ms is renewed at 75% of its lifetime: two renewals take about 4.5 s
        const renewedTwice = new Promise<void>((resolve, reject) => {
            const timer = setTimeout(() => {
                server.removeListener("securityTokenRenewed", check);
                reject(new Error(`expecting 2 securityTokenRenewed events within 15 s, got ${renewed.length}`));
            }, 15_000);
            const check = () => {
                if (renewed.length >= 2) {
                    clearTimeout(timer);
                    server.removeListener("securityTokenRenewed", check);
                    resolve();
                }
            };
            server.on("securityTokenRenewed", check);
        });
        await client.connect(endpointUrl);
        try {
            await renewedTwice;
        } finally {
            await client.disconnect();
        }

        should(refused.length).eql(0);
        should(renewed[0].channel).equal(renewed[1].channel);
        should(renewed[0].securityToken.channelId).eql(renewed[0].channel.channelId);
        should(renewed[1].securityToken.tokenId).be.greaterThan(renewed[0].securityToken.tokenId);
        // the token renewed first is not the token the channel was opened with
        should(renewed[0].securityToken.tokenId).be.greaterThan(1);
    });
});

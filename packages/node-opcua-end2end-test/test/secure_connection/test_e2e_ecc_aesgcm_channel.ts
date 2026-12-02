import type { EventEmitter } from "node:events";
import fs from "node:fs";
import {
    AttributeIds,
    MessageSecurityMode,
    nodesets,
    OPCUACertificateManager,
    OPCUAClient,
    type OPCUAClientOptions,
    OPCUAServer,
    SecurityPolicy,
    UserTokenType
} from "node-opcua";
import { CertificatePurpose, createSelfSignedCertificate, generatePrivateKey, privateKeyToPEM } from "node-opcua-crypto";
import { describeWithLeakDetector as describe } from "node-opcua-leak-detector";
import should from "should";
import "mocha";
import { scratch } from "../../test_helpers/paths.js";
import { waitForEvent } from "../../test_helpers/utils.js";

const port = 5880;
const portOfServerWithNoAnonymous = 5881;

/** a self-signed application certificate with a key on the curve P-256, in two files of `folder` */
async function makeCurveIdentity(folder: string, name: string) {
    const applicationUri = `urn:ecc-aesgcm-test:${name}`;
    const cryptoKey = await generatePrivateKey({ type: "ec", namedCurve: "prime256v1" } as never);
    const { privPem } = await privateKeyToPEM(cryptoKey);
    const { cert } = await createSelfSignedCertificate({
        privateKey: cryptoKey,
        subject: `CN=ecc-aesgcm-test-${name}`,
        applicationUri,
        purpose: CertificatePurpose.ForApplication
    });
    const certificateFile = `${folder}/${name}_certificate.pem`;
    const privateKeyFile = `${folder}/${name}_private_key.pem`;
    fs.writeFileSync(certificateFile, cert);
    fs.writeFileSync(privateKeyFile, privPem);
    return { applicationUri, certificateFile, privateKeyFile };
}

describe("a session on a SecureChannel with ECC_nistP256_AesGcm (experimental)", function (this: Mocha.Suite) {
    this.timeout(120 * 1000);

    const tmpFolder = scratch("tmp_ecc_aesgcm_channel");
    const endpointUrl = `opc.tcp://localhost:${port}`;
    let server: OPCUAServer;
    let serverCertificateManager: OPCUACertificateManager;
    let clientCertificateManager: OPCUACertificateManager;

    before(async () => {
        fs.rmSync(tmpFolder, { recursive: true, force: true });
        fs.mkdirSync(tmpFolder, { recursive: true });
        serverCertificateManager = new OPCUACertificateManager({
            rootFolder: `${tmpFolder}/server-pki`,
            automaticallyAcceptUnknownCertificate: true
        });
        clientCertificateManager = new OPCUACertificateManager({
            rootFolder: `${tmpFolder}/client-pki`,
            automaticallyAcceptUnknownCertificate: true
        });
        // a server with an RSA policy and the two policies on the curve: the second certificate is made by the server
        server = new OPCUAServer({
            port,
            nodeset_filename: [nodesets.standard],
            serverCertificateManager,
            defaultSecureTokenLifetime: 4000,
            securityPolicies: [SecurityPolicy.Basic256Sha256, SecurityPolicy.ECC_nistP256, SecurityPolicy.ECC_nistP256_AesGcm]
        });
        await server.initialize();
        await server.start();
    });
    after(async () => {
        await server.shutdown();
        serverCertificateManager.dispose();
        clientCertificateManager.dispose();
    });

    async function curveClientOptions(name: string, securityMode: MessageSecurityMode): Promise<OPCUAClientOptions> {
        const identity = await makeCurveIdentity(tmpFolder, name);
        return {
            applicationUri: identity.applicationUri,
            certificateFile: identity.certificateFile,
            privateKeyFile: identity.privateKeyFile,
            securityMode,
            securityPolicy: SecurityPolicy.ECC_nistP256_AesGcm
        };
    }
    function makeClient(options: OPCUAClientOptions): OPCUAClient {
        return OPCUAClient.create({
            clientCertificateManager,
            connectionStrategy: { maxRetry: 0 },
            endpointMustExist: false,
            ...options
        });
    }
    const readState = { nodeId: "i=2259", attributeId: AttributeIds.Value };

    for (const securityMode of [MessageSecurityMode.Sign, MessageSecurityMode.SignAndEncrypt]) {
        it(`AESGCM-1 an anonymous session reads a variable: ${MessageSecurityMode[securityMode]}`, async () => {
            const client = makeClient(await curveClientOptions(`client-read-${securityMode}`, securityMode));
            await client.connect(endpointUrl);
            try {
                const session = await client.createSession({ type: UserTokenType.Anonymous });
                try {
                    const dataValue = await session.read(readState);
                    should(dataValue.statusCode.isGood()).eql(true);
                    should(dataValue.value.value).eql(0);
                } finally {
                    await session.close();
                }
            } finally {
                await client.disconnect();
            }
        });
    }

    it("AESGCM-2 a message of several chunks is sent and received: a read of many nodes", async () => {
        const client = makeClient({
            ...(await curveClientOptions("client-several-chunks", MessageSecurityMode.SignAndEncrypt)),
            // small buffers: 8192 bytes is the smallest size that the transport takes
            transportSettings: { sendBufferSize: 8192, receiveBufferSize: 8192 }
        });
        await client.connect(endpointUrl);
        try {
            const session = await client.createSession({ type: UserTokenType.Anonymous });
            try {
                const channel = (client as unknown as { _secureChannel: EventEmitter })._secureChannel;
                let chunksSent = 0;
                let chunksReceived = 0;
                channel.on("send_chunk", () => chunksSent++);
                channel.on("receive_chunk", () => chunksReceived++);
                const nodesToRead = Array.from({ length: 5000 }, () => ({ nodeId: "i=2259", attributeId: AttributeIds.Value }));
                const dataValues = await session.read(nodesToRead);
                should(dataValues.length).eql(5000);
                should(dataValues.every((dataValue) => dataValue.statusCode.isGood())).eql(true);
                // the request and the response needed more than one chunk each
                should(chunksSent).be.greaterThan(1);
                should(chunksReceived).be.greaterThan(1);
            } finally {
                await session.close();
            }
        } finally {
            await client.disconnect();
        }
    });

    it("AESGCM-3 the token is renewed, with traffic before and after", async () => {
        const client = makeClient({
            ...(await curveClientOptions("client-renewal", MessageSecurityMode.SignAndEncrypt)),
            defaultSecureTokenLifetime: 1000,
            tokenRenewalInterval: 200
        });
        await client.connect(endpointUrl);
        try {
            const session = await client.createSession({ type: UserTokenType.Anonymous });
            try {
                should((await session.read(readState)).statusCode.isGood()).eql(true);
                for (let renewal = 0; renewal < 3; renewal++) {
                    await waitForEvent(client as unknown as EventEmitter, "security_token_renewed", 10000);
                    // traffic with the new token, then with the token before it is replaced
                    should((await session.read(readState)).statusCode.isGood()).eql(true);
                }
            } finally {
                await session.close();
            }
        } finally {
            await client.disconnect();
        }
    });

    it("AESGCM-4 the client connects again after the server drops the channel", async () => {
        const client = makeClient({
            ...(await curveClientOptions("client-reconnection", MessageSecurityMode.SignAndEncrypt)),
            connectionStrategy: { maxRetry: 10, initialDelay: 100, maxDelay: 500 }
        });
        await client.connect(endpointUrl);
        try {
            const session = await client.createSession({ type: UserTokenType.Anonymous });
            try {
                should((await session.read(readState)).statusCode.isGood()).eql(true);
                const thumbprintOf = () =>
                    (client as unknown as { _secureChannel: { channelThumbprint: Buffer } })._secureChannel.channelThumbprint;
                const thumbprintBefore = Buffer.from(thumbprintOf());
                should(thumbprintBefore.length).eql(64);
                // the server tells each time that a session is activated, on any channel
                let activations = 0;
                const onActivated = () => {
                    activations++;
                };
                (server as unknown as EventEmitter).on("session_activated", onActivated);
                const reestablished = waitForEvent(client as unknown as EventEmitter, "connection_reestablished", 30000);
                for (const endpoint of server.endpoints) {
                    endpoint.abruptlyInterruptChannels();
                }
                await reestablished;
                should((await session.read(readState)).statusCode.isGood()).eql(true);
                (server as unknown as EventEmitter).off("session_activated", onActivated);
                // the same session was activated again, on a new channel, with the signature bound to that channel
                should(activations).be.greaterThan(0);
                const thumbprintAfter = Buffer.from(thumbprintOf());
                should(thumbprintAfter.length).eql(64);
                should(thumbprintAfter.equals(thumbprintBefore)).eql(false);
            } finally {
                await session.close();
            }
        } finally {
            await client.disconnect();
        }
    });

    it("AESGCM-5 an RSA policy still works on the same server", async () => {
        const client = makeClient({
            securityMode: MessageSecurityMode.SignAndEncrypt,
            securityPolicy: SecurityPolicy.Basic256Sha256
        });
        await client.connect(endpointUrl);
        try {
            const session = await client.createSession({ type: UserTokenType.Anonymous });
            try {
                should((await session.read(readState)).statusCode.isGood()).eql(true);
            } finally {
                await session.close();
            }
        } finally {
            await client.disconnect();
        }
    });

    it("AESGCM-6 the endpoint of the policy names the policy in its user name and certificate tokens", async () => {
        const client = makeClient({});
        await client.connect(endpointUrl);
        try {
            const endpoints = await client.getEndpoints();
            const ofPolicy = endpoints.filter((endpoint) => endpoint.securityPolicyUri === SecurityPolicy.ECC_nistP256_AesGcm);
            should(ofPolicy.length).eql(2);
            for (const endpoint of ofPolicy) {
                const tokens = endpoint.userIdentityTokens || [];
                should(tokens.some((policy) => policy.tokenType === UserTokenType.Anonymous)).eql(true);
                const userName = tokens.find((policy) => policy.tokenType === UserTokenType.UserName);
                should(userName?.securityPolicyUri).eql(SecurityPolicy.ECC_nistP256_AesGcm);
            }
        } finally {
            await client.disconnect();
        }
    });

    it("AESGCM-7 a server that does not allow anonymous sessions offers the policy with no anonymous token", async () => {
        const strictCertificateManager = new OPCUACertificateManager({
            rootFolder: `${tmpFolder}/strict-server-pki`,
            automaticallyAcceptUnknownCertificate: true
        });
        const strict = new OPCUAServer({
            port: portOfServerWithNoAnonymous,
            nodeset_filename: [nodesets.standard],
            serverCertificateManager: strictCertificateManager,
            allowAnonymous: false,
            securityPolicies: [SecurityPolicy.Basic256Sha256, SecurityPolicy.ECC_nistP256_AesGcm]
        });
        try {
            await strict.initialize();
            await strict.start();
            const client = makeClient({});
            await client.connect(`opc.tcp://localhost:${portOfServerWithNoAnonymous}`);
            try {
                const endpoints = await client.getEndpoints();
                const ofPolicy = endpoints.filter((endpoint) => endpoint.securityPolicyUri === SecurityPolicy.ECC_nistP256_AesGcm);
                should(ofPolicy.length).eql(2);
                for (const endpoint of ofPolicy) {
                    should((endpoint.userIdentityTokens || []).some((policy) => policy.tokenType === UserTokenType.Anonymous)).eql(
                        false
                    );
                }
            } finally {
                await client.disconnect();
            }
        } finally {
            await strict.shutdown();
            strictCertificateManager.dispose();
        }
    });
});

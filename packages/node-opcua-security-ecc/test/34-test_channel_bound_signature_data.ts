import "mocha";
import "../source/index.js";
import { createHash } from "node:crypto";
import { CertificatePurpose, convertPEMtoDER, createSelfSignedCertificate, generatePrivateKey } from "node-opcua-crypto";
import {
    type ClientSignatureInputs,
    getCryptoFactory,
    makeClientSignatureData,
    makeServerSignatureData,
    makeUserTokenSignatureData,
    SecurityPolicy,
    type UserTokenSignatureInputs
} from "node-opcua-secure-channel";
import should from "should";

async function makeCertificate(name: string): Promise<Buffer> {
    const privateKey = await generatePrivateKey({ type: "ec", namedCurve: "prime256v1" } as never);
    const { cert } = await createSelfSignedCertificate({
        privateKey,
        subject: `CN=bound-${name}`,
        applicationUri: `urn:bound-test:${name}`,
        purpose: CertificatePurpose.ForApplication
    });
    return convertPEMtoDER(cert);
}
const sha256 = (data: Buffer) => createHash("sha256").update(data).digest();

describe("the data of the signatures bound to the SecureChannel (OPC 10000-4, 6.1.8, Table 101)", function (this: Mocha.Suite) {
    this.timeout(60 * 1000);
    const cryptoFactory = getCryptoFactory(SecurityPolicy.ECC_nistP256_AesGcm) as NonNullable<ReturnType<typeof getCryptoFactory>>;

    let certificates: Record<"server" | "serverChannel" | "client" | "clientChannel" | "other", Buffer>;
    before(async () => {
        certificates = {
            server: await makeCertificate("server"),
            serverChannel: await makeCertificate("server-channel"),
            client: await makeCertificate("client"),
            clientChannel: await makeCertificate("client-channel"),
            other: await makeCertificate("other")
        };
    });

    const channelThumbprint = Buffer.alloc(64, 1);
    const serverNonce = Buffer.alloc(32, 2);
    const clientNonce = Buffer.alloc(32, 3);

    function userTokenInputs(): UserTokenSignatureInputs {
        return {
            channelThumbprint,
            serverNonce,
            serverCertificate: certificates.server,
            serverChannelCertificate: certificates.serverChannel,
            clientCertificate: certificates.client,
            clientChannelCertificate: certificates.clientChannel,
            clientNonce
        };
    }

    it("BSD-1 the signature of a user certificate is the exact sequence of Table 101", () => {
        const expected = Buffer.concat([
            channelThumbprint,
            serverNonce,
            sha256(certificates.server),
            sha256(certificates.serverChannel),
            sha256(certificates.client),
            sha256(certificates.clientChannel),
            clientNonce
        ]);
        should(makeUserTokenSignatureData(cryptoFactory, userTokenInputs())).eql(expected);
        should(expected.length).eql(64 + 32 + 4 * 32 + 32);
    });

    it("BSD-2 the signature of the client is the exact sequence of Table 101, with no hash of the client certificate", () => {
        const { clientCertificate: _clientCertificate, ...inputs } = userTokenInputs();
        const expected = Buffer.concat([
            channelThumbprint,
            serverNonce,
            sha256(certificates.server),
            sha256(certificates.serverChannel),
            sha256(certificates.clientChannel),
            clientNonce
        ]);
        should(makeClientSignatureData(cryptoFactory, inputs)).eql(expected);
    });

    it("BSD-3 the signature of the server is the exact sequence of Table 101", () => {
        const expected = Buffer.concat([
            channelThumbprint,
            clientNonce,
            sha256(certificates.serverChannel),
            sha256(certificates.clientChannel),
            serverNonce
        ]);
        should(
            makeServerSignatureData(cryptoFactory, {
                channelThumbprint,
                clientNonce,
                serverChannelCertificate: certificates.serverChannel,
                clientChannelCertificate: certificates.clientChannel,
                serverNonce
            })
        ).eql(expected);
    });

    it("BSD-4 each input changes the data of the user certificate", () => {
        const base = makeUserTokenSignatureData(cryptoFactory, userTokenInputs());
        const changes: Partial<UserTokenSignatureInputs>[] = [
            { channelThumbprint: Buffer.alloc(64, 9) },
            { serverNonce: Buffer.alloc(32, 9) },
            { serverCertificate: certificates.other },
            { serverChannelCertificate: certificates.other },
            { clientCertificate: certificates.other },
            { clientChannelCertificate: certificates.other },
            { clientNonce: Buffer.alloc(32, 9) }
        ];
        for (const change of changes) {
            const changed = makeUserTokenSignatureData(cryptoFactory, { ...userTokenInputs(), ...change });
            should(changed.length).eql(base.length);
            should(changed.equals(base)).eql(false);
        }
    });

    it("BSD-5 each input changes the data of the client", () => {
        const { clientCertificate: _clientCertificate, ...inputs } = userTokenInputs();
        const base = makeClientSignatureData(cryptoFactory, inputs);
        const changes: Partial<ClientSignatureInputs>[] = [
            { channelThumbprint: Buffer.alloc(64, 9) },
            { serverNonce: Buffer.alloc(32, 9) },
            { serverCertificate: certificates.other },
            { serverChannelCertificate: certificates.other },
            { clientChannelCertificate: certificates.other },
            { clientNonce: Buffer.alloc(32, 9) }
        ];
        for (const change of changes) {
            const changed = makeClientSignatureData(cryptoFactory, { ...inputs, ...change });
            should(changed.equals(base)).eql(false);
        }
    });

    it("BSD-6 the hash of a chain is the hash of its first certificate, and a missing certificate adds no bytes", () => {
        const chain = Buffer.concat([certificates.client, certificates.other]);
        should(
            makeUserTokenSignatureData(cryptoFactory, { ...userTokenInputs(), clientCertificate: chain }).equals(
                makeUserTokenSignatureData(cryptoFactory, userTokenInputs())
            )
        ).eql(true);
        const without = makeUserTokenSignatureData(cryptoFactory, { ...userTokenInputs(), clientCertificate: undefined });
        should(without.length).eql(64 + 32 + 3 * 32 + 32);
    });
});

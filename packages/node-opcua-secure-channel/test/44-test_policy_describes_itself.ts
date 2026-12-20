import "mocha";
import { createHash } from "node:crypto";
import {
    CertificatePurpose,
    convertPEMtoDER,
    createSelfSignedCertificate,
    generatePrivateKey,
    makePrivateKeyFromPem,
    makeSHA1Thumbprint,
    type PrivateKey,
    privateKeyToPEM
} from "node-opcua-crypto";
import { AsymmetricAlgorithmSecurityHeader } from "node-opcua-service-secure-channel";
import should from "should";
import {
    type CryptoFactory,
    checkMinimumChunkSize,
    definePolicy,
    getCryptoFactory,
    makeReceiverCertificateThumbprint,
    SecurityPolicy
} from "../source/index.js";
import { checkOpenSecureChannelAnswerHeader } from "../source/key_agreement.js";
import { _unregisterSecurityPolicyForTest } from "../source/security_policy_registry.js";

const uriOf = (name: string) => `urn:node-opcua:test:SecurityPolicy#${name}`;

interface Identity {
    privateKey: PrivateKey;
    certificate: Buffer;
}

async function makeIdentity(namedCurve: "prime256v1" | "secp384r1", name: string): Promise<Identity> {
    const cryptoKey = await generatePrivateKey({ type: "ec", namedCurve } as never);
    const { privPem } = await privateKeyToPEM(cryptoKey);
    const { cert } = await createSelfSignedCertificate({
        privateKey: cryptoKey,
        subject: `CN=policy-describes-itself-${name}`,
        applicationUri: `urn:policy-describes-itself-${name}`,
        purpose: CertificatePurpose.ForApplication
    });
    return { privateKey: makePrivateKeyFromPem(privPem), certificate: convertPEMtoDER(cert) };
}

function coreFactory(policy: SecurityPolicy): CryptoFactory {
    const cryptoFactory = getCryptoFactory(policy);
    if (!cryptoFactory) {
        throw new Error(`no crypto factory for ${policy}`);
    }
    return cryptoFactory;
}

describe("PD a policy describes itself in its CryptoFactory", () => {
    const defined: string[] = [];
    const define = (name: string, extra: Partial<Omit<CryptoFactory, "securityPolicy">>, parent = SecurityPolicy.ECC_nistP256) => {
        const uri = uriOf(name);
        defined.push(uri);
        return definePolicy({ uri, extends: parent, cryptoFactory: extra });
    };
    afterEach(() => {
        for (const uri of defined.splice(0)) {
            _unregisterSecurityPolicyForTest(uri);
        }
    });

    let p256: Identity;
    let p384: Identity;
    before(async () => {
        p256 = await makeIdentity("prime256v1", "p256");
        p384 = await makeIdentity("secp384r1", "p384");
    });

    it("PD-1 the sign and verify functions read the factory they are called on", () => {
        const sha384 = define("Sha384", { ecdsaSignParams: { hash: "SHA-384" } }).cryptoFactory;
        const parent = coreFactory(SecurityPolicy.ECC_nistP256);
        const buffer = Buffer.from("the bytes of a chunk");

        const bySha384 = sha384.asymmetricSign(buffer, p256.privateKey);
        should(sha384.asymmetricVerify(buffer, bySha384, p256.certificate)).eql(true);
        should(parent.asymmetricVerify(buffer, bySha384, p256.certificate)).eql(false);

        const bySha256 = parent.asymmetricSign(buffer, p256.privateKey);
        should(parent.asymmetricVerify(buffer, bySha256, p256.certificate)).eql(true);
        should(sha384.asymmetricVerify(buffer, bySha256, p256.certificate)).eql(false);
    });

    it("PD-1b a policy with its own curves signs and verifies with a key on them only", () => {
        const onP384 = define("P384", { certificateCurves: ["secp384r1"], ecdsaSignParams: { hash: "SHA-384" } }).cryptoFactory;
        const buffer = Buffer.from("the bytes of a chunk");

        should(() => onP384.asymmetricSign(buffer, p256.privateKey)).throw(/signs with a private key on secp384r1/);
        should(onP384.asymmetricVerify(buffer, Buffer.alloc(64), p256.certificate)).eql(false);

        const signature = onP384.asymmetricSign(buffer, p384.privateKey);
        should(signature.length).eql(96);
        should(onP384.asymmetricVerify(buffer, signature, p384.certificate)).eql(true);
        // the parent signs with keys on prime256v1 only
        should(coreFactory(SecurityPolicy.ECC_nistP256).asymmetricVerify(buffer, signature, p384.certificate)).eql(false);
    });

    it("PD-2 the three ECC factories sign and verify, and say their own name when they refuse to encrypt", () => {
        for (const policy of [
            SecurityPolicy.ECC_nistP256,
            SecurityPolicy.ECC_nistP256_AesGcm,
            SecurityPolicy.ECC_nistP256_ChaChaPoly
        ]) {
            const cryptoFactory = coreFactory(policy);
            const buffer = Buffer.from(`the bytes of a chunk for ${policy}`);
            const signature = cryptoFactory.asymmetricSign(buffer, p256.privateKey);
            should(signature.length).eql(64);
            should(cryptoFactory.asymmetricVerify(buffer, signature, p256.certificate)).eql(true);
            should(cryptoFactory.asymmetricVerify(Buffer.from("other"), signature, p256.certificate)).eql(false);
            should(() => cryptoFactory.asymmetricSign(buffer, p384.privateKey)).throw(
                new RegExp(`the policy ${policy} signs with a private key on prime256v1`)
            );
            should(() => cryptoFactory.asymmetricEncrypt(Buffer.alloc(16), null as never)).throw(
                new RegExp(`the policy ${policy} has no asymmetric encryption`)
            );
        }
    });

    it("PD-5 the thumbprint of the receiver has the hash of the policy", () => {
        const certificate = p256.certificate;
        const core = coreFactory(SecurityPolicy.ECC_nistP256_AesGcm);
        should(makeReceiverCertificateThumbprint(core, certificate).length).eql(20);
        should(makeReceiverCertificateThumbprint(core, certificate)).eql(makeSHA1Thumbprint(certificate));
        should(makeReceiverCertificateThumbprint(null, certificate)).eql(makeSHA1Thumbprint(certificate));

        const sha256 = define("Thumb256", { receiverThumbprintHash: "sha256" }).cryptoFactory;
        should(makeReceiverCertificateThumbprint(sha256, certificate).length).eql(32);
        should(makeReceiverCertificateThumbprint(sha256, certificate)).eql(createHash("sha256").update(certificate).digest());

        const sha384 = define("Thumb384", { receiverThumbprintHash: "sha384" }).cryptoFactory;
        should(makeReceiverCertificateThumbprint(sha384, certificate).length).eql(48);
        should(makeReceiverCertificateThumbprint(sha384, certificate)).eql(createHash("sha384").update(certificate).digest());

        // a chain: the first certificate gives the thumbprint
        should(makeReceiverCertificateThumbprint(sha256, Buffer.concat([certificate, p384.certificate]))).eql(
            createHash("sha256").update(certificate).digest()
        );
    });

    it("PD-6 the check of the header of an answer reads the thumbprint of the policy", () => {
        const sha256 = define("Header256", { receiverThumbprintHash: "sha256" }).cryptoFactory;
        const server = p384;
        const client = p256;
        const header = (thumbprint: Buffer) =>
            new AsymmetricAlgorithmSecurityHeader({
                securityPolicyUri: sha256.securityPolicy,
                senderCertificate: server.certificate,
                receiverCertificateThumbprint: thumbprint
            });
        const sha256Thumbprint = makeReceiverCertificateThumbprint(sha256, client.certificate);
        should(sha256Thumbprint.length).eql(32);
        should(checkOpenSecureChannelAnswerHeader(header(sha256Thumbprint), server.certificate, client.certificate, sha256)).eql(
            null
        );
        should(
            checkOpenSecureChannelAnswerHeader(
                header(makeSHA1Thumbprint(client.certificate)),
                server.certificate,
                client.certificate,
                sha256
            )
        ).match(/does not name the certificate of this client/);
        // a core policy keeps the SHA-1 thumbprint
        const core = coreFactory(SecurityPolicy.ECC_nistP256_AesGcm);
        should(
            checkOpenSecureChannelAnswerHeader(
                header(makeSHA1Thumbprint(client.certificate)),
                server.certificate,
                client.certificate,
                core
            )
        ).eql(null);
        should(checkOpenSecureChannelAnswerHeader(header(sha256Thumbprint), server.certificate, client.certificate, core)).match(
            /does not name the certificate of this client/
        );
    });

    it("PD-7 checkMinimumChunkSize", () => {
        const none = define("NoMinimum", {}).cryptoFactory;
        const big = define("Minimum", { minimumChunkSize: 16384 }).cryptoFactory;
        should(checkMinimumChunkSize(null, { receiveBufferSize: 1, sendBufferSize: 1 })).eql(null);
        should(checkMinimumChunkSize(coreFactory(SecurityPolicy.ECC_nistP256), { receiveBufferSize: 1, sendBufferSize: 1 })).eql(
            null
        );
        should(checkMinimumChunkSize(none, { receiveBufferSize: 1, sendBufferSize: 1 })).eql(null);
        should(checkMinimumChunkSize(big, { receiveBufferSize: 16384, sendBufferSize: 65536 })).eql(null);

        const message = checkMinimumChunkSize(big, { receiveBufferSize: 65536, sendBufferSize: 8192 });
        should(message).be.type("string");
        should(message).match(/urn:node-opcua:test:SecurityPolicy#Minimum/);
        should(message).match(/16384/);
        should(message).match(/8192/);
        should(checkMinimumChunkSize(big, { receiveBufferSize: 100, sendBufferSize: 65536 })).match(/100/);
    });
});

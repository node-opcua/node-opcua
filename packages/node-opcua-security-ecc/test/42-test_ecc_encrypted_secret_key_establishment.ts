import "mocha";
import "../source/index.js";
import {
    CertificatePurpose,
    convertPEMtoDER,
    createSelfSignedCertificate,
    generatePrivateKey,
    makePrivateKeyFromPem,
    privateKeyToPEM
} from "node-opcua-crypto";
import {
    ecdh,
    getCryptoFactory,
    type KeyEstablishment,
    makeEccEncryptedSecret,
    makeSignedEphemeralKey,
    readEccEncryptedSecret,
    SecurityPolicy,
    signWithKeyOnCurve
} from "node-opcua-secure-channel";
import { StatusCodes } from "node-opcua-status-code";
import should from "should";

const policy = SecurityPolicy.ECC_nistP256;
const curve = { type: "ec" as const, namedCurve: "prime256v1" as const };

async function makeIdentity(name: string) {
    const cryptoKey = await generatePrivateKey(curve as never);
    const { privPem } = await privateKeyToPEM(cryptoKey);
    const { cert } = await createSelfSignedCertificate({
        privateKey: cryptoKey,
        subject: `CN=ecc-secret-ke-${name}`,
        applicationUri: `urn:ecc-secret-ke:${name}`,
        purpose: CertificatePurpose.ForApplication
    });
    return { certificate: convertPEMtoDER(cert), privateKey: makePrivateKeyFromPem(privPem) };
}

describe("the EccEncryptedSecret and the KeyEstablishment", function (this: Mocha.Suite) {
    this.timeout(60 * 1000);
    const serverNonce = Buffer.alloc(32, 7);
    const password = Buffer.from("p@ssw0rd", "utf-8");

    let client: Awaited<ReturnType<typeof makeIdentity>>;
    let server: Awaited<ReturnType<typeof makeIdentity>>;
    before(async () => {
        client = await makeIdentity("client");
        server = await makeIdentity("server");
    });

    it("EEK-1 a secret made from a signed ephemeral key is read with the new fields", async () => {
        const serverKey = await makeSignedEphemeralKey(policy, server.privateKey);
        const encryptedSecret = await makeEccEncryptedSecret({
            securityPolicy: policy,
            secret: password,
            nonce: serverNonce,
            receiverPublicKey: serverKey.publicKey,
            signingKey: client.privateKey
        });
        const result = readEccEncryptedSecret(encryptedSecret, {
            securityPolicy: policy,
            receiverPublicKey: serverKey.publicKey,
            finish: serverKey.finish,
            senderCertificate: client.certificate,
            expectedNonce: serverNonce
        });
        should(result.statusCode).eql(StatusCodes.Good);
        should(result.secret).eql(password);
    });

    it("EEK-2 the sender only calls respond: a key establishment that cannot initiate is enough", async () => {
        const serverKey = await makeSignedEphemeralKey(policy, server.privateKey);
        const real = ecdh("prime256v1");
        const respondOnly: KeyEstablishment = {
            ...real,
            initiate() {
                throw new Error("the sender must not initiate");
            }
        };
        const encryptedSecret = await makeEccEncryptedSecret({
            securityPolicy: policy,
            secret: password,
            nonce: serverNonce,
            receiverPublicKey: serverKey.publicKey,
            signingKey: client.privateKey,
            senderKeyEstablishment: respondOnly
        });
        const result = readEccEncryptedSecret(encryptedSecret, {
            securityPolicy: policy,
            receiverPublicKey: serverKey.publicKey,
            finish: serverKey.finish,
            senderCertificate: client.certificate,
            expectedNonce: serverNonce
        });
        should(result.secret).eql(password);
    });

    it("EEK-3 the receiver calls initiate, and finish gives the secret that respond gave", async () => {
        const keyEstablishment = getCryptoFactory(policy)?.keyEstablishment;
        should(keyEstablishment).not.eql(undefined);
        const real = ecdh("prime256v1");
        let initiateCalls = 0;
        let respondCalls = 0;
        const counting: KeyEstablishment = {
            ...real,
            initiate() {
                initiateCalls++;
                return real.initiate();
            },
            respond(initiatorNonce: Buffer) {
                respondCalls++;
                return real.respond(initiatorNonce);
            }
        };
        // the receiver of the secret: makeSignedEphemeralKey uses the key establishment of the policy
        const serverKey = await makeSignedEphemeralKey(policy, server.privateKey);
        should(serverKey.publicKey.length).eql(real.initiatorNonceLength);
        should(typeof serverKey.finish).eql("function");
        should(Object.keys(serverKey).sort()).eql(["finish", "publicKey", "signature"]);

        // the sender answers with respond only
        const answer = counting.respond(serverKey.publicKey);
        should(answer.nonce.length).eql(real.responderNonceLength);
        should(serverKey.finish(answer.nonce)).eql(answer.secret);
        should(initiateCalls).eql(0);
        should(respondCalls).eql(1);
    });

    it("EEK-4 a SenderPublicKey that is not a point of the curve is refused with BadIdentityTokenInvalid", async () => {
        const serverKey = await makeSignedEphemeralKey(policy, server.privateKey);
        const encryptedSecret = await makeEccEncryptedSecret({
            securityPolicy: policy,
            secret: password,
            nonce: serverNonce,
            receiverPublicKey: serverKey.publicKey,
            signingKey: client.privateKey
        });
        // the sender key starts after: type (4), mask (1), length (4), policy uri, null certificate (4), time (8), key data length (2), its own length (4)
        const offset = 9 + 4 + policy.length + 4 + 8 + 2 + 4;
        const signatureLength = 64;
        const changed = Buffer.from(encryptedSecret);
        changed.fill(0, offset, offset + 64);
        const signedData = changed.subarray(0, changed.length - signatureLength);
        const signature = await signWithKeyOnCurve(getCryptoFactory(policy) as never, signedData, client.privateKey);
        signature.copy(changed, signedData.length);

        const result = readEccEncryptedSecret(changed, {
            securityPolicy: policy,
            receiverPublicKey: serverKey.publicKey,
            finish: serverKey.finish,
            senderCertificate: client.certificate,
            expectedNonce: serverNonce
        });
        should(result.statusCode).eql(StatusCodes.BadIdentityTokenInvalid);
        should(result.reason).match(/not a point of the curve/);
        should(result.secret).eql(undefined);
    });
});

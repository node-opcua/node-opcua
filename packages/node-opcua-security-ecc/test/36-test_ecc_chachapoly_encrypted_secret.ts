import "mocha";
import "../source/index.js";
import { createDecipheriv, createECDH, hkdfSync } from "node:crypto";
import {
    CertificatePurpose,
    convertPEMtoDER,
    createSelfSignedCertificate,
    ecKeyOperationsFromPrivateKey,
    generatePrivateKey,
    makePrivateKeyFromPem,
    privateKeyToPEM
} from "node-opcua-crypto";
import {
    getCryptoFactory,
    makeEccEncryptedSecret,
    makeSignedEphemeralKey,
    readEccEncryptedSecret,
    SecurityPolicy,
    signWithKeyOnCurve,
    usesEccEncryptedSecret
} from "node-opcua-secure-channel";
import { StatusCodes } from "node-opcua-status-code";
import should from "should";

const curve = { type: "ec" as const, namedCurve: "prime256v1" as const };

async function makeIdentity(name: string) {
    const cryptoKey = await generatePrivateKey(curve as never);
    const { privPem } = await privateKeyToPEM(cryptoKey);
    const { cert } = await createSelfSignedCertificate({
        privateKey: cryptoKey,
        subject: `CN=ecc-chachapoly-secret-test-${name}`,
        applicationUri: `urn:ecc-chachapoly-secret-test:${name}`,
        purpose: CertificatePurpose.ForApplication
    });
    return { certificate: convertPEMtoDER(cert), privateKey: makePrivateKeyFromPem(privPem) };
}

describe("the EccEncryptedSecret of a user identity token (ECC_nistP256_ChaChaPoly)", function (this: Mocha.Suite) {
    this.timeout(60 * 1000);
    const aeadPolicy = SecurityPolicy.ECC_nistP256_ChaChaPoly;
    const serverNonce = Buffer.alloc(32, 9);
    const password = Buffer.from("p@ssw0rd-é", "utf-8");
    /** the length of the ECDSA signature of the curve P-256, and of the tag of ChaCha20-Poly1305 */
    const signatureLength = 64;
    const tagLength = 16;

    let client: Awaited<ReturnType<typeof makeIdentity>>;
    let server: Awaited<ReturnType<typeof makeIdentity>>;
    before(async () => {
        client = await makeIdentity("client");
        server = await makeIdentity("server");
    });

    async function makeSecret(secret = password, securityPolicy = aeadPolicy) {
        const serverKey = await makeSignedEphemeralKey(securityPolicy, server.privateKey);
        const encryptedSecret = await makeEccEncryptedSecret({
            securityPolicy,
            secret,
            nonce: serverNonce,
            receiverPublicKey: serverKey.publicKey,
            signingKey: client.privateKey
        });
        const readOptions = {
            securityPolicy,
            receiverPublicKey: serverKey.publicKey,
            finish: serverKey.finish,
            senderCertificate: client.certificate,
            expectedNonce: serverNonce
        };
        return { serverKey, encryptedSecret, readOptions };
    }
    /** the same bytes with one changed, and signed again: only the tag can say that it was changed */
    async function changeAndSign(encryptedSecret: Buffer, index: number): Promise<Buffer> {
        const changed = Buffer.from(encryptedSecret.subarray(0, encryptedSecret.length - signatureLength));
        changed[index] ^= 0x01;
        const cryptoFactory = getCryptoFactory(aeadPolicy) as NonNullable<ReturnType<typeof getCryptoFactory>>;
        const signature = await signWithKeyOnCurve(cryptoFactory, changed, client.privateKey);
        return Buffer.concat([changed, signature]);
    }

    it("EEC-1 the receiver reads the secret that the sender made", async () => {
        for (const signingKey of [client.privateKey, ecKeyOperationsFromPrivateKey(client.privateKey)]) {
            const serverKey = await makeSignedEphemeralKey(aeadPolicy, server.privateKey);
            const encryptedSecret = await makeEccEncryptedSecret({
                securityPolicy: aeadPolicy,
                secret: password,
                nonce: serverNonce,
                receiverPublicKey: serverKey.publicKey,
                signingKey
            });
            const result = readEccEncryptedSecret(encryptedSecret, {
                securityPolicy: aeadPolicy,
                receiverPublicKey: serverKey.publicKey,
                finish: serverKey.finish,
                senderCertificate: client.certificate,
                expectedNonce: serverNonce
            });
            should(result.statusCode).eql(StatusCodes.Good);
            should(result.secret?.toString("utf-8")).eql("p@ssw0rd-é");
        }
    });

    it("EEC-2 the policy has a secret from a key agreement", () => {
        should(usesEccEncryptedSecret(aeadPolicy)).eql(true);
    });

    it("EEC-3 the layout and the keys are those of OPC 10000-4 7.40.2.5 and OPC 10000-6 6.8.3 (L = 44)", async () => {
        // Given a secret for an ephemeral key whose private half this test knows
        const receiver = createECDH("prime256v1");
        receiver.generateKeys();
        const receiverPublicKey = receiver.getPublicKey().subarray(1); // x then y, with no format byte
        const encryptedSecret = await makeEccEncryptedSecret({
            securityPolicy: aeadPolicy,
            secret: password,
            nonce: serverNonce,
            receiverPublicKey,
            signingKey: client.privateKey,
            signingTime: new Date(Date.UTC(2026, 0, 1))
        });

        // Then Length counts what follows it, the tag and the signature included
        should(encryptedSecret.subarray(0, 5)).eql(Buffer.from([0x01, 0x00, 0x8a, 0x44, 0x01]));
        should(encryptedSecret.readInt32LE(5)).eql(encryptedSecret.length - 9);
        let offset = 9;
        const uriLength = encryptedSecret.readInt32LE(offset);
        should(encryptedSecret.subarray(offset + 4, offset + 4 + uriLength).toString("utf-8")).eql(aeadPolicy);
        offset += 4 + uriLength;
        should(encryptedSecret.readInt32LE(offset)).eql(-1);
        offset += 4 + 8;
        should(encryptedSecret.readUInt16LE(offset)).eql(4 + 64 + 4 + 64);
        offset += 2;
        const senderPublicKey = encryptedSecret.subarray(offset + 4, offset + 68);
        offset += 68;
        should(encryptedSecret.subarray(offset + 4, offset + 68)).eql(receiverPublicKey);
        offset += 68;
        // and the header is the additional data, the payload is whole blocks of 16 bytes, then the
        // tag of 16 bytes, then the signature
        const header = encryptedSecret.subarray(0, offset);
        const encryptedPayload = encryptedSecret.subarray(offset, encryptedSecret.length - signatureLength - tagLength);
        const tag = encryptedSecret.subarray(
            encryptedSecret.length - signatureLength - tagLength,
            encryptedSecret.length - signatureLength
        );
        should(encryptedPayload.length % 16).eql(0);

        // and the payload is read with keys that this test derives by itself: HKDF-SHA256 of the ECDH
        // secret, with salt = info = L | "opcua-secret" | sender | receiver, and L = 32 + 12
        const sharedSecret = receiver.computeSecret(Buffer.concat([Buffer.from([0x04]), senderPublicKey]));
        const salt = Buffer.concat([Buffer.from([44, 0]), Buffer.from("opcua-secret"), senderPublicKey, receiverPublicKey]);
        const keyData = Buffer.from(hkdfSync("sha256", sharedSecret, salt, salt, 44));
        // the initialization vector is the 12 bytes after the key, with no mask
        const decipher = createDecipheriv("chacha20-poly1305", keyData.subarray(0, 32), keyData.subarray(32, 44), {
            authTagLength: 16
        });
        decipher.setAAD(header);
        decipher.setAuthTag(tag);
        const payload = Buffer.concat([decipher.update(encryptedPayload), decipher.final()]);
        should(payload.readInt32LE(0)).eql(32);
        should(payload.subarray(4, 36)).eql(serverNonce);
        should(payload.readInt32LE(36)).eql(password.length);
        should(payload.subarray(40, 40 + password.length)).eql(password);
        const paddingSize = payload.readUInt16LE(payload.length - 2);
        should(payload.length).eql(40 + password.length + paddingSize + 2);
        should([...payload.subarray(40 + password.length, payload.length - 2)].every((byte) => byte === paddingSize)).eql(true);

        // and the signature covers all that comes before it, the tag included
        const cryptoFactory = getCryptoFactory(aeadPolicy) as NonNullable<ReturnType<typeof getCryptoFactory>>;
        const signedData = encryptedSecret.subarray(0, encryptedSecret.length - signatureLength);
        should(cryptoFactory.asymmetricVerify(signedData, encryptedSecret.subarray(signedData.length), client.certificate)).eql(
            true
        );
    });

    it("EEC-4 the block of the padding is 16 bytes, for each length of secret", async () => {
        for (const length of [0, 1, 5, 6, 15, 16, 22, 40, 100]) {
            const secret = Buffer.alloc(length, 0x41);
            const { encryptedSecret, readOptions } = await makeSecret(secret);
            const headerLength = 9 + 4 + aeadPolicy.length + 4 + 8 + 2 + 4 + 64 + 4 + 64;
            const payloadLength = encryptedSecret.length - headerLength - tagLength - signatureLength;
            should(payloadLength % 16).eql(0);
            should(payloadLength).be.aboveOrEqual(16 + 4 + 32 + 4 + 2);
            const result = readEccEncryptedSecret(encryptedSecret, readOptions);
            should(result.statusCode).eql(StatusCodes.Good);
            should(result.secret).eql(secret);
        }
    });

    it("EEC-5 a secret with a changed byte is refused, and no secret is given", async () => {
        const { encryptedSecret, readOptions } = await makeSecret();
        for (const index of [0, 6, 60, encryptedSecret.length - 90, encryptedSecret.length - 1]) {
            const changed = Buffer.from(encryptedSecret);
            changed[index] ^= 0x01;
            const result = readEccEncryptedSecret(changed, readOptions);
            should(result.statusCode.isGood()).eql(false);
            should(result.secret).eql(undefined);
        }
    });

    it("EEC-6 a changed tag is refused, even when the secret is signed again", async () => {
        const { encryptedSecret, readOptions } = await makeSecret();
        const tagIndex = encryptedSecret.length - signatureLength - tagLength + 3;
        const result = readEccEncryptedSecret(await changeAndSign(encryptedSecret, tagIndex), readOptions);
        should(result.statusCode.isGood()).eql(false);
        should(result.reason).match(/authentication tag/);
        should(result.secret).eql(undefined);
        should(readEccEncryptedSecret(encryptedSecret, readOptions).statusCode).eql(StatusCodes.Good);
    });

    it("EEC-7 a changed header or cipher text is refused, even when the secret is signed again", async () => {
        const { encryptedSecret, readOptions } = await makeSecret();
        // the first byte of SigningTime: the header is the additional data of the encryption
        const timeIndex = 9 + 4 + aeadPolicy.length + 4;
        // the first byte of the encrypted payload
        const payloadIndex = 9 + 4 + aeadPolicy.length + 4 + 8 + 2 + 4 + 64 + 4 + 64;
        for (const index of [timeIndex, payloadIndex]) {
            const result = readEccEncryptedSecret(await changeAndSign(encryptedSecret, index), readOptions);
            should(result.statusCode.isGood()).eql(false);
            should(result.reason).match(/authentication tag/);
            should(result.secret).eql(undefined);
        }
    });

    it("EEC-8 a secret of ECC_nistP256_AesGcm is not read as one of this policy, and the reverse", async () => {
        const chachaSecret = await makeSecret();
        should(
            readEccEncryptedSecret(chachaSecret.encryptedSecret, {
                ...chachaSecret.readOptions,
                securityPolicy: SecurityPolicy.ECC_nistP256_AesGcm
            }).statusCode
        ).eql(StatusCodes.BadSecurityPolicyRejected);
        const gcmSecret = await makeSecret(password, SecurityPolicy.ECC_nistP256_AesGcm);
        should(
            readEccEncryptedSecret(gcmSecret.encryptedSecret, { ...gcmSecret.readOptions, securityPolicy: aeadPolicy }).statusCode
        ).eql(StatusCodes.BadSecurityPolicyRejected);
    });

    it("EEC-9 a secret for another nonce or another ephemeral key is refused", async () => {
        const { encryptedSecret, readOptions } = await makeSecret();
        should(
            readEccEncryptedSecret(encryptedSecret, { ...readOptions, expectedNonce: Buffer.alloc(32, 8) }).statusCode.isGood()
        ).eql(false);
        const otherKey = await makeSignedEphemeralKey(aeadPolicy, server.privateKey);
        should(
            readEccEncryptedSecret(encryptedSecret, {
                ...readOptions,
                receiverPublicKey: otherKey.publicKey,
                finish: otherKey.finish
            }).statusCode.isGood()
        ).eql(false);
    });
});

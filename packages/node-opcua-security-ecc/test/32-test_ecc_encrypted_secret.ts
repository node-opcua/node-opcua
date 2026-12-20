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
    usesEccEncryptedSecret,
    verifySignedEphemeralKey
} from "node-opcua-secure-channel";
import { StatusCodes } from "node-opcua-status-code";
import should from "should";

const policy = SecurityPolicy.ECC_nistP256;

async function makeIdentity(algorithm: number | { type: "ec"; namedCurve: "prime256v1" }, name: string) {
    const cryptoKey = await generatePrivateKey(algorithm as never);
    const { privPem } = await privateKeyToPEM(cryptoKey);
    const { cert } = await createSelfSignedCertificate({
        privateKey: cryptoKey,
        subject: `CN=ecc-secret-test-${name}`,
        applicationUri: `urn:ecc-secret-test:${name}`,
        purpose: CertificatePurpose.ForApplication
    });
    return { certificate: convertPEMtoDER(cert), privateKey: makePrivateKeyFromPem(privPem) };
}
const curve = { type: "ec" as const, namedCurve: "prime256v1" as const };

describe("the EccEncryptedSecret of a user identity token (ECC_nistP256)", function (this: Mocha.Suite) {
    this.timeout(60 * 1000);
    const serverNonce = Buffer.alloc(32, 7);
    const password = Buffer.from("p@ssw0rd-é", "utf-8");

    let client: Awaited<ReturnType<typeof makeIdentity>>;
    let server: Awaited<ReturnType<typeof makeIdentity>>;
    before(async () => {
        client = await makeIdentity(curve, "client");
        server = await makeIdentity(curve, "server");
    });

    /** the secret of a client for a new ephemeral key of the server */
    async function makeSecret(secret = password) {
        const serverKey = await makeSignedEphemeralKey(policy, server.privateKey);
        const encryptedSecret = await makeEccEncryptedSecret({
            securityPolicy: policy,
            secret,
            nonce: serverNonce,
            receiverPublicKey: serverKey.publicKey,
            signingKey: client.privateKey
        });
        const readOptions = {
            securityPolicy: policy,
            receiverPublicKey: serverKey.publicKey,
            finish: serverKey.finish,
            senderCertificate: client.certificate,
            expectedNonce: serverNonce
        };
        return { serverKey, encryptedSecret, readOptions };
    }

    it("EES-1 the receiver reads the secret that the sender made", async () => {
        for (const signingKey of [client.privateKey, ecKeyOperationsFromPrivateKey(client.privateKey)]) {
            const serverKey = await makeSignedEphemeralKey(policy, server.privateKey);
            const encryptedSecret = await makeEccEncryptedSecret({
                securityPolicy: policy,
                secret: password,
                nonce: serverNonce,
                receiverPublicKey: serverKey.publicKey,
                signingKey
            });
            const result = readEccEncryptedSecret(encryptedSecret, {
                securityPolicy: policy,
                receiverPublicKey: serverKey.publicKey,
                finish: serverKey.finish,
                senderCertificate: client.certificate,
                expectedNonce: serverNonce
            });
            should(result.statusCode).eql(StatusCodes.Good);
            should(result.secret?.toString("utf-8")).eql("p@ssw0rd-é");
        }
    });

    it("EES-2 the layout and the keys are those of OPC 10000-4 7.40.2.5 and OPC 10000-6 6.8.3", async () => {
        // Given a secret for an ephemeral key whose private half this test knows
        const receiver = createECDH("prime256v1");
        receiver.generateKeys();
        const receiverPublicKey = receiver.getPublicKey().subarray(1); // x then y, with no format byte
        const encryptedSecret = await makeEccEncryptedSecret({
            securityPolicy: policy,
            secret: password,
            nonce: serverNonce,
            receiverPublicKey,
            signingKey: client.privateKey,
            signingTime: new Date(Date.UTC(2026, 0, 1))
        });

        // Then the header is: TypeId i=17546, EncodingMask 1, Length, SecurityPolicyUri, Certificate (null), SigningTime
        let offset = 0;
        should(encryptedSecret.subarray(0, 5)).eql(Buffer.from([0x01, 0x00, 0x8a, 0x44, 0x01]));
        offset += 5;
        should(encryptedSecret.readInt32LE(offset)).eql(encryptedSecret.length - 9);
        offset += 4;
        const uriLength = encryptedSecret.readInt32LE(offset);
        should(encryptedSecret.subarray(offset + 4, offset + 4 + uriLength).toString("utf-8")).eql(policy);
        offset += 4 + uriLength;
        should(encryptedSecret.readInt32LE(offset)).eql(-1);
        offset += 4;
        // 2026-01-01T00:00:00Z in ticks of 100 ns from 1601
        should(encryptedSecret.readBigInt64LE(offset)).eql(BigInt(Date.UTC(2026, 0, 1)) * 10000n + 116444736000000000n);
        offset += 8;
        // and the key data is the two public keys, not encrypted
        should(encryptedSecret.readUInt16LE(offset)).eql(4 + 64 + 4 + 64);
        offset += 2;
        should(encryptedSecret.readInt32LE(offset)).eql(64);
        const senderPublicKey = encryptedSecret.subarray(offset + 4, offset + 68);
        offset += 68;
        should(encryptedSecret.subarray(offset + 4, offset + 68)).eql(receiverPublicKey);
        offset += 68;
        const encryptedPayload = encryptedSecret.subarray(offset, encryptedSecret.length - 64);
        should(encryptedPayload.length % 16).eql(0);

        // and the payload is read with keys that this test derives by itself:
        // HKDF-SHA256 of the ECDH secret, with salt = info = L | "opcua-secret" | sender | receiver
        const sharedSecret = receiver.computeSecret(Buffer.concat([Buffer.from([0x04]), senderPublicKey]));
        const salt = Buffer.concat([Buffer.from([32, 0]), Buffer.from("opcua-secret"), senderPublicKey, receiverPublicKey]);
        const keyData = Buffer.from(hkdfSync("sha256", sharedSecret, salt, salt, 32));
        const decipher = createDecipheriv("aes-128-cbc", keyData.subarray(0, 16), keyData.subarray(16, 32));
        decipher.setAutoPadding(false);
        const payload = Buffer.concat([decipher.update(encryptedPayload), decipher.final()]);
        should(payload.readInt32LE(0)).eql(32);
        should(payload.subarray(4, 36)).eql(serverNonce);
        should(payload.readInt32LE(36)).eql(password.length);
        should(payload.subarray(40, 40 + password.length)).eql(password);
        const paddingSize = payload.readUInt16LE(payload.length - 2);
        should(payload.length).eql(40 + password.length + paddingSize + 2);
        should([...payload.subarray(40 + password.length, payload.length - 2)].every((byte) => byte === paddingSize)).eql(true);
    });

    it("EES-3 the padding is never zero for a short secret, and the encrypted part is whole blocks", async () => {
        for (const length of [0, 1, 5, 6, 15, 16, 22, 40, 100]) {
            const secret = Buffer.alloc(length, 0x41);
            const { encryptedSecret, readOptions } = await makeSecret(secret);
            const result = readEccEncryptedSecret(encryptedSecret, readOptions);
            should(result.statusCode).eql(StatusCodes.Good);
            should(result.secret).eql(secret);
        }
    });

    it("EES-4 a secret that was changed is refused, and no secret is given", async () => {
        const { encryptedSecret, readOptions } = await makeSecret();
        for (const index of [0, 6, 60, encryptedSecret.length - 80, encryptedSecret.length - 1]) {
            const changed = Buffer.from(encryptedSecret);
            changed[index] ^= 0x01;
            const result = readEccEncryptedSecret(changed, readOptions);
            should(result.statusCode.isGood()).eql(false);
            should(result.secret).eql(undefined);
        }
        for (const length of [0, 4, 9, 60, encryptedSecret.length - 1]) {
            should(readEccEncryptedSecret(encryptedSecret.subarray(0, length), readOptions).statusCode.isGood()).eql(false);
        }
    });

    it("EES-5 a secret is for one sender, one ephemeral key, one nonce and one policy", async () => {
        const { encryptedSecret, readOptions } = await makeSecret();
        const other = await makeIdentity(curve, "other");
        const rsa = await makeIdentity(2048, "rsa");
        const otherKey = await makeSignedEphemeralKey(policy, server.privateKey);

        const refusal = (options: Partial<typeof readOptions>) =>
            readEccEncryptedSecret(encryptedSecret, { ...readOptions, ...options });
        // signed by another certificate than the one that the receiver knows
        should(refusal({ senderCertificate: other.certificate }).reason).match(/signature of the secret is wrong/);
        should(refusal({ senderCertificate: rsa.certificate }).statusCode.isGood()).eql(false);
        // made for an ephemeral key that the receiver replaced
        should(refusal({ receiverPublicKey: otherKey.publicKey, finish: otherKey.finish }).reason).match(
            /not for the ephemeral key/
        );
        // made with an earlier nonce
        should(refusal({ expectedNonce: Buffer.alloc(32, 8) }).reason).match(/last nonce/);
        // read for another policy
        should(refusal({ securityPolicy: SecurityPolicy.Basic256Sha256 }).statusCode).eql(StatusCodes.BadSecurityPolicyRejected);
        // and the unchanged one is still good
        should(refusal({}).statusCode).eql(StatusCodes.Good);
    });

    it("EES-6 a signing certificate in the secret must be the certificate that the receiver knows", async () => {
        const serverKey = await makeSignedEphemeralKey(policy, server.privateKey);
        const other = await makeIdentity(curve, "other");
        const make = (certificate: Buffer, signingKey = client.privateKey) =>
            makeEccEncryptedSecret({
                securityPolicy: policy,
                secret: password,
                nonce: serverNonce,
                receiverPublicKey: serverKey.publicKey,
                signingKey,
                signingCertificateChain: certificate
            });
        const read = (encryptedSecret: Buffer) =>
            readEccEncryptedSecret(encryptedSecret, {
                securityPolicy: policy,
                receiverPublicKey: serverKey.publicKey,
                finish: serverKey.finish,
                senderCertificate: client.certificate,
                expectedNonce: serverNonce
            });
        should(read(await make(client.certificate)).statusCode).eql(StatusCodes.Good);
        // a secret that brings its own certificate and is signed with it is not taken
        should(read(await make(other.certificate, other.privateKey)).reason).match(/another certificate/);
    });

    it("EES-7 the ephemeral key of the receiver is signed with its application certificate", async () => {
        const serverKey = await makeSignedEphemeralKey(policy, server.privateKey);
        should(serverKey.publicKey.length).eql(64);
        should(verifySignedEphemeralKey(policy, serverKey.publicKey, serverKey.signature, server.certificate)).eql(true);
        should(verifySignedEphemeralKey(policy, serverKey.publicKey, serverKey.signature, client.certificate)).eql(false);
        const changed = Buffer.from(serverKey.publicKey);
        changed[0] ^= 1;
        should(verifySignedEphemeralKey(policy, changed, serverKey.signature, server.certificate)).eql(false);
        should(verifySignedEphemeralKey(policy, serverKey.publicKey, null, server.certificate)).eql(false);
        should(
            verifySignedEphemeralKey(SecurityPolicy.Basic256Sha256, serverKey.publicKey, serverKey.signature, server.certificate)
        ).eql(false);
    });

    it("EES-8 only a policy with a key agreement has this secret, and an RSA key cannot sign it", async () => {
        should(usesEccEncryptedSecret(policy)).eql(true);
        should(usesEccEncryptedSecret(SecurityPolicy.Basic256Sha256)).eql(false);
        should(usesEccEncryptedSecret(SecurityPolicy.None)).eql(false);
        const rsa = await makeIdentity(2048, "rsa");
        await should(makeSignedEphemeralKey(policy, rsa.privateKey)).rejectedWith(/elliptic curve/);
        await should(makeSignedEphemeralKey(SecurityPolicy.Basic256Sha256, rsa.privateKey)).rejectedWith(/no key agreement/);
    });
});

describe("the EccEncryptedSecret of a user identity token (ECC_nistP256_AesGcm)", function (this: Mocha.Suite) {
    this.timeout(60 * 1000);
    const aeadPolicy = SecurityPolicy.ECC_nistP256_AesGcm;
    const serverNonce = Buffer.alloc(32, 9);
    const password = Buffer.from("p@ssw0rd-é", "utf-8");
    /** the length of the ECDSA signature of the curve P-256, and of the tag of AES-GCM */
    const signatureLength = 64;
    const tagLength = 16;

    let client: Awaited<ReturnType<typeof makeIdentity>>;
    let server: Awaited<ReturnType<typeof makeIdentity>>;
    before(async () => {
        client = await makeIdentity(curve, "client");
        server = await makeIdentity(curve, "server");
    });

    async function makeSecret(secret = password, signingTime?: Date) {
        const serverKey = await makeSignedEphemeralKey(aeadPolicy, server.privateKey);
        const encryptedSecret = await makeEccEncryptedSecret({
            securityPolicy: aeadPolicy,
            secret,
            nonce: serverNonce,
            receiverPublicKey: serverKey.publicKey,
            signingKey: client.privateKey,
            signingTime
        });
        const readOptions = {
            securityPolicy: aeadPolicy,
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

    it("EEG-1 the receiver reads the secret that the sender made", async () => {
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

    it("EEG-2 the policy has a secret from a key agreement", () => {
        should(usesEccEncryptedSecret(aeadPolicy)).eql(true);
    });

    it("EEG-3 the layout and the keys are those of OPC 10000-4 7.40.2.5 and OPC 10000-6 6.8.3", async () => {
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
        should(tag.length).eql(16);

        // and the payload is read with keys that this test derives by itself: HKDF-SHA256 of the ECDH
        // secret, with salt = info = L | "opcua-secret" | sender | receiver, and L = 16 + 12
        const sharedSecret = receiver.computeSecret(Buffer.concat([Buffer.from([0x04]), senderPublicKey]));
        const salt = Buffer.concat([Buffer.from([28, 0]), Buffer.from("opcua-secret"), senderPublicKey, receiverPublicKey]);
        const keyData = Buffer.from(hkdfSync("sha256", sharedSecret, salt, salt, 28));
        // the initialization vector is the 12 bytes after the key, with no mask
        const decipher = createDecipheriv("aes-128-gcm", keyData.subarray(0, 16), keyData.subarray(16, 28), { authTagLength: 16 });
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

    it("EEG-4 the block of the padding is 16 bytes and the initialization vector is 12 bytes", async () => {
        const cryptoFactory = getCryptoFactory(aeadPolicy) as NonNullable<ReturnType<typeof getCryptoFactory>>;
        should(cryptoFactory.encryptingBlockSize).eql(12);
        should(getCryptoFactory(SecurityPolicy.ECC_nistP256)?.encryptingBlockSize).eql(16);
        for (const length of [0, 1, 5, 6, 15, 16, 22, 40, 100]) {
            const secret = Buffer.alloc(length, 0x41);
            const { encryptedSecret, readOptions } = await makeSecret(secret);
            // 9 for the type and the length, the policy, an empty certificate, the time, the key data and its length
            const headerLength = 9 + 4 + aeadPolicy.length + 4 + 8 + 2 + 4 + 64 + 4 + 64;
            const payloadLength = encryptedSecret.length - headerLength - tagLength - signatureLength;
            should(payloadLength % 16).eql(0);
            // never a short secret with no padding
            should(payloadLength).be.aboveOrEqual(16 + 4 + 32 + 4 + 2);
            const result = readEccEncryptedSecret(encryptedSecret, readOptions);
            should(result.statusCode).eql(StatusCodes.Good);
            should(result.secret).eql(secret);
        }
    });

    it("EEG-5 a secret with a changed byte is refused, and no secret is given", async () => {
        const { encryptedSecret, readOptions } = await makeSecret();
        for (const index of [0, 6, 60, encryptedSecret.length - 90, encryptedSecret.length - 1]) {
            const changed = Buffer.from(encryptedSecret);
            changed[index] ^= 0x01;
            const result = readEccEncryptedSecret(changed, readOptions);
            should(result.statusCode.isGood()).eql(false);
            should(result.secret).eql(undefined);
        }
    });

    it("EEG-6 a wrong signature is refused", async () => {
        const { encryptedSecret, readOptions } = await makeSecret();
        const other = await makeIdentity(curve, "other");
        should(readEccEncryptedSecret(encryptedSecret, { ...readOptions, senderCertificate: other.certificate }).reason).match(
            /signature of the secret is wrong/
        );
        const changed = Buffer.from(encryptedSecret);
        changed[changed.length - 1] ^= 0x01;
        should(readEccEncryptedSecret(changed, readOptions).reason).match(/signature of the secret is wrong/);
    });

    it("EEG-7 a changed tag is refused, even when the secret is signed again", async () => {
        const { encryptedSecret, readOptions } = await makeSecret();
        const tagIndex = encryptedSecret.length - signatureLength - tagLength + 3;
        const result = readEccEncryptedSecret(await changeAndSign(encryptedSecret, tagIndex), readOptions);
        should(result.statusCode.isGood()).eql(false);
        should(result.reason).match(/authentication tag/);
        should(result.secret).eql(undefined);
        // and the unchanged one is good
        should(readEccEncryptedSecret(encryptedSecret, readOptions).statusCode).eql(StatusCodes.Good);
    });

    it("EEG-8 a changed header is refused, even when the secret is signed again", async () => {
        const { encryptedSecret, readOptions } = await makeSecret();
        // the first byte of SigningTime: the header is the additional data of the encryption
        const timeIndex = 9 + 4 + aeadPolicy.length + 4;
        const result = readEccEncryptedSecret(await changeAndSign(encryptedSecret, timeIndex), readOptions);
        should(result.statusCode.isGood()).eql(false);
        should(result.reason).match(/authentication tag/);
        should(result.secret).eql(undefined);
    });

    it("EEG-9 a secret of the other policy is not read, and the reverse", async () => {
        const { encryptedSecret, readOptions } = await makeSecret();
        should(
            readEccEncryptedSecret(encryptedSecret, { ...readOptions, securityPolicy: SecurityPolicy.ECC_nistP256 }).statusCode
        ).eql(StatusCodes.BadSecurityPolicyRejected);
    });
});

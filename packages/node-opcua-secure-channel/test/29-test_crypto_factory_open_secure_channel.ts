import "mocha";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { type IKeyOperations, keyOperationsFromPrivateKey, readCertificateChain, readPrivateKey } from "node-opcua-crypto";
import { getFixture } from "node-opcua-test-fixtures";
import should from "should";
import { toCryptoKeyObject } from "../source/key_object.js";
import {
    asymmetricDecryptWithKeyOpsSync,
    type CryptoFactory,
    getAsymmetricKeyType,
    getCryptoFactory,
    getSecureChannelNonceLength,
    hasAsymmetricEncryption,
    makeOpenSecureChannelSecurityOptions,
    SecurityPolicy
} from "../source/security_policy.js";

// What the table of policies says about the OpenSecureChannel message, and the options that the
// client and the server build from it. The five RSA policies keep the values they had when the
// client and the server each computed them.
const expected: { securityPolicy: SecurityPolicy; nonceLength: number; blockPaddingSize: number }[] = [
    { securityPolicy: SecurityPolicy.Basic128Rsa15, nonceLength: 16, blockPaddingSize: 11 },
    { securityPolicy: SecurityPolicy.Basic256, nonceLength: 32, blockPaddingSize: 42 },
    { securityPolicy: SecurityPolicy.Basic256Sha256, nonceLength: 32, blockPaddingSize: 42 },
    { securityPolicy: SecurityPolicy.Aes128_Sha256_RsaOaep, nonceLength: 32, blockPaddingSize: 42 },
    { securityPolicy: SecurityPolicy.Aes256_Sha256_RsaPss, nonceLength: 32, blockPaddingSize: 66 }
];

function factoryOf(securityPolicy: SecurityPolicy): CryptoFactory {
    const cryptoFactory = getCryptoFactory(securityPolicy);
    if (!cryptoFactory) {
        throw new Error(`no crypto factory for ${securityPolicy}`);
    }
    return cryptoFactory;
}

/** A view of key operations with no synchronous form, as a remote provider has. */
function asAsyncOnly(ops: IKeyOperations): IKeyOperations {
    return {
        sign: ops.sign.bind(ops),
        decryptBlock: ops.decryptBlock.bind(ops),
        getKeyMetadata: ops.getKeyMetadata.bind(ops)
    };
}

describe("CryptoFactory: what a policy says about the OpenSecureChannel message", () => {
    for (const { securityPolicy, nonceLength } of expected) {
        it(`CF-1 ${securityPolicy} is for RSA keys, encrypts the message, and has a nonce of ${nonceLength} bytes`, () => {
            const cryptoFactory = factoryOf(securityPolicy);
            should(getAsymmetricKeyType(cryptoFactory)).eql("rsa");
            should(hasAsymmetricEncryption(cryptoFactory)).eql(true);
            should(getSecureChannelNonceLength(cryptoFactory)).eql(nonceLength);
            // an RSA policy has one value for it: the nonce length is the value the client and the
            // server used before
            should(cryptoFactory.secureChannelNonceLength).be.undefined();
            should(getSecureChannelNonceLength(cryptoFactory)).eql(cryptoFactory.symmetricKeyLength);
        });
    }

    it("CF-2 a factory that does not have the new fields is read as an RSA policy that encrypts", () => {
        // Given a factory as code outside this package can have written it
        const { asymmetricKeyType, asymmetricEncryption, ...older } = factoryOf(SecurityPolicy.Basic256Sha256);
        should(asymmetricKeyType).eql("rsa");
        should(asymmetricEncryption).eql(true);
        const cryptoFactory: CryptoFactory = { ...older, symmetricKeyLength: 24 };

        should(getAsymmetricKeyType(cryptoFactory)).eql("rsa");
        should(hasAsymmetricEncryption(cryptoFactory)).eql(true);
        should(getSecureChannelNonceLength(cryptoFactory)).eql(24);
    });

    it("CF-3 the new fields are read when a factory has them", () => {
        const cryptoFactory: CryptoFactory = {
            ...factoryOf(SecurityPolicy.Basic256Sha256),
            asymmetricKeyType: "ec",
            secureChannelNonceLength: 64,
            asymmetricEncryption: false
        };
        should(getAsymmetricKeyType(cryptoFactory)).eql("ec");
        should(hasAsymmetricEncryption(cryptoFactory)).eql(false);
        should(getSecureChannelNonceLength(cryptoFactory)).eql(64);
    });
});

describe("makeOpenSecureChannelSecurityOptions", () => {
    // the sender: a key of 1024 bits; the receiver: a key of 2048 bits
    const senderCertificate = readCertificateChain(getFixture("certs/client_cert_1024.pem"))[0];
    const senderOps = keyOperationsFromPrivateKey(readPrivateKey(getFixture("certs/client_key_1024.pem")));
    const receiver = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const receiverPublicKey = toCryptoKeyObject(receiver.publicKey);
    const receiverOps = keyOperationsFromPrivateKey({ hidden: toCryptoKeyObject(receiver.privateKey) });

    for (const { securityPolicy, blockPaddingSize } of expected) {
        it(`CF-4 ${securityPolicy}: sizes from the two keys, a signature that verifies, a block that decrypts`, () => {
            const cryptoFactory = factoryOf(securityPolicy);

            const options = makeOpenSecureChannelSecurityOptions(cryptoFactory, senderOps, receiverPublicKey, null);

            // the signature has the length of the key of the sender
            should(options.signatureLength).eql(128);
            // a block has the length of the key of the receiver, less the padding of the policy
            should(options.cipherBlockSize).eql(256);
            should(options.plainBlockSize).eql(256 - blockPaddingSize);
            should(cryptoFactory.blockPaddingSize).eql(blockPaddingSize);

            // the local provider signs synchronously
            should(options.signBufferAsyncFunc).be.undefined();
            const chunk = randomBytes(300);
            const sign = options.signBufferFunc as (chunk: Buffer) => Buffer;
            const signature = sign(chunk);
            should(signature.length).eql(128);
            should(cryptoFactory.asymmetricVerify(chunk, signature, senderCertificate)).eql(true);

            const plain = randomBytes(options.plainBlockSize);
            const encrypt = options.encryptBufferFunc as (chunk: Buffer) => Buffer;
            const cipher = encrypt(plain);
            should(cipher.length).eql(256);
            should(asymmetricDecryptWithKeyOpsSync(cryptoFactory, cipher, receiverOps).equals(plain)).eql(true);
        });
    }

    it("CF-5 a provider with no synchronous form signs asynchronously, with the metadata given by the caller", async () => {
        const cryptoFactory = factoryOf(SecurityPolicy.Basic256Sha256);
        const asyncOps = asAsyncOnly(senderOps);

        const options = makeOpenSecureChannelSecurityOptions(
            cryptoFactory,
            asyncOps,
            receiverPublicKey,
            await asyncOps.getKeyMetadata()
        );

        should(options.signBufferFunc).be.undefined();
        should(options.signatureLength).eql(128);
        const chunk = randomBytes(300);
        const sign = options.signBufferAsyncFunc as (chunk: Buffer) => Promise<Buffer>;
        const signature = await sign(chunk);
        should(cryptoFactory.asymmetricVerify(chunk, signature, senderCertificate)).eql(true);

        // without the metadata the options cannot be made
        should(() => makeOpenSecureChannelSecurityOptions(cryptoFactory, asyncOps, receiverPublicKey, null)).throw(
            /key metadata not resolved/
        );
    });

    it("CF-6 a policy that is not for RSA keys, or that does not encrypt, is refused", () => {
        const rsa = factoryOf(SecurityPolicy.Basic256Sha256);
        for (const cryptoFactory of [
            { ...rsa, asymmetricKeyType: "ec" as const },
            { ...rsa, asymmetricEncryption: false }
        ]) {
            should(() => makeOpenSecureChannelSecurityOptions(cryptoFactory, senderOps, receiverPublicKey, null)).throw(
                /is not implemented/
            );
        }
    });

    it("CF-7 a block is not decrypted for a policy with no asymmetric encryption", () => {
        const rsa = factoryOf(SecurityPolicy.Basic256Sha256);
        const cipher = (
            makeOpenSecureChannelSecurityOptions(rsa, senderOps, receiverPublicKey, null).encryptBufferFunc as (
                chunk: Buffer
            ) => Buffer
        )(randomBytes(100));
        should(asymmetricDecryptWithKeyOpsSync(rsa, cipher, receiverOps).length).eql(100);

        const noEncryption = { ...rsa, asymmetricEncryption: false };
        should(() => asymmetricDecryptWithKeyOpsSync(noEncryption, cipher, receiverOps)).throw(/has no asymmetric encryption/);
    });
});

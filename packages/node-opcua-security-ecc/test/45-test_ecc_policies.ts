import "mocha";
import {
    type CryptoFactory,
    definePolicy,
    ecdsaSign,
    ecdsaVerify,
    ecdsaVerifyChunk,
    getCryptoFactory,
    getDefinedPolicy,
    noAsymmetricEncryption,
    SecurityPolicy
} from "node-opcua-secure-channel";
import should from "should";
import { defineEccPolicies } from "../source/ecc_policies.js";
import { EccPolicies, eccSecurityPolicies } from "../source/index.js";

const experimental =
    "a SecureChannel with a SecurityPolicy for a key on an elliptic curve (eccSecurityPolicies, such as ECC_nistP256) is experimental: do not use it in production where security matters, see EXPERIMENTAL.md";

/** The fields of a factory that are not functions; the key establishment gives its fields that are not functions. */
function dataFieldsOf(cryptoFactory: CryptoFactory): Record<string, unknown> {
    const result: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(cryptoFactory)) {
        if (typeof value === "function") {
            continue;
        }
        if (key === "keyEstablishment") {
            const { name, initiatorNonceLength, responderNonceLength } = value as NonNullable<CryptoFactory["keyEstablishment"]>;
            result[key] = { name, initiatorNonceLength, responderNonceLength };
            continue;
        }
        result[key] = value;
    }
    return result;
}

// the values of the factories when they were in node-opcua-secure-channel
const nistP256 = {
    securityPolicy: "http://opcfoundation.org/UA/SecurityPolicy#ECC_nistP256",
    securityLevel: 7,
    obsolete: true,
    experimental,
    asymmetricKeyType: "ec",
    asymmetricEncryption: false,
    secureChannelNonceLength: 64,
    legacySequenceNumbers: false,
    keyEstablishment: { name: "ecdh-prime256v1", initiatorNonceLength: 64, responderNonceLength: 64 },
    keyDerivationHash: "SHA-256",
    certificateCurves: ["prime256v1"],
    ecdsaSignParams: { hash: "SHA-256" },
    derivedEncryptionKeyLength: 16,
    derivedSignatureKeyLength: 32,
    encryptingBlockSize: 16,
    signatureLength: 32,
    symmetricKeyLength: 16,
    maximumAsymmetricKeyLength: 32,
    minimumAsymmetricKeyLength: 32,
    asymmetricSignatureAlgorithm: "http://www.w3.org/2001/04/xmldsig-more#ecdsa-sha256",
    asymmetricEncryptionAlgorithm: "",
    blockPaddingSize: 0,
    symmetricEncryptionAlgorithm: "aes-128-cbc",
    sha1or256: "SHA256"
};
const nistP256AesGcm = {
    ...nistP256,
    securityPolicy: "http://opcfoundation.org/UA/SecurityPolicy#ECC_nistP256_AesGcm",
    obsolete: false,
    authenticatedEncryption: true,
    secureChannelEnhancements: true,
    certificateThumbprintHash: "sha256",
    derivedEncryptionKeyLength: 16,
    derivedSignatureKeyLength: 0,
    encryptingBlockSize: 12,
    signatureLength: 16,
    symmetricKeyLength: 16,
    symmetricEncryptionAlgorithm: "aes-128-gcm"
};
const nistP256ChaChaPoly = {
    ...nistP256AesGcm,
    securityPolicy: "http://opcfoundation.org/UA/SecurityPolicy#ECC_nistP256_ChaChaPoly",
    derivedEncryptionKeyLength: 32,
    derivedSignatureKeyLength: 0,
    encryptingBlockSize: 12,
    signatureLength: 16,
    symmetricKeyLength: 32,
    symmetricEncryptionAlgorithm: "chacha20-poly1305"
};
// the values of the profiles 2285 and 2284 of the OPC Foundation
const nistP384AesGcm = {
    ...nistP256AesGcm,
    securityPolicy: "http://opcfoundation.org/UA/SecurityPolicy#ECC_nistP384_AesGcm",
    securityLevel: 8,
    secureChannelNonceLength: 96,
    keyEstablishment: { name: "ecdh-secp384r1", initiatorNonceLength: 96, responderNonceLength: 96 },
    keyDerivationHash: "SHA-384",
    certificateCurves: ["secp384r1"],
    certificateThumbprintHash: "sha384",
    ecdsaSignParams: { hash: "SHA-384" },
    asymmetricSignatureAlgorithm: "http://www.w3.org/2001/04/xmldsig-more#ecdsa-sha384",
    maximumAsymmetricKeyLength: 48,
    minimumAsymmetricKeyLength: 48,
    derivedEncryptionKeyLength: 32,
    symmetricKeyLength: 32,
    symmetricEncryptionAlgorithm: "aes-256-gcm"
};
const nistP384ChaChaPoly = {
    ...nistP384AesGcm,
    securityPolicy: "http://opcfoundation.org/UA/SecurityPolicy#ECC_nistP384_ChaChaPoly",
    symmetricEncryptionAlgorithm: "chacha20-poly1305"
};

const table = [
    { name: "nistP256", policy: SecurityPolicy.ECC_nistP256, expected: nistP256 },
    { name: "nistP256AesGcm", policy: SecurityPolicy.ECC_nistP256_AesGcm, expected: nistP256AesGcm },
    { name: "nistP256ChaChaPoly", policy: SecurityPolicy.ECC_nistP256_ChaChaPoly, expected: nistP256ChaChaPoly },
    { name: "nistP384AesGcm", policy: SecurityPolicy.ECC_nistP384_AesGcm, expected: nistP384AesGcm },
    { name: "nistP384ChaChaPoly", policy: SecurityPolicy.ECC_nistP384_ChaChaPoly, expected: nistP384ChaChaPoly }
] as const;

describe("SE the SecurityPolicies of node-opcua-security-ecc", () => {
    it("SE-1 the five policies are defined, and getCryptoFactory gives their factories", () => {
        should(Object.keys(EccPolicies)).eql(table.map(({ name }) => name));
        should(Object.isFrozen(EccPolicies)).eql(true);
        for (const { name, policy } of table) {
            const definition = EccPolicies[name];
            should(definition.securityPolicy).eql(policy);
            should(definition.uri).eql(policy);
            should(definition.cryptoFactory.securityPolicy).eql(policy);
            should(getCryptoFactory(policy)).equal(definition.cryptoFactory);
            should(getDefinedPolicy(policy)).equal(definition);
        }
        should([...eccSecurityPolicies]).eql(table.map(({ policy }) => policy));
    });

    for (const { name, policy, expected } of table) {
        it(`SE-2 the factory of ${name} keeps its values`, () => {
            const cryptoFactory = getCryptoFactory(policy) as CryptoFactory;
            should(dataFieldsOf(cryptoFactory)).eql(expected);
            // and its functions are the functions of node-opcua-secure-channel for a key on a curve
            should(cryptoFactory.asymmetricSign).equal(ecdsaSign);
            should(cryptoFactory.asymmetricVerify).equal(ecdsaVerify);
            should(cryptoFactory.asymmetricVerifyChunk).equal(ecdsaVerifyChunk);
            should(cryptoFactory.asymmetricEncrypt).equal(noAsymmetricEncryption);
            should(cryptoFactory.asymmetricDecrypt).equal(noAsymmetricEncryption);
            should(() => cryptoFactory.asymmetricEncrypt(Buffer.alloc(16), Buffer.alloc(0) as never)).throw(
                new Error(`the policy ${policy} has no asymmetric encryption`)
            );
        });
    }

    it("SE-3 to define the policies a second time gives the same definitions and does not throw", () => {
        // what a second copy of the package does when it is loaded in the same process
        const again = defineEccPolicies();
        should(again).not.equal(EccPolicies);
        should(again.nistP256).equal(EccPolicies.nistP256);
        should(again.nistP256AesGcm).equal(EccPolicies.nistP256AesGcm);
        should(again.nistP256ChaChaPoly).equal(EccPolicies.nistP256ChaChaPoly);
        should(again.nistP384AesGcm).equal(EccPolicies.nistP384AesGcm);
        should(again.nistP384ChaChaPoly).equal(EccPolicies.nistP384ChaChaPoly);
        // definePolicy itself still refuses a second definition
        should(() => definePolicy({ uri: SecurityPolicy.ECC_nistP256, extends: SecurityPolicy.Basic256Sha256 })).throw(
            /is already defined/
        );
    });

    it("SE-4 definePolicy still refuses the uri of a policy that node-opcua-secure-channel defines", () => {
        should(() => definePolicy({ uri: SecurityPolicy.Basic256Sha256, extends: SecurityPolicy.Basic256Sha256 })).throw(
            /is the uri of a policy of node-opcua/
        );
        should(() => definePolicy({ uri: SecurityPolicy.Basic128, extends: SecurityPolicy.Basic256Sha256 })).throw(
            /is the uri of a policy of node-opcua/
        );
        should(() => definePolicy({ uri: "urn:x#ECC_nistP256", extends: SecurityPolicy.Basic256Sha256 })).throw(
            /is the name of a policy of node-opcua/
        );
    });
});

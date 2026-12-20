import "mocha";
import "../source/index.js";
import { messageLogger } from "node-opcua-debug";
import {
    assertSecurityPolicyIsAvailable,
    type CryptoFactory,
    coerceSecurityPolicy,
    definePolicy,
    eccSecurityPolicies,
    fromURI,
    getCryptoFactory,
    getSecurityPolicyKeyType,
    isSecurityPolicyDefinition,
    reportSecurityPolicyIsExperimental,
    SecurityPolicy,
    toURI
} from "node-opcua-secure-channel";
import { _unregisterSecurityPolicyForTest } from "node-opcua-secure-channel/testHelpers.js";
import should from "should";

const uriOf = (name: string) => `urn:node-opcua:test:SecurityPolicy#${name}`;

describe("DP defining a SecurityPolicy outside of the package", () => {
    const defined: string[] = [];
    const define = (name: string, extra?: Partial<Omit<CryptoFactory, "securityPolicy">>) => {
        const uri = uriOf(name);
        defined.push(uri);
        return definePolicy({ uri, extends: SecurityPolicy.ECC_nistP256_AesGcm, cryptoFactory: extra });
    };
    afterEach(() => {
        for (const uri of defined.splice(0)) {
            _unregisterSecurityPolicyForTest(uri);
        }
    });

    it("DP-1 a defined policy is known by the functions of the module", () => {
        const def = define("One");
        const uri = uriOf("One");
        should(isSecurityPolicyDefinition(def)).eql(true);
        should(isSecurityPolicyDefinition({ uri })).eql(false);
        should(def.uri).eql(uri);
        should(def.securityPolicy as string).eql(uri);
        should(getCryptoFactory(def.securityPolicy)).equal(def.cryptoFactory);
        should(def.cryptoFactory.securityPolicy as string).eql(uri);
        should(fromURI(uri) as string).eql(uri);
        should(toURI(def.securityPolicy)).eql(uri);
        should(coerceSecurityPolicy(def) as string).eql(uri);
        should(coerceSecurityPolicy(uri) as string).eql(uri);
        should(getSecurityPolicyKeyType(def.securityPolicy)).eql("ec");
        should(Object.isFrozen(def)).eql(true);
        should(Object.isFrozen(def.cryptoFactory)).eql(true);
    });

    it("DP-2 an unknown uri is still invalid", () => {
        should(fromURI(uriOf("Unknown"))).eql(SecurityPolicy.Invalid);
        should(getCryptoFactory(uriOf("Unknown") as SecurityPolicy)).eql(null);
        define("Two");
        _unregisterSecurityPolicyForTest(uriOf("Two"));
        should(fromURI(uriOf("Two"))).eql(SecurityPolicy.Invalid);
    });

    it("DP-3 a definition that is not valid throws", () => {
        const def = define("Three");
        should(() => definePolicy({ uri: uriOf("Three"), extends: SecurityPolicy.ECC_nistP256 })).throw(/Three/);
        should(() => definePolicy({ uri: SecurityPolicy.Basic256Sha256, extends: SecurityPolicy.ECC_nistP256 })).throw(/uri/);
        should(() => definePolicy({ uri: "urn:x#Basic256Sha256", extends: SecurityPolicy.ECC_nistP256 })).throw(/Basic256Sha256/);
        should(() => definePolicy({ uri: "urn:x#", extends: SecurityPolicy.ECC_nistP256 })).throw(/#/);
        should(() => definePolicy({ uri: "urn:x:NoFragment", extends: SecurityPolicy.ECC_nistP256 })).throw(/#/);
        should(() => definePolicy({ uri: uriOf("OfNone"), extends: SecurityPolicy.None })).throw(/CryptoFactory/);
        should(() => definePolicy({ uri: uriOf("NoFactory"), extends: SecurityPolicy.Basic192Rsa15 })).throw(/CryptoFactory/);
        // a failed definition leaves nothing behind
        should(fromURI(uriOf("NoFactory"))).eql(SecurityPolicy.Invalid);
        // the first definition is kept
        should(getCryptoFactory(def.securityPolicy)).equal(def.cryptoFactory);
    });

    it("DP-4 the fields of cryptoFactory replace the fields of the parent, and the parent is not changed", () => {
        const parent = getCryptoFactory(SecurityPolicy.ECC_nistP256_AesGcm);
        const parentSnapshot = { ...parent };
        const def = define("Four", { symmetricKeyLength: 99, derivedEncryptionKeyLength: 98 });
        should(def.cryptoFactory.symmetricKeyLength).eql(99);
        should(def.cryptoFactory.derivedEncryptionKeyLength).eql(98);
        should(def.cryptoFactory.signatureLength).eql(parent?.signatureLength);
        should({ ...parent }).eql(parentSnapshot);
        should(parent?.securityPolicy).eql(SecurityPolicy.ECC_nistP256_AesGcm);
        // a definition can extend another definition
        const child = definePolicy({ uri: uriOf("FourChild"), extends: def });
        defined.push(uriOf("FourChild"));
        should(child.cryptoFactory.symmetricKeyLength).eql(99);
        should(child.cryptoFactory.securityPolicy as string).eql(uriOf("FourChild"));
    });

    it("DP-5 assertSecurityPolicyIsAvailable gives the reason", () => {
        const unavailable = define("Five", { isAvailable: () => "the runtime has no such cipher" });
        const available = define("FiveBis", { isAvailable: () => null });
        should(() => assertSecurityPolicyIsAvailable(unavailable.securityPolicy)).throw(
            new Error(`the SecurityPolicy ${uriOf("Five")} is not available: the runtime has no such cipher`)
        );
        should(() => assertSecurityPolicyIsAvailable(available.securityPolicy)).not.throw();
        should(() => assertSecurityPolicyIsAvailable(define("FiveNone").securityPolicy)).not.throw();
        should(() => assertSecurityPolicyIsAvailable(SecurityPolicy.Basic256Sha256)).not.throw();
        should(() => assertSecurityPolicyIsAvailable(SecurityPolicy.None)).not.throw();
    });

    it("DP-6 getSecurityPolicyKeyType agrees with eccSecurityPolicies for each policy of node-opcua", () => {
        const withNoFactory = [
            SecurityPolicy.Basic128,
            SecurityPolicy.Basic192,
            SecurityPolicy.Basic192Rsa15,
            SecurityPolicy.Basic256Rsa15,
            SecurityPolicy.PubSub_Aes128_CTR,
            SecurityPolicy.PubSub_Aes256_CTR
        ];
        for (const policy of Object.values(SecurityPolicy)) {
            const keyType = getSecurityPolicyKeyType(policy);
            // the old test: a policy for a curve, or not
            should({ policy, isEc: keyType === "ec" }).eql({ policy, isEc: eccSecurityPolicies.includes(policy) });
            if (policy === SecurityPolicy.None || policy === SecurityPolicy.Invalid || withNoFactory.includes(policy)) {
                should({ policy, keyType }).eql({ policy, keyType: null });
            } else {
                should({ policy, keyType }).eql({ policy, keyType: eccSecurityPolicies.includes(policy) ? "ec" : "rsa" });
            }
        }
    });

    it("DP-7 a message of experimental is logged one time for each distinct message", () => {
        const logged: string[] = [];
        const onWarning = ((message: string) => logged.push(message)) as unknown as () => void;
        messageLogger.on("warningMessage", onWarning);
        try {
            const first = define("SevenA", { experimental: "DP-7 message one" });
            const second = define("SevenB", { experimental: "DP-7 message one" });
            const third = define("SevenC", { experimental: "DP-7 message two" });
            const sameEverywhere = define("SevenD", { experimental: undefined });
            reportSecurityPolicyIsExperimental(first.cryptoFactory);
            reportSecurityPolicyIsExperimental(second.cryptoFactory);
            reportSecurityPolicyIsExperimental(first.cryptoFactory);
            reportSecurityPolicyIsExperimental(third.cryptoFactory);
            reportSecurityPolicyIsExperimental(sameEverywhere.cryptoFactory);
        } finally {
            messageLogger.off("warningMessage", onWarning);
        }
        should(logged.filter((m) => m.includes("DP-7 message one")).length).eql(1);
        should(logged.filter((m) => m.includes("DP-7 message two")).length).eql(1);
    });
});

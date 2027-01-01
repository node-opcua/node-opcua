import "mocha";
import { messageLogger } from "node-opcua-debug";
import should from "should";
import type { SecurityPolicyDefinition } from "../source/define_policy.js";
import {
    assertSecurityPolicyIsAvailable,
    eccSecurityPolicies,
    getCryptoFactory,
    getSecurityPolicyKeyType,
    SecurityPolicy
} from "../source/index.js";
import {
    _unregisterSecurityPolicyForTest,
    findSecurityPolicyDefinition,
    registerSecurityPolicy
} from "../source/security_policy_registry.js";

// node-opcua-secure-channel does not depend on node-opcua-security-ecc, so the tests of this package do
// not load it. A runner that puts the tests of several packages in one process can load it: the test
// takes the definitions out of the table, and puts them back after.
describe("SC a policy that a package of node-opcua defines, when the application did not import the package", () => {
    let loaded: SecurityPolicyDefinition[] = [];
    before(() => {
        loaded = eccSecurityPolicies.map((policy) => findSecurityPolicyDefinition(policy)).filter((d) => d !== undefined);
        for (const definition of loaded) {
            _unregisterSecurityPolicyForTest(definition.uri);
        }
    });
    after(() => {
        for (const definition of loaded) {
            registerSecurityPolicy(definition);
        }
    });

    it("SC-1 assertSecurityPolicyIsAvailable names the package, and getCryptoFactory gives null", () => {
        const logged: string[] = [];
        const onError = ((...args: unknown[]) => logged.push(args.join(" "))) as unknown as () => void;
        messageLogger.on("errorMessage", onError);
        try {
            for (const policy of eccSecurityPolicies) {
                should(() => assertSecurityPolicyIsAvailable(policy)).throw(
                    new Error(
                        `the SecurityPolicy ${policy} needs the package node-opcua-security-ecc: import it in your application`
                    )
                );
                should(getCryptoFactory(policy)).eql(null);
                should(getSecurityPolicyKeyType(policy)).eql(null);
            }
        } finally {
            messageLogger.off("errorMessage", onError);
        }
        should(logged.filter((m) => m.includes("needs the package node-opcua-security-ecc")).length).eql(
            eccSecurityPolicies.length
        );
        should(() => assertSecurityPolicyIsAvailable(SecurityPolicy.ECC_nistP256_AesGcm)).throw(/node-opcua-security-ecc/);
        // a core policy, and a policy of the enum with no factory, do not name a package
        should(() => assertSecurityPolicyIsAvailable(SecurityPolicy.Basic256Sha256)).not.throw();
        should(() => assertSecurityPolicyIsAvailable(SecurityPolicy.Basic128)).not.throw();
    });
});

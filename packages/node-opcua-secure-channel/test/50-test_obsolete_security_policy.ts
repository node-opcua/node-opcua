import "mocha";
import should from "should";
import { definePolicy, getCryptoFactory, getSecurityPolicyKeyType, SecurityPolicy } from "../source/index.js";
import { _unregisterSecurityPolicyForTest } from "../source/security_policy_registry.js";

describe("SC the obsolete flag of a CryptoFactory", () => {
    it("SC-1 of the RSA policies, only Basic128Rsa15 and Basic256 are obsolete", () => {
        // getSecurityPolicyKeyType does not log for a policy that has no factory. The ECC policies are in the
        // tests of node-opcua-security-ecc: a runner with several packages in one process can load them here
        const usable = Object.values(SecurityPolicy).filter((policy) => getSecurityPolicyKeyType(policy) === "rsa");
        should(usable).containEql(SecurityPolicy.Basic256Sha256);
        const obsolete = usable.filter((policy) => getCryptoFactory(policy)?.obsolete);
        should(obsolete.sort()).eql([SecurityPolicy.Basic128Rsa15, SecurityPolicy.Basic256].sort());
    });

    it("SC-2 a policy defined from an obsolete one is obsolete, unless it gives its own value", () => {
        const uris = ["urn:node-opcua:test:SecurityPolicy#ObsoleteChild", "urn:node-opcua:test:SecurityPolicy#CurrentChild"];
        try {
            const child = definePolicy({ uri: uris[0], extends: SecurityPolicy.Basic256 });
            should(child.cryptoFactory.obsolete).eql(true);
            const current = definePolicy({
                uri: uris[1],
                extends: SecurityPolicy.Basic256,
                cryptoFactory: { obsolete: false }
            });
            should(current.cryptoFactory.obsolete).eql(false);
        } finally {
            uris.forEach(_unregisterSecurityPolicyForTest);
        }
    });
});

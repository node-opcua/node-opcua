import "mocha";
import { definePolicy, getCryptoFactory, getSecurityPolicyLevel, SecurityPolicy } from "node-opcua-secure-channel";
import "node-opcua-security-ecc";
import should from "should";
import { securityPolicyLevel } from "../source/select_discovery_endpoint.js";

describe("the security level of a SecurityPolicy comes from its CryptoFactory", () => {
    it("PD-3 the securityLevel of each core factory is the level of securityPolicyLevel", () => {
        let count = 0;
        for (const uri of Object.values(SecurityPolicy)) {
            // getSecurityPolicyLevel does not log for a policy that has no factory
            const level = getSecurityPolicyLevel(uri);
            if (level === undefined) {
                continue;
            }
            count++;
            should(level).eql(securityPolicyLevel(uri));
            should(getCryptoFactory(uri as SecurityPolicy)?.securityLevel).eql(level);
        }
        should(count).be.eql(10);
    });

    it("PD-4 a defined policy has the level of its parent, or its own", () => {
        const child = definePolicy({
            uri: "urn:node-opcua:test:SecurityPolicy#LevelChild",
            extends: SecurityPolicy.ECC_nistP256_AesGcm
        });
        should(securityPolicyLevel(child.uri)).eql(securityPolicyLevel(SecurityPolicy.ECC_nistP256_AesGcm));
        should(securityPolicyLevel(child.uri)).eql(7);

        const strong = definePolicy({
            uri: "urn:node-opcua:test:SecurityPolicy#LevelNine",
            extends: SecurityPolicy.ECC_nistP256_AesGcm,
            cryptoFactory: { securityLevel: 9 }
        });
        should(securityPolicyLevel(strong.uri)).eql(9);
        // a policy that is not known has the level 0
        should(securityPolicyLevel("urn:node-opcua:test:SecurityPolicy#Unknown")).eql(0);
    });
});

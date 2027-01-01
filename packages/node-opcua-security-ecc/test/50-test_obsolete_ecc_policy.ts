import "mocha";
import { eccSecurityPolicies, getCryptoFactory, SecurityPolicy } from "node-opcua-secure-channel";
import should from "should";
import "../source/index.js";

describe("the obsolete flag of the ECC policies", () => {
    it("OB-1 only ECC_nistP256 is obsolete: the policies that are built from it are not", () => {
        for (const policy of eccSecurityPolicies) {
            const factory = getCryptoFactory(policy);
            should.exist(factory);
            should(!!factory?.obsolete).eql(policy === SecurityPolicy.ECC_nistP256, policy);
        }
        should(eccSecurityPolicies).containEql(SecurityPolicy.ECC_nistP256);
    });
});

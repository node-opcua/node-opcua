import "mocha";
import { SecurityPolicy } from "node-opcua-secure-channel";
import should from "should";

import { OPCUAServer } from "../source/index.js";

describe("OPCUAServer and a SecurityPolicy for a key on an elliptic curve", () => {
    it("refuses ECC_nistP256 in securityPolicies: the signatures of a session are not there for it", () => {
        should(() => new OPCUAServer({ securityPolicies: [SecurityPolicy.Basic256Sha256, SecurityPolicy.ECC_nistP256] })).throw(
            /a session cannot be created with the security policy .*ECC_nistP256 yet/
        );
    });
});

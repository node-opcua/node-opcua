import "mocha";
import { SecurityPolicy } from "node-opcua-secure-channel";
import { MessageSecurityMode } from "node-opcua-types";
import should from "should";

import { OPCUAClient } from "../source/index.js";

describe("OPCUAClient and a SecurityPolicy for a key on an elliptic curve", () => {
    it("connect refuses ECC_nistP256 at once: the signatures of a session are not there for it", async () => {
        const client = OPCUAClient.create({
            connectionStrategy: { maxRetry: 0 },
            securityMode: MessageSecurityMode.SignAndEncrypt,
            securityPolicy: SecurityPolicy.ECC_nistP256
        });

        let error: Error | undefined;
        try {
            // the port is not used: the client refuses before it connects
            await client.connect("opc.tcp://localhost:1");
        } catch (err) {
            error = err as Error;
        }

        should(error?.message).match(/a session cannot be created with the security policy .*ECC_nistP256 yet/);
    });
});

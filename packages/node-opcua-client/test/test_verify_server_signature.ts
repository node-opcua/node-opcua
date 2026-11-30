import { KeyObject, randomBytes } from "node:crypto";
import "mocha";
import { coercePEMorDerToPrivateKey, type PrivateKey } from "node-opcua-crypto";
import { CertificatePurpose, convertPEMtoDER, createSelfSignedCertificate, generateKeyPair } from "node-opcua-crypto/web";
import { computeSignature, MessageSecurityMode, SecurityPolicy } from "node-opcua-secure-channel";
import { StatusCodes } from "node-opcua-status-code";
import { SignatureData } from "node-opcua-types";
import should from "should";
import { checkCreateSessionServerSignature, type ServerSignatureCheckInput } from "../source/private/verify_server_signature.js";

interface Identity {
    certificate: Buffer;
    privateKey: PrivateKey;
}

async function makeIdentity(name: string): Promise<Identity> {
    const keyPair = await generateKeyPair(2048);
    const { cert } = await createSelfSignedCertificate({
        privateKey: keyPair.privateKey,
        subject: `CN=${name}`,
        applicationUri: `urn:test:${name}`,
        dns: ["localhost"],
        validity: 365,
        purpose: CertificatePurpose.ForApplication
    });
    const pem = KeyObject.from(keyPair.privateKey).export({ type: "pkcs8", format: "pem" }).toString();
    return { certificate: convertPEMtoDER(cert), privateKey: coercePEMorDerToPrivateKey(pem) };
}

describe("checkCreateSessionServerSignature (OPC 10000-4 §5.7.2.2, §6.1.8)", function () {
    this.timeout(30000);

    const securityPolicy = SecurityPolicy.Basic256Sha256;
    let server: Identity;
    let otherServer: Identity;
    let client: Identity;

    before(async () => {
        server = await makeIdentity("server");
        otherServer = await makeIdentity("other-server");
        client = await makeIdentity("client");
    });

    function makeInput(override: Partial<ServerSignatureCheckInput> = {}): ServerSignatureCheckInput {
        const clientNonce = override.clientNonce ?? randomBytes(32);
        // what OPCUAServer.computeServerSignature does: sign clientCertificate | clientNonce with the server key
        const serverSignature = computeSignature(client.certificate, clientNonce, server.privateKey, securityPolicy);
        return {
            securityMode: MessageSecurityMode.SignAndEncrypt,
            securityPolicy,
            channelServerCertificate: server.certificate,
            clientCertificate: client.certificate,
            clientNonce,
            serverCertificate: server.certificate,
            serverSignature,
            ...override
        };
    }

    it("accepts a good signature", () => {
        should(checkCreateSessionServerSignature(makeInput())).eql(StatusCodes.Good);
    });

    it("accepts a good signature when the client sent a chain and the server sent a chain", () => {
        const chain = Buffer.concat([client.certificate, otherServer.certificate]);
        const serverChain = Buffer.concat([server.certificate, otherServer.certificate]);
        const input = makeInput();
        input.clientCertificate = chain;
        input.serverCertificate = serverChain;
        should(checkCreateSessionServerSignature(input)).eql(StatusCodes.Good);
    });

    it("refuses a signature made over another client nonce", () => {
        const input = makeInput();
        input.clientNonce = randomBytes(32);
        should(checkCreateSessionServerSignature(input)).eql(StatusCodes.BadApplicationSignatureInvalid);
    });

    it("refuses a signature made with another key", () => {
        const input = makeInput();
        input.serverSignature = computeSignature(
            client.certificate,
            input.clientNonce ?? null,
            otherServer.privateKey,
            securityPolicy
        );
        should(checkCreateSessionServerSignature(input)).eql(StatusCodes.BadApplicationSignatureInvalid);
    });

    it("refuses a missing signature", () => {
        should(checkCreateSessionServerSignature(makeInput({ serverSignature: undefined }))).eql(
            StatusCodes.BadApplicationSignatureInvalid
        );
        should(checkCreateSessionServerSignature(makeInput({ serverSignature: null }))).eql(
            StatusCodes.BadApplicationSignatureInvalid
        );
    });

    it("refuses an empty signature", () => {
        const empty = new SignatureData({ algorithm: null, signature: Buffer.alloc(0) });
        should(checkCreateSessionServerSignature(makeInput({ serverSignature: empty }))).eql(
            StatusCodes.BadApplicationSignatureInvalid
        );
    });

    it("refuses a response certificate that is not the certificate of the secure channel", () => {
        // the signature is valid for otherServer, but the channel was opened with server
        const input = makeInput({ serverCertificate: otherServer.certificate });
        input.serverSignature = computeSignature(
            client.certificate,
            input.clientNonce ?? null,
            otherServer.privateKey,
            securityPolicy
        );
        should(checkCreateSessionServerSignature(input)).eql(StatusCodes.BadCertificateInvalid);
    });

    it("skips the check when the security mode is None", () => {
        const input = makeInput({
            securityMode: MessageSecurityMode.None,
            securityPolicy: SecurityPolicy.None,
            channelServerCertificate: null,
            serverCertificate: null,
            serverSignature: null
        });
        should(checkCreateSessionServerSignature(input)).eql(StatusCodes.Good);
    });
});

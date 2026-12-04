import { CertificatePurpose, convertPEMtoDER, createSelfSignedCertificate, generateKeyPair } from "node-opcua-crypto/web";
import { AnonymousIdentityToken, MessageSecurityMode } from "node-opcua-types";
import should from "should";

import type { IRoleResolutionContext, IServerBase } from "../dist/api/index.js";
import { makeMockSessionContext } from "../testHelpers.js";

const makeCertificate = async (applicationUri: string): Promise<Buffer> => {
    const keyPair = await generateKeyPair();
    const { cert } = await createSelfSignedCertificate({
        privateKey: keyPair.privateKey,
        subject: "CN=Test",
        applicationUri,
        dns: ["localhost"],
        validity: 365,
        purpose: CertificatePurpose.ForApplication
    });
    return convertPEMtoDER(cert);
};

describe("IRoleResolutionContext.clientCertificate", () => {
    const capture = () => {
        const contexts: (IRoleResolutionContext | undefined)[] = [];
        const server: IServerBase = {
            roleResolvers: [
                {
                    resolveRoles: (_token, context) => {
                        contexts.push(context);
                        return [];
                    }
                }
            ]
        };
        return { contexts, server };
    };

    let leaf: Buffer;
    let issuer: Buffer;
    before(async () => {
        leaf = await makeCertificate("urn:test:leaf");
        issuer = await makeCertificate("urn:test:issuer");
    });

    it("gives the resolver the certificate of a SignAndEncrypt channel", () => {
        const { contexts, server } = capture();
        const ctx = makeMockSessionContext({
            userIdentityToken: new AnonymousIdentityToken(),
            securityMode: MessageSecurityMode.SignAndEncrypt,
            securityPolicy: "http://opcfoundation.org/UA/SecurityPolicy#Basic256Sha256",
            clientCertificate: leaf,
            endpointUrl: "opc.tcp://localhost:4840",
            server
        });
        ctx.getCurrentUserRoles();
        should(contexts.length).eql(1);
        should(contexts[0]?.clientCertificate).eql(leaf);
    });

    it("gives only the leaf when the channel carries a chain", () => {
        const { contexts, server } = capture();
        const ctx = makeMockSessionContext({
            userIdentityToken: new AnonymousIdentityToken(),
            securityMode: MessageSecurityMode.SignAndEncrypt,
            clientCertificate: Buffer.concat([leaf, issuer]),
            server
        });
        ctx.getCurrentUserRoles();
        should(contexts.length).eql(1);
        should(contexts[0]?.clientCertificate).eql(leaf);
    });

    it("gives no certificate in security mode None", () => {
        const { contexts, server } = capture();
        const ctx = makeMockSessionContext({
            userIdentityToken: new AnonymousIdentityToken(),
            securityMode: MessageSecurityMode.None,
            clientCertificate: null,
            server
        });
        ctx.getCurrentUserRoles();
        should(contexts.length).eql(1);
        should(contexts[0]?.clientCertificate).be.undefined();
    });

    it("leaves the other fields of the context unchanged", () => {
        const { contexts, server } = capture();
        const policy = "http://opcfoundation.org/UA/SecurityPolicy#Basic256Sha256";
        const ctx = makeMockSessionContext({
            userIdentityToken: new AnonymousIdentityToken(),
            securityMode: MessageSecurityMode.SignAndEncrypt,
            securityPolicy: policy,
            clientCertificate: leaf,
            endpointUrl: "opc.tcp://localhost:4840",
            server
        });
        ctx.getCurrentUserRoles();
        const context = contexts[0];
        should(context?.applicationUri).eql("urn:test:leaf");
        should(context?.securityMode).eql(MessageSecurityMode.SignAndEncrypt);
        should(context?.securityPolicyUri).eql(policy);
        should(context?.endpointUrl).eql("opc.tcp://localhost:4840");
        should(context?.clientCertificateTrustRelaxed).eql(false);
    });
});

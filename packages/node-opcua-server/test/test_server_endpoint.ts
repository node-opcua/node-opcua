import fs from "node:fs";
import path from "node:path";
import { OPCUACertificateManager } from "node-opcua-certificate-manager";
import { StaticCertificateChainProvider } from "node-opcua-common";
import {
    CertificatePurpose,
    combine_der,
    convertPEMtoDER,
    createSelfSignedCertificate,
    generatePrivateKey,
    isEcKeyOperations,
    makePrivateKeyFromPem,
    makeSHA1Thumbprint,
    privateKeyToPEM,
    readCertificateChain
} from "node-opcua-crypto";
import type { Certificate, PrivateKey } from "node-opcua-crypto/web";
import { extractFullyQualifiedDomainName, getFullyQualifiedDomainName } from "node-opcua-hostname";
import { describeWithLeakDetector as describe } from "node-opcua-leak-detector";
import { MessageSecurityMode, SecurityPolicy } from "node-opcua-secure-channel";
import "node-opcua-security-ecc";
import { ApplicationDescription, EndpointDescription, UserTokenType } from "node-opcua-service-endpoints";
import { samplesCertificateFolder } from "node-opcua-test-helpers";
import should from "should";
import { OPCUABaseServer, OPCUAServerEndPoint } from "../dist/index.js";

const it_with_crypto = it;

// endpoint tests never exercise the key: a null-cast placeholder inside a provider is enough
const invalidTestKey = null as unknown as PrivateKey;
const makeTestProvider = (chain: Certificate[]) => new StaticCertificateChainProvider(chain, invalidTestKey);

const port = 2042;

const certificateChain: Certificate[] = [];

function getOptions() {
    const options = {
        hostname: getFullyQualifiedDomainName(),
        securityPolicies: [SecurityPolicy.Basic256Sha256],
        userTokenTypes: [UserTokenType.UserName]
    };
    return options;
}

/** a self-signed application certificate and its key, in a provider */
async function makeIdentityProvider(algorithm: number | { type: "ec"; namedCurve: "prime256v1" | "secp384r1" }, name: string) {
    const cryptoKey = await generatePrivateKey(algorithm as never);
    const { privPem } = await privateKeyToPEM(cryptoKey);
    const { cert } = await createSelfSignedCertificate({
        privateKey: cryptoKey,
        subject: `CN=endpoint-test-${name}`,
        applicationUri: `urn:endpoint-test-${name}`,
        purpose: CertificatePurpose.ForApplication
    });
    const certificate = convertPEMtoDER(cert);
    return { certificate, provider: new StaticCertificateChainProvider([certificate], makePrivateKeyFromPem(privPem)) };
}

describe("OPCUAServerEndpoint with a certificate for each family of security policies", function (this: Mocha.Suite) {
    const curve = { type: "ec" as const, namedCurve: "prime256v1" as const };
    let certificateManager: OPCUACertificateManager;
    before(async () => {
        await extractFullyQualifiedDomainName();
        certificateManager = new OPCUACertificateManager({});
    });
    after(() => {
        certificateManager.dispose();
    });

    async function makeEndpoint(additional: number) {
        const rsa = await makeIdentityProvider(2048, "rsa");
        const curves = [];
        for (let i = 0; i < additional; i++) {
            curves.push(await makeIdentityProvider(curve, `ecc-${i}`));
        }
        const endpoint = new OPCUAServerEndPoint({
            port,
            serverInfo: new ApplicationDescription({}),
            certificateKeyPairProvider: rsa.provider,
            additionalCertificateKeyPairProviders: curves.map((identity) => identity.provider),
            certificateManager
        });
        return { endpoint, rsa, curves };
    }
    const endpointOptions = () => ({
        ...getOptions(),
        securityPolicies: [SecurityPolicy.Basic256Sha256, SecurityPolicy.ECC_nistP256],
        userTokenTypes: [UserTokenType.Anonymous, UserTokenType.UserName, UserTokenType.Certificate]
    });

    it("TC-1 each endpoint description gives the certificate of its policy", async () => {
        const { endpoint, rsa, curves } = await makeEndpoint(1);
        const options = endpointOptions();

        endpoint.addEndpointDescription(MessageSecurityMode.None, SecurityPolicy.None, options);
        endpoint.addEndpointDescription(MessageSecurityMode.SignAndEncrypt, SecurityPolicy.Basic256Sha256, options);
        endpoint.addEndpointDescription(MessageSecurityMode.SignAndEncrypt, SecurityPolicy.ECC_nistP256, options);

        const description = (mode: MessageSecurityMode, policy: SecurityPolicy) =>
            endpoint.getEndpointDescription(mode, policy, null) as EndpointDescription;
        should(description(MessageSecurityMode.None, SecurityPolicy.None).serverCertificate).eql(rsa.certificate);
        should(description(MessageSecurityMode.SignAndEncrypt, SecurityPolicy.Basic256Sha256).serverCertificate).eql(
            rsa.certificate
        );
        should(description(MessageSecurityMode.SignAndEncrypt, SecurityPolicy.ECC_nistP256).serverCertificate).eql(
            curves[0].certificate
        );
        endpoint.dispose();
    });

    it("TC-2 the user token policies of an endpoint for ECC_nistP256 name that policy", async () => {
        const { endpoint } = await makeEndpoint(1);
        const options = endpointOptions();

        endpoint.addEndpointDescription(MessageSecurityMode.SignAndEncrypt, SecurityPolicy.ECC_nistP256, options);

        const tokens = endpoint.getEndpointDescription(
            MessageSecurityMode.SignAndEncrypt,
            SecurityPolicy.ECC_nistP256,
            null
        )?.userIdentityTokens;
        const policyOf = (tokenType: UserTokenType) =>
            (tokens || []).find((token) => token.tokenType === tokenType)?.securityPolicyUri;
        // the password is an EccEncryptedSecret and the user signature is an ECDSA signature
        should(policyOf(UserTokenType.UserName)).eql(SecurityPolicy.ECC_nistP256);
        should(policyOf(UserTokenType.Certificate)).eql(SecurityPolicy.ECC_nistP256);
        should(policyOf(UserTokenType.Anonymous)).eql(null);
        // and a second user certificate policy is for a user certificate with an RSA key: it names an
        // RSA policy that the server has (OPC 10000-4, 7.40.5)
        const userCertificatePolicies = (tokens || [])
            .filter((token) => token.tokenType === UserTokenType.Certificate)
            .map((token) => token.securityPolicyUri);
        should(userCertificatePolicies).eql([SecurityPolicy.ECC_nistP256, SecurityPolicy.Basic256Sha256]);
        should((tokens || []).length).eql(4);
        endpoint.dispose();
    });

    it("TC-3 gives the certificate chain and the key of the family of a policy", async () => {
        const { endpoint, rsa, curves } = await makeEndpoint(1);

        const forRsa = endpoint.getApplicationIdentity(SecurityPolicy.Aes256_Sha256_RsaPss, null);
        const forCurve = endpoint.getApplicationIdentity(SecurityPolicy.ECC_nistP256, null);

        should(forRsa?.certificateChain).eql([rsa.certificate]);
        should(isEcKeyOperations(forRsa?.keyOperations)).eql(false);
        should(forCurve?.certificateChain).eql([curves[0].certificate]);
        should(isEcKeyOperations(forCurve?.keyOperations)).eql(true);
        endpoint.dispose();
    });

    it("TC-4 two certificates of one family are refused, and the thumbprint of a request chooses nothing", async () => {
        // Given an endpoint with two certificates on a curve
        const { endpoint, curves } = await makeEndpoint(2);

        // Then the policy alone chooses the certificate: the first of its family
        const identityFor = (thumbprint: Buffer | null) =>
            endpoint.getApplicationIdentity(SecurityPolicy.ECC_nistP256, thumbprint)?.certificateChain[0];
        should(identityFor(makeSHA1Thumbprint(curves[1].certificate))).eql(curves[0].certificate);
        // and no endpoint description is made
        should(() =>
            endpoint.addEndpointDescription(MessageSecurityMode.SignAndEncrypt, SecurityPolicy.ECC_nistP256, endpointOptions())
        ).throw(/two certificates with a key on an elliptic curve/);
        should(() => endpoint.addEndpointDescription(MessageSecurityMode.None, SecurityPolicy.None, endpointOptions())).throw(
            /one certificate at most for each family of key/
        );
        endpoint.dispose();
    });

    it("TC-4b a certificate on each of two curves is accepted, and each policy has the one on its curve", async () => {
        const { rsa, curves, endpoint: unused } = await makeEndpoint(1);
        unused.dispose();
        const p384 = await makeIdentityProvider({ type: "ec", namedCurve: "secp384r1" }, "ecc-p384");
        const endpoint = new OPCUAServerEndPoint({
            port,
            serverInfo: new ApplicationDescription({}),
            certificateKeyPairProvider: rsa.provider,
            additionalCertificateKeyPairProviders: [curves[0].provider, p384.provider],
            certificateManager
        });
        const certificateOf = (policy: SecurityPolicy) => {
            endpoint.addEndpointDescription(MessageSecurityMode.SignAndEncrypt, policy, endpointOptions());
            const description = endpoint.getEndpointDescription(MessageSecurityMode.SignAndEncrypt, policy, null);
            should(endpoint.getApplicationIdentity(policy, null)?.certificateChain[0]).eql(description?.serverCertificate);
            return description?.serverCertificate;
        };
        should(certificateOf(SecurityPolicy.Basic256Sha256)).eql(rsa.certificate);
        should(certificateOf(SecurityPolicy.ECC_nistP256_AesGcm)).eql(curves[0].certificate);
        should(certificateOf(SecurityPolicy.ECC_nistP384_AesGcm)).eql(p384.certificate);
        endpoint.dispose();
    });

    it("TC-4c an endpoint for nistP384 is refused when the only certificate on a curve is on nistP256", async () => {
        const { endpoint } = await makeEndpoint(1);
        should(() =>
            endpoint.addEndpointDescription(
                MessageSecurityMode.SignAndEncrypt,
                SecurityPolicy.ECC_nistP384_AesGcm,
                endpointOptions()
            )
        ).throw(/ECC_nistP384_AesGcm needs a certificate with a key on an elliptic curve \(secp384r1\)/);
        should(endpoint.getApplicationIdentity(SecurityPolicy.ECC_nistP384_AesGcm, null)).eql(null);
        endpoint.dispose();
    });

    it("TC-7 the endpoint with no security has the certificate with the RSA key, also when it is not the first", async () => {
        // Given an endpoint whose first certificate is on a curve, and whose second has an RSA key
        const first = await makeIdentityProvider(curve, "ecc-first");
        const rsa = await makeIdentityProvider(2048, "rsa-second");
        const endpoint = new OPCUAServerEndPoint({
            port,
            serverInfo: new ApplicationDescription({}),
            certificateKeyPairProvider: first.provider,
            additionalCertificateKeyPairProviders: [rsa.provider],
            certificateManager
        });
        endpoint.addEndpointDescription(MessageSecurityMode.None, SecurityPolicy.None, endpointOptions());
        endpoint.addEndpointDescription(MessageSecurityMode.Sign, SecurityPolicy.ECC_nistP256, endpointOptions());

        // Then the description with no security, and a channel with no security, have the RSA certificate:
        // the user tokens of that endpoint are encrypted with RSA
        const noSecurity = endpoint.getEndpointDescription(MessageSecurityMode.None, SecurityPolicy.None, null);
        should(noSecurity?.serverCertificate).eql(rsa.certificate);
        should(endpoint.getApplicationIdentity(SecurityPolicy.None, null)?.certificateChain).eql([rsa.certificate]);
        should(endpoint.getEndpointDescription(MessageSecurityMode.Sign, SecurityPolicy.ECC_nistP256, null)?.serverCertificate).eql(
            first.certificate
        );
        endpoint.dispose();
    });

    it("TC-8 with a certificate for each family, a user token policy names the security policy of its endpoint", async () => {
        const securityPolicyUriOf = (endpoint: OPCUAServerEndPoint, tokenType: UserTokenType) =>
            (
                endpoint.getEndpointDescription(MessageSecurityMode.SignAndEncrypt, SecurityPolicy.Basic256Sha256, null)
                    ?.userIdentityTokens || []
            ).find((token) => token.tokenType === tokenType)?.securityPolicyUri;

        // Given an endpoint with one certificate: the token policies name no security policy, as before
        const one = await makeEndpoint(0);
        one.endpoint.addEndpointDescription(MessageSecurityMode.SignAndEncrypt, SecurityPolicy.Basic256Sha256, endpointOptions());
        should(securityPolicyUriOf(one.endpoint, UserTokenType.UserName)).eql(null);
        should(securityPolicyUriOf(one.endpoint, UserTokenType.Certificate)).eql(null);
        one.endpoint.dispose();

        // Given an endpoint with two certificates: each token policy with a secret or a signature names it
        const two = await makeEndpoint(1);
        two.endpoint.addEndpointDescription(MessageSecurityMode.SignAndEncrypt, SecurityPolicy.Basic256Sha256, endpointOptions());
        should(securityPolicyUriOf(two.endpoint, UserTokenType.UserName)).eql(SecurityPolicy.Basic256Sha256);
        should(securityPolicyUriOf(two.endpoint, UserTokenType.Certificate)).eql(SecurityPolicy.Basic256Sha256);
        should(securityPolicyUriOf(two.endpoint, UserTokenType.Anonymous)).eql(null);
        two.endpoint.dispose();
    });

    it("TC-9 an endpoint for ECC_nistP256 with no anonymous token offers the user name token, with one certificate also", async () => {
        // Given an endpoint whose one certificate is on a curve
        const only = await makeIdentityProvider(curve, "ecc-only");
        const endpoint = new OPCUAServerEndPoint({
            port,
            serverInfo: new ApplicationDescription({}),
            certificateKeyPairProvider: only.provider,
            certificateManager
        });
        endpoint.addEndpointDescription(MessageSecurityMode.Sign, SecurityPolicy.ECC_nistP256, {
            ...endpointOptions(),
            userTokenTypes: [UserTokenType.UserName]
        });

        const tokens = endpoint.endpointDescriptions()[0].userIdentityTokens || [];
        should(tokens.map((token) => token.tokenType)).eql([UserTokenType.UserName]);
        should(tokens[0].securityPolicyUri).eql(SecurityPolicy.ECC_nistP256);
        endpoint.dispose();
    });

    it("TC-6 a provider that cannot give its key does not stop the other family, and its error is given for its own", async () => {
        // Given an endpoint with an RSA provider, and a second provider whose key store is locked
        const rsa = await makeIdentityProvider(2048, "rsa");
        const locked = await makeIdentityProvider(curve, "locked");
        locked.provider.getPrivateKey = () => {
            throw new Error("the key store is locked");
        };
        const endpoint = new OPCUAServerEndPoint({
            port,
            serverInfo: new ApplicationDescription({}),
            certificateKeyPairProvider: rsa.provider,
            additionalCertificateKeyPairProviders: [locked.provider],
            certificateManager
        });

        // Then an RSA policy is served by the RSA provider
        should(endpoint.getApplicationIdentity(SecurityPolicy.Basic256Sha256, null)?.certificateChain[0]).eql(rsa.certificate);
        // and the policy that only the locked provider can serve gives the error of that provider
        should(() => endpoint.getApplicationIdentity(SecurityPolicy.ECC_nistP256, null)).throw(/the key store is locked/);
        should(() =>
            endpoint.addEndpointDescription(MessageSecurityMode.SignAndEncrypt, SecurityPolicy.ECC_nistP256, endpointOptions())
        ).throw(/the key store is locked/);
        // and an endpoint description is still given
        endpoint.addEndpointDescription(MessageSecurityMode.SignAndEncrypt, SecurityPolicy.Basic256Sha256, endpointOptions());
        const description = endpoint.getEndpointDescription(
            MessageSecurityMode.SignAndEncrypt,
            SecurityPolicy.Basic256Sha256,
            null
        );
        should(description?.serverCertificate).eql(rsa.certificate);
        endpoint.dispose();
    });

    it("TC-5 has no identity for ECC_nistP256 with an RSA certificate only", async () => {
        const { endpoint } = await makeEndpoint(0);
        should(endpoint.getApplicationIdentity(SecurityPolicy.ECC_nistP256, null)).eql(null);
        endpoint.dispose();
    });
});

describe("OPCUAServerEndpoint#addEndpointDescription", function (this: Mocha.Suite) {
    let server_endpoint: OPCUAServerEndPoint;
    let certificateManager: OPCUACertificateManager;
    before(async () => {
        await extractFullyQualifiedDomainName();
        certificateManager = new OPCUACertificateManager({});
    });
    after(() => {
        certificateManager.dispose();
    });

    beforeEach(() => {
        server_endpoint = new OPCUAServerEndPoint({
            port: port,
            serverInfo: new ApplicationDescription({}),
            certificateKeyPairProvider: makeTestProvider(certificateChain),
            certificateManager
        });
    });

    const _param = {};

    it("should  accept  to add endpoint endMessageSecurityMode.None and SecurityPolicy.None", () => {
        const options = getOptions();
        should(() => {
            server_endpoint.addEndpointDescription(MessageSecurityMode.None, SecurityPolicy.None, options);
        }).not.throwError();
    });

    it("should  accept  to add endpoint endMessageSecurityMode.None and SecurityPolicy.None twice", () => {
        const options = getOptions();
        server_endpoint.addEndpointDescription(MessageSecurityMode.None, SecurityPolicy.None, options);
        should(() => {
            server_endpoint.addEndpointDescription(MessageSecurityMode.None, SecurityPolicy.None, options);
        }).throwError();
    });

    it("should not accept to add endpoint with MessageSecurityMode.None and SecurityPolicy.Basic128", () => {
        const options = getOptions();
        should(() => {
            server_endpoint.addEndpointDescription(MessageSecurityMode.None, SecurityPolicy.Basic128, options);
        }).throwError();
    });
    it("should not accept to add an endpoint for ECC_nistP256 when it has no certificate with a key on a curve", () => {
        const options = getOptions();
        should(() => {
            server_endpoint.addEndpointDescription(MessageSecurityMode.SignAndEncrypt, SecurityPolicy.ECC_nistP256, options);
        }).throw(/the security policy .*ECC_nistP256 needs a certificate with a key on an elliptic curve/);
    });
    it("should not accept  to add endpoint  MessageSecurityMode.Sign and SecurityPolicy.None", () => {
        const options = getOptions();
        should(() => {
            server_endpoint.addEndpointDescription(MessageSecurityMode.Sign, SecurityPolicy.None, options);
        }).throwError();
    });
});

describe("OPCUAServerEndpoint#addStandardEndpointDescriptions", function (this: Mocha.Suite) {
    let server_endpoint: OPCUAServerEndPoint;
    before(async () => {
        await extractFullyQualifiedDomainName();
    });
    let certificateManager: OPCUACertificateManager;
    before(async () => {
        certificateManager = new OPCUACertificateManager({});
    });
    after(() => {
        certificateManager.dispose();
    });

    beforeEach(() => {
        server_endpoint = new OPCUAServerEndPoint({
            port: port,
            serverInfo: new ApplicationDescription({}),
            certificateManager,
            certificateKeyPairProvider: makeTestProvider(certificateChain)
        });
        server_endpoint.addStandardEndpointDescriptions();
    });

    it("should find a endpoint matching MessageSecurityMode.None", () => {
        const endpoint_desc = server_endpoint.getEndpointDescription(MessageSecurityMode.None, SecurityPolicy.None, null);
        should(endpoint_desc).be.instanceOf(EndpointDescription);
    });

    it_with_crypto("should find a endpoint matching SignAndEncrypt / Basic256Sha256", () => {
        const endpoint_desc = server_endpoint.getEndpointDescription(
            MessageSecurityMode.SignAndEncrypt,
            SecurityPolicy.Basic256Sha256,
            null
        );
        should(endpoint_desc).be.instanceof(EndpointDescription);
    });
    it_with_crypto("should find a endpoint matching SIGN / Basic256Sha256", () => {
        const endpoint_desc = server_endpoint.getEndpointDescription(MessageSecurityMode.Sign, SecurityPolicy.Basic256Sha256, null);
        should(endpoint_desc).be.instanceof(EndpointDescription);
    });
});

describe("OPCUAServerEndpoint#addStandardEndpointDescriptions extra secure", function (this: Mocha.Suite) {
    let certificateManager: OPCUACertificateManager;
    before(async () => {
        certificateManager = new OPCUACertificateManager({});
    });
    after(() => {
        certificateManager.dispose();
    });

    let server_endpoint: OPCUAServerEndPoint;
    beforeEach(() => {
        server_endpoint = new OPCUAServerEndPoint({
            port: port,
            serverInfo: new ApplicationDescription({}),
            certificateManager,
            certificateKeyPairProvider: makeTestProvider(certificateChain)
        });
        server_endpoint.addStandardEndpointDescriptions({
            securityModes: [MessageSecurityMode.SignAndEncrypt],
            disableDiscovery: true
        });
    });

    it("should not find a endpoint matching MessageSecurityMode.None", () => {
        const endpoint_desc = server_endpoint.getEndpointDescription(MessageSecurityMode.None, SecurityPolicy.None, null);
        should(endpoint_desc).be.eql(null);
    });

    it_with_crypto("should not find a endpoint matching Sign / Basic256Sha256", () => {
        const endpoint_desc = server_endpoint.getEndpointDescription(MessageSecurityMode.Sign, SecurityPolicy.Basic256Sha256, null);
        should(endpoint_desc).be.eql(null);
    });

    it_with_crypto("should find a endpoint matching SignAndEncrypt / Basic256Sha256", () => {
        const endpoint_desc = server_endpoint.getEndpointDescription(
            MessageSecurityMode.SignAndEncrypt,
            SecurityPolicy.Basic256Sha256,
            null
        );
        should(endpoint_desc).be.instanceof(EndpointDescription);

        should(endpoint_desc?.userIdentityTokens?.length).be.greaterThan(1);
    });
});
describe("OPCUAServerEndpoint#addStandardEndpointDescriptions extra secure", function (this: Mocha.Suite) {
    let certificateManager: OPCUACertificateManager;
    before(async () => {
        certificateManager = new OPCUACertificateManager({});
    });
    after(() => {
        certificateManager.dispose();
    });

    let server_endpoint: OPCUAServerEndPoint;
    beforeEach(() => {
        server_endpoint = new OPCUAServerEndPoint({
            port: port,
            serverInfo: new ApplicationDescription({}),
            certificateManager,
            certificateKeyPairProvider: makeTestProvider(certificateChain)
        });
        server_endpoint.addStandardEndpointDescriptions({
            securityModes: [MessageSecurityMode.SignAndEncrypt],
            disableDiscovery: true,
            userTokenTypes: [] //<< NO USER TOKENS => SESSION NOT ALLOWED !
        });
    });

    it_with_crypto("should find a endpoint matching SignAndEncrypt / Basic256Sha256", () => {
        const endpoint_desc = server_endpoint.getEndpointDescription(
            MessageSecurityMode.SignAndEncrypt,
            SecurityPolicy.Basic256Sha256,
            null
        );
        should(endpoint_desc).be.instanceof(EndpointDescription);

        should(endpoint_desc?.userIdentityTokens?.length).eql(0);
    });
});

describe("OPCUAServerEndpoint#getEndpointDescription", function (this: Mocha.Suite) {
    let certificateManager: OPCUACertificateManager;
    before(async () => {
        certificateManager = new OPCUACertificateManager({});
    });
    after(() => {
        certificateManager.dispose();
    });

    let server_endpoint: OPCUAServerEndPoint;
    beforeEach(() => {
        server_endpoint = new OPCUAServerEndPoint({
            port: port,
            serverInfo: new ApplicationDescription({}),
            certificateManager,
            certificateKeyPairProvider: makeTestProvider(certificateChain)
        });
    });

    it_with_crypto("should not find a endpoint matching MessageSecurityMode.SIGN and SecurityPolicy.Basic128", () => {
        const options = getOptions();

        let endpoint_desc = server_endpoint.getEndpointDescription(MessageSecurityMode.Sign, SecurityPolicy.Basic128, null);
        should(endpoint_desc).be.eql(null);

        server_endpoint.addEndpointDescription(MessageSecurityMode.Sign, SecurityPolicy.Basic128, options);
        server_endpoint.addEndpointDescription(MessageSecurityMode.Sign, SecurityPolicy.Basic256, options);

        endpoint_desc = server_endpoint.getEndpointDescription(MessageSecurityMode.Sign, SecurityPolicy.Basic128, null);
        should(endpoint_desc).be.instanceof(EndpointDescription);

        endpoint_desc = server_endpoint.getEndpointDescription(MessageSecurityMode.Sign, SecurityPolicy.Basic256, null);
        should(endpoint_desc).be.instanceof(EndpointDescription);
    });

    it("should not find a endpoint matching MessageSecurityMode.Sign and SecurityPolicy.None", () => {
        const endpoint_desc = server_endpoint.getEndpointDescription(MessageSecurityMode.Sign, SecurityPolicy.None, null);
        should(endpoint_desc).be.eql(null);
    });
    it("should not find a endpoint matching MessageSecurityMode.SignAndEncrypt and SecurityPolicy.None", () => {
        const endpoint_desc = server_endpoint.getEndpointDescription(MessageSecurityMode.SignAndEncrypt, SecurityPolicy.None, null);
        should(endpoint_desc).be.eql(null);
    });
});

const samplesCertFolder = samplesCertificateFolder;
const certFile2048 = path.join(samplesCertFolder, "server_cert_2048.pem");
const certFile1024 = path.join(samplesCertFolder, "server_cert_1024.pem");

// All tests require real DER certificates (combine_der validates ASN.1 structure).
const hasSampleCerts = fs.existsSync(certFile2048) && fs.existsSync(certFile1024);

describe("OPCUAServerEndPoint certificate provider", function (this: Mocha.Suite) {
    let certificateManager: OPCUACertificateManager;
    let server_endpoint: OPCUAServerEndPoint;
    let cert2048Chain: Certificate[];
    let cert1024Chain: Certificate[];

    before(async function () {
        if (!hasSampleCerts) {
            this.skip();
            return;
        }
        await extractFullyQualifiedDomainName();
        certificateManager = new OPCUACertificateManager({});
        cert2048Chain = readCertificateChain(certFile2048);
        cert1024Chain = readCertificateChain(certFile1024);
    });
    after(() => {
        if (hasSampleCerts) {
            certificateManager.dispose();
        }
    });

    beforeEach(() => {
        server_endpoint = new OPCUAServerEndPoint({
            port: port,
            serverInfo: new ApplicationDescription({}),
            certificateManager,
            certificateKeyPairProvider: makeTestProvider(cert1024Chain)
        });
    });

    it("should return initial chain from getCertificateChain()", () => {
        server_endpoint.getCertificateChain().length.should.eql(cert1024Chain.length);
        Buffer.compare(server_endpoint.getCertificate(), cert1024Chain[0]).should.eql(0);
    });

    it("should reflect a new chain after provider.update()", () => {
        const provider = server_endpoint.getCertificateProvider() as StaticCertificateChainProvider;
        provider.update(cert2048Chain);
        server_endpoint.invalidateCombinedDerCache();

        const chain = server_endpoint.getCertificateChain();
        chain.length.should.eql(cert2048Chain.length);
        Buffer.compare(chain[0], cert2048Chain[0]).should.eql(0);
    });

    it("should reflect a new chain after setCertificateProvider()", () => {
        const newProvider = new StaticCertificateChainProvider(cert2048Chain, invalidTestKey);
        server_endpoint.setCertificateProvider(newProvider);

        Buffer.compare(server_endpoint.getCertificate(), cert2048Chain[0]).should.eql(0);
    });

    it("should update serverCertificate dynamically on endpoint descriptions", () => {
        // Add a None endpoint
        const options = getOptions();
        server_endpoint.addEndpointDescription(MessageSecurityMode.None, SecurityPolicy.None, options);
        const endpoints = server_endpoint.endpointDescriptions();
        endpoints.length.should.be.greaterThan(0);

        // Before update: should have 1024 cert
        const before = endpoints[0].serverCertificate;
        should.exist(before, "initial serverCertificate must be set");

        // Update provider
        const provider = server_endpoint.getCertificateProvider() as StaticCertificateChainProvider;
        provider.update(cert2048Chain);
        server_endpoint.invalidateCombinedDerCache();

        // After: serverCertificate should dynamically reflect the new chain
        const expected = combine_der(cert2048Chain);
        for (const ep of endpoints) {
            const cert = ep.serverCertificate;
            should.exist(cert, "serverCertificate should be set");
            if (!cert) continue;
            cert.length.should.eql(expected.length);
            Buffer.compare(cert, expected).should.eql(0);
        }
    });

    it("should throw when StaticCertificateChainProvider.update() gets an empty chain", () => {
        const provider = server_endpoint.getCertificateProvider() as StaticCertificateChainProvider;
        should(() => {
            provider.update([]);
        }).throwError(/chain must not be empty/);
    });
});

type MockServerEndPoint = Pick<OPCUAServerEndPoint, "endpointDescriptions">;

function mockServerEndpoint(...urls: string[]): MockServerEndPoint {
    return {
        endpointDescriptions: (): EndpointDescription[] => urls.map((u) => ({ endpointUrl: u }) as unknown as EndpointDescription)
    };
}

describe("OPCUABaseServer#getDiscoveryUrls", function (this: Mocha.Suite) {
    function makeServer(...eps: MockServerEndPoint[]): OPCUABaseServer {
        const server = Object.create(OPCUABaseServer.prototype) as OPCUABaseServer;
        server.endpoints = eps as OPCUAServerEndPoint[];
        return server;
    }

    it("should return unique URLs across all endpoint descriptions", () => {
        const server = makeServer(
            mockServerEndpoint("opc.tcp://host1:4840", "opc.tcp://host2:4840"),
            mockServerEndpoint("opc.tcp://host1:4840", "opc.tcp://host3:4840") // host1 is a duplicate
        );

        const urls = server.getDiscoveryUrls();
        urls.should.deepEqual(["opc.tcp://host1:4840", "opc.tcp://host2:4840", "opc.tcp://host3:4840"]);
    });

    it("should skip empty endpoint URLs", () => {
        const server = makeServer(mockServerEndpoint("opc.tcp://host1:4840", "", null as unknown as string));

        const urls = server.getDiscoveryUrls();
        urls.should.deepEqual(["opc.tcp://host1:4840"]);
    });

    it("should return empty array when no endpoints exist", () => {
        const server = makeServer();

        const urls = server.getDiscoveryUrls();
        urls.should.deepEqual([]);
    });
});

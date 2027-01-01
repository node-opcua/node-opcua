import "mocha";
import { CertificatePurpose, convertPEMtoDER, createSelfSignedCertificate, generatePrivateKey } from "node-opcua-crypto";
import { MessageSecurityMode, SecurityPolicy } from "node-opcua-secure-channel";
import "node-opcua-security-ecc";
import { EndpointDescription } from "node-opcua-types";
import should from "should";
import {
    findSecureEndpoint,
    keyFamilyOfCertificate,
    keyFamilyOfPolicy,
    securityPolicyLevel
} from "../source/select_discovery_endpoint.js";

const uaBinary = "http://opcfoundation.org/UA-Profile/Transport/uatcp-uasc-uabinary";

function endpoint(
    securityPolicy: SecurityPolicy,
    securityMode: MessageSecurityMode,
    transportProfileUri = uaBinary
): EndpointDescription {
    return new EndpointDescription({
        endpointUrl: "opc.tcp://discovery:4840",
        securityPolicyUri: securityPolicy,
        securityMode,
        transportProfileUri
    });
}

/** the endpoints of a discovery server with RSA and ECC policies, in the order it gives them */
function mixedEndpoints(): EndpointDescription[] {
    return [
        endpoint(SecurityPolicy.None, MessageSecurityMode.None),
        endpoint(SecurityPolicy.ECC_nistP256_ChaChaPoly, MessageSecurityMode.SignAndEncrypt),
        endpoint(SecurityPolicy.Basic256Sha256, MessageSecurityMode.Sign),
        endpoint(SecurityPolicy.ECC_nistP256, MessageSecurityMode.Sign),
        endpoint(SecurityPolicy.Basic256Sha256, MessageSecurityMode.SignAndEncrypt),
        endpoint(SecurityPolicy.Aes128_Sha256_RsaOaep, MessageSecurityMode.SignAndEncrypt),
        endpoint(SecurityPolicy.ECC_nistP256_AesGcm, MessageSecurityMode.SignAndEncrypt)
    ];
}

describe("the endpoint of a discovery server that a server registers with", () => {
    it("LDSE-1 a server with an RSA certificate takes the strongest RSA policy with SignAndEncrypt", () => {
        const chosen = findSecureEndpoint(mixedEndpoints(), "rsa");
        should(chosen?.securityPolicyUri).eql(SecurityPolicy.Basic256Sha256);
        should(chosen?.securityMode).eql(MessageSecurityMode.SignAndEncrypt);
    });

    it("LDSE-2 a server with a certificate on a curve takes a policy for a key on a curve with SignAndEncrypt", () => {
        const chosen = findSecureEndpoint(mixedEndpoints(), "ec");
        should([SecurityPolicy.ECC_nistP256_ChaChaPoly, SecurityPolicy.ECC_nistP256_AesGcm]).containEql(chosen?.securityPolicyUri);
        should(chosen?.securityMode).eql(MessageSecurityMode.SignAndEncrypt);
    });

    it("LDSE-3 an endpoint of the other family is never chosen: the mode Sign of the own family comes first", () => {
        const endpoints = [
            endpoint(SecurityPolicy.ECC_nistP256_AesGcm, MessageSecurityMode.SignAndEncrypt),
            endpoint(SecurityPolicy.Basic256Sha256, MessageSecurityMode.Sign),
            endpoint(SecurityPolicy.None, MessageSecurityMode.None)
        ];
        const forRsa = findSecureEndpoint(endpoints, "rsa");
        should(forRsa?.securityPolicyUri).eql(SecurityPolicy.Basic256Sha256);
        should(forRsa?.securityMode).eql(MessageSecurityMode.Sign);

        const onlyRsa = [
            endpoint(SecurityPolicy.Basic256Sha256, MessageSecurityMode.SignAndEncrypt),
            endpoint(SecurityPolicy.None, MessageSecurityMode.None)
        ];
        const forCurve = findSecureEndpoint(onlyRsa, "ec");
        should(forCurve?.securityPolicyUri).eql(SecurityPolicy.None);
        should(forCurve?.securityMode).eql(MessageSecurityMode.None);
    });

    it("LDSE-4 no endpoint is chosen when none is for the family of the key, and none has the policy None", () => {
        const endpoints = [endpoint(SecurityPolicy.ECC_nistP256_AesGcm, MessageSecurityMode.SignAndEncrypt)];
        should(findSecureEndpoint(endpoints, "rsa")).eql(null);
        should(findSecureEndpoint([], "ec")).eql(null);
    });

    it("LDSE-4b an endpoint for another curve is not chosen", () => {
        const endpoints = [
            endpoint(SecurityPolicy.None, MessageSecurityMode.None),
            endpoint(SecurityPolicy.ECC_nistP384_AesGcm, MessageSecurityMode.SignAndEncrypt),
            endpoint(SecurityPolicy.ECC_nistP256_AesGcm, MessageSecurityMode.Sign)
        ];
        const chosenFor = (curve: string) => findSecureEndpoint(endpoints, "ec", curve)?.securityPolicyUri;
        should(chosenFor("secp384r1")).eql(SecurityPolicy.ECC_nistP384_AesGcm);
        should(chosenFor("prime256v1")).eql(SecurityPolicy.ECC_nistP256_AesGcm);
        should(chosenFor("brainpoolP256r1")).eql(SecurityPolicy.None);
    });

    it("LDSE-5 only the UA binary transport is taken", () => {
        const endpoints = [
            endpoint(
                SecurityPolicy.Basic256Sha256,
                MessageSecurityMode.SignAndEncrypt,
                "http://opcfoundation.org/UA-Profile/Transport/https-uabinary"
            ),
            endpoint(SecurityPolicy.Aes128_Sha256_RsaOaep, MessageSecurityMode.SignAndEncrypt)
        ];
        should(findSecureEndpoint(endpoints, "rsa")?.securityPolicyUri).eql(SecurityPolicy.Aes128_Sha256_RsaOaep);
    });

    it("LDSE-6 the policies for a key on a curve have a level above the policy None", () => {
        for (const securityPolicy of [
            SecurityPolicy.ECC_nistP256,
            SecurityPolicy.ECC_nistP256_AesGcm,
            SecurityPolicy.ECC_nistP256_ChaChaPoly
        ]) {
            should(securityPolicyLevel(securityPolicy)).be.greaterThan(securityPolicyLevel(SecurityPolicy.None));
        }
    });

    it("LDSE-7 the family of a certificate is the family of its key", async () => {
        for (const [algorithm, family] of [
            [2048, "rsa"],
            [{ type: "ec", namedCurve: "prime256v1" }, "ec"]
        ] as const) {
            const privateKey = await generatePrivateKey(algorithm as never);
            const { cert } = await createSelfSignedCertificate({
                privateKey,
                subject: `CN=lds-endpoint-test-${family}`,
                applicationUri: `urn:lds-endpoint-test:${family}`,
                purpose: CertificatePurpose.ForApplication
            });
            should(keyFamilyOfCertificate(convertPEMtoDER(cert))).eql(family);
        }
    });

    it("LDSE-8 the family of a policy: ec for the ECC policies, rsa for the others, none for None", () => {
        should(keyFamilyOfPolicy(SecurityPolicy.ECC_nistP256)).eql("ec");
        should(keyFamilyOfPolicy(SecurityPolicy.ECC_nistP256_AesGcm)).eql("ec");
        should(keyFamilyOfPolicy(SecurityPolicy.ECC_nistP256_ChaChaPoly)).eql("ec");
        // policies with no crypto factory in node-opcua are RSA policies
        for (const securityPolicy of [SecurityPolicy.Basic128, SecurityPolicy.Basic192, SecurityPolicy.Basic256Rsa15]) {
            should(keyFamilyOfPolicy(securityPolicy)).eql("rsa");
        }
        should(keyFamilyOfPolicy(SecurityPolicy.Basic256Sha256)).eql("rsa");
        should(keyFamilyOfPolicy(SecurityPolicy.None)).eql(null);
        should(keyFamilyOfPolicy("http://example.com/UnknownPolicy#X")).eql(null);
        should(keyFamilyOfPolicy(null)).eql(null);
    });

    it("LDSE-9 among endpoints of one mode and one policy, the higher securityLevel comes first", () => {
        const low = endpoint(SecurityPolicy.Basic256Sha256, MessageSecurityMode.SignAndEncrypt);
        low.securityLevel = 3;
        const high = endpoint(SecurityPolicy.Basic256Sha256, MessageSecurityMode.SignAndEncrypt);
        high.securityLevel = 9;
        should(findSecureEndpoint([low, high], "rsa")).equal(high);
        should(findSecureEndpoint([high, low], "rsa")).equal(high);
    });
});

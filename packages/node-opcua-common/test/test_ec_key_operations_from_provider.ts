import "mocha";
import { generatePrivateKey, isEcKeyOperations, makePrivateKeyFromPem, privateKeyToPEM } from "node-opcua-crypto";
import type { Certificate, PrivateKey } from "node-opcua-crypto/web";
import should from "should";
import { getEcKeyOperationsFromProvider } from "../source/local_key_operations_provider.js";
import type { ICertificateKeyPairProvider } from "../source/opcua_secure_object.js";

async function makeKey(algorithm: number | { type: "ec"; namedCurve: "prime256v1" }): Promise<PrivateKey> {
    const { privPem } = await privateKeyToPEM(await generatePrivateKey(algorithm as never));
    return makePrivateKeyFromPem(privPem);
}

function providerOf(getPrivateKey: () => PrivateKey): ICertificateKeyPairProvider & { reads: number } {
    const certificate = Buffer.from("not-read") as Certificate;
    const provider = {
        reads: 0,
        getCertificate: () => certificate,
        getCertificateChain: () => [certificate],
        getPrivateKey: () => {
            provider.reads++;
            return getPrivateKey();
        }
    };
    return provider;
}

describe("getEcKeyOperationsFromProvider", () => {
    it("gives the operations of a key on a curve, and the same object while the key is the same", async () => {
        const key = await makeKey({ type: "ec", namedCurve: "prime256v1" });
        const provider = providerOf(() => key);

        const first = getEcKeyOperationsFromProvider(provider);

        should(isEcKeyOperations(first)).eql(true);
        should(getEcKeyOperationsFromProvider(provider)).equal(first);
    });

    it("gives null for an RSA key", async () => {
        const key = await makeKey(2048);
        should(getEcKeyOperationsFromProvider(providerOf(() => key))).eql(null);
    });

    it("follows a new key of the provider", async () => {
        let key = await makeKey({ type: "ec", namedCurve: "prime256v1" });
        const provider = providerOf(() => key);
        const first = getEcKeyOperationsFromProvider(provider);

        key = await makeKey({ type: "ec", namedCurve: "prime256v1" });

        should(getEcKeyOperationsFromProvider(provider)).not.equal(first);
    });

    it("takes the operations that a provider gives, and does not read the private key", async () => {
        const key = await makeKey({ type: "ec", namedCurve: "prime256v1" });
        const own = getEcKeyOperationsFromProvider(providerOf(() => key));
        const provider = Object.assign(
            providerOf(() => key),
            { getKeyOperations: () => own }
        );

        should(getEcKeyOperationsFromProvider(provider)).equal(own);
        should(provider.reads).eql(0);
    });

    it("throws the error of a provider that cannot give its key", () => {
        const provider = providerOf(() => {
            throw new Error("the key store cannot be reached");
        });
        should(() => getEcKeyOperationsFromProvider(provider)).throw(/the key store cannot be reached/);
    });
});

import "mocha";
import "../source/index.js";
import { createHash } from "node:crypto";
import { type CryptoFactory, ecdh, getCryptoFactory, type KeyEstablishment, SecurityPolicy } from "node-opcua-secure-channel";
import {
    computeSecureChannelKeys,
    makeClientSecureChannelNonce,
    makeServerSecureChannelNonce
} from "node-opcua-secure-channel/testHelpers.js";
import { MessageSecurityMode } from "node-opcua-service-secure-channel";
import should from "should";

describe("the key establishment ecdh", () => {
    const keyEstablishment = ecdh("prime256v1");

    it("KE-1 has a name and the nonce lengths of the curve", () => {
        should(keyEstablishment.name).eql("ecdh-prime256v1");
        should(keyEstablishment.initiatorNonceLength).eql(64);
        should(keyEstablishment.responderNonceLength).eql(64);
    });

    it("KE-2 the two sides get the same secret", () => {
        const first = keyEstablishment.initiate();
        const second = keyEstablishment.respond(first.nonce);
        should(first.nonce.length).eql(64);
        should(second.nonce.length).eql(64);
        should(second.secret.length).eql(32);
        should(first.finish(second.nonce)).eql(second.secret);
    });

    it("KE-3 each exchange makes new nonces and a new secret", () => {
        const a = keyEstablishment.initiate();
        const b = keyEstablishment.initiate();
        should(a.nonce.equals(b.nonce)).eql(false);
        const answerA = keyEstablishment.respond(a.nonce);
        const answerB = keyEstablishment.respond(b.nonce);
        should(answerA.secret.equals(answerB.secret)).eql(false);
    });

    for (const [label, bad] of [
        ["64 zero bytes", Buffer.alloc(64)],
        ["64 bytes of 0xff", Buffer.alloc(64, 0xff)]
    ] as const) {
        it(`KE-4 a nonce of ${label} is not a point of the curve, and is refused`, () => {
            const first = keyEstablishment.initiate();
            should(() => keyEstablishment.respond(bad)).throw();
            should(() => first.finish(bad)).throw();
        });
    }
});

describe("the channel layers with a key establishment whose nonces have two lengths", () => {
    const fake: KeyEstablishment = {
        name: "fake",
        initiatorNonceLength: 40,
        responderNonceLength: 24,
        initiate() {
            const nonce = Buffer.alloc(40, 0x11);
            return {
                nonce,
                finish: (responderNonce: Buffer) => createHash("sha256").update(nonce).update(responderNonce).digest()
            };
        },
        respond(initiatorNonce: Buffer) {
            const nonce = Buffer.alloc(24, 0x22);
            return { nonce, secret: createHash("sha256").update(initiatorNonce).update(nonce).digest() };
        }
    };
    const cryptoFactory: CryptoFactory = {
        ...(getCryptoFactory(SecurityPolicy.ECC_nistP256_AesGcm) as CryptoFactory),
        keyEstablishment: fake
    };
    const mode = MessageSecurityMode.SignAndEncrypt;

    function round(previousIkm: Buffer | null) {
        const client = makeClientSecureChannelNonce(cryptoFactory);
        const server = makeServerSecureChannelNonce(cryptoFactory, client.nonce);
        should(client.nonce.length).eql(40);
        should(server.nonce.length).eql(24);
        const clientSecret = (client.finish as (n: Buffer) => Buffer)(server.nonce);
        const onClient = computeSecureChannelKeys(cryptoFactory, mode, clientSecret, server.nonce, client.nonce, previousIkm);
        const onServer = computeSecureChannelKeys(cryptoFactory, mode, server.secret, server.nonce, client.nonce, previousIkm);
        return { onClient, onServer };
    }

    it("KE-5 both sides derive the same keys, and a renewal gives the same keys on both sides and other keys", () => {
        const first = round(null);
        should(first.onClient).eql(first.onServer);
        should(first.onClient.ikm).be.instanceof(Buffer);

        const renewal = round(first.onClient.ikm as Buffer);
        should(renewal.onClient).eql(renewal.onServer);
        should(
            renewal.onClient.derivedClientKeys?.encryptingKey.equals(first.onClient.derivedClientKeys?.encryptingKey as Buffer)
        ).eql(false);
    });
});

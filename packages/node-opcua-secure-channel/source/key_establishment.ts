/**
 * @module node-opcua-secure-channel
 *
 * How the two sides of a SecureChannel agree on a shared secret. The side that speaks first
 * (the client) makes its nonce. The side that answers (the server) makes its nonce from the
 * nonce of the first side, and gets the shared secret at the same time. The first side gets the
 * secret when it has the nonce of the answer.
 *
 * ECDH on a curve is one way to do it: see {@link ecdh}.
 */
import { EphemeralEcKey, type EphemeralKeyCurve, ephemeralPublicKeyLength } from "node-opcua-crypto";

/**
 * A way to make a shared secret for a SecureChannel, with a nonce for each side.
 *
 * @unstable The shape of this symbol can change in any release: it is an Unstable API of
 * EXPERIMENTAL.md. It is on when you use it, there is no switch and it logs no warning.
 */
export interface KeyEstablishment {
    /** a short name for messages, for example "ecdh-prime256v1" */
    readonly name: string;
    /** the length in bytes of the nonce of the side that speaks first */
    readonly initiatorNonceLength: number;
    /** the length in bytes of the nonce of the side that answers */
    readonly responderNonceLength: number;
    /** The side that speaks first: makes its nonce. `finish` gives the shared secret from the nonce of the other side. */
    initiate(): { nonce: Buffer; finish(responderNonce: Buffer): Buffer };
    /** The side that answers: makes its nonce from the nonce of the first side, and the shared secret. */
    respond(initiatorNonce: Buffer): { nonce: Buffer; secret: Buffer };
}

/**
 * The key establishment of an ECDH key agreement on a curve. The nonce of each side is the public
 * key of a new ephemeral key. `respond` and `finish` throw when the nonce of the other side is not
 * a public key of the curve.
 *
 * @unstable The shape of this symbol can change in any release: it is an Unstable API of
 * EXPERIMENTAL.md. It is on when you use it, there is no switch and it logs no warning.
 */
export function ecdh(namedCurve: EphemeralKeyCurve): KeyEstablishment {
    const nonceLength = ephemeralPublicKeyLength(namedCurve);
    return {
        name: `ecdh-${namedCurve}`,
        initiatorNonceLength: nonceLength,
        responderNonceLength: nonceLength,
        initiate() {
            const key = new EphemeralEcKey(namedCurve);
            return {
                nonce: key.publicKey,
                finish: (responderNonce: Buffer) => key.computeSharedSecret(responderNonce)
            };
        },
        respond(initiatorNonce: Buffer) {
            const key = new EphemeralEcKey(namedCurve);
            const secret = key.computeSharedSecret(initiatorNonce);
            return { nonce: key.publicKey, secret };
        }
    };
}

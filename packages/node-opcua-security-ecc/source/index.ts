/**
 * @module node-opcua-security-ecc
 *
 * The SecurityPolicies for an application whose key is on the curve P-256 or P-384. To import this
 * package defines them: a server offers one of them, and a client uses one of them, when the
 * application gives it in `securityPolicies` of the server or `securityPolicy` of the client.
 */
import { defineEccPolicies, type EccPolicyDefinitions } from "./ecc_policies.js";

export { eccSecurityPolicies, ecdh } from "node-opcua-secure-channel";
export type { EccPolicyDefinitions } from "./ecc_policies.js";

/**
 * The SecurityPolicies for a key on the curve P-256 or P-384. They are defined when this package
 * is loaded:
 *
 * - `nistP256`: ECC_nistP256, AES-128-CBC and HMAC-SHA256;
 * - `nistP256AesGcm`: ECC_nistP256_AesGcm, AES-128-GCM;
 * - `nistP256ChaChaPoly`: ECC_nistP256_ChaChaPoly, ChaCha20-Poly1305;
 * - `nistP384AesGcm`: ECC_nistP384_AesGcm, AES-256-GCM;
 * - `nistP384ChaChaPoly`: ECC_nistP384_ChaChaPoly, ChaCha20-Poly1305.
 *
 * A policy takes an application certificate on its own curve.
 *
 * Give one of them, or its value of the SecurityPolicy enum, in `securityPolicies` of a server or
 * `securityPolicy` of a client. A SecureChannel with one of these policies is Experimental: see
 * `eccSecurityPolicies` and EXPERIMENTAL.md.
 *
 * @unstable The shape of this symbol can change in any release: it is an Unstable API of
 * EXPERIMENTAL.md. It is on when you use it, there is no switch and it logs no warning.
 */
export const EccPolicies: EccPolicyDefinitions = defineEccPolicies();

/**
 * The bridge between the certificate/key-pair provider world and the
 * opaque key-operations world, in its own module so concrete providers can
 * use it without importing `opcua_secure_object` (which imports them).
 *
 * @module node-opcua-common
 */
import { ecKeyOperationsFromPrivateKey, keyOperationsFromPrivateKey } from "node-opcua-crypto";
import { type IEcKeyOperations, type IKeyOperations, isEcKeyOperations, type PrivateKey } from "node-opcua-crypto/web";

import type { ICertificateKeyPairProvider, ICertificateKeyPairProvider2 } from "./opcua_secure_object.js";

function providesKeyOperations(provider: ICertificateKeyPairProvider): provider is ICertificateKeyPairProvider2 {
    return typeof (provider as ICertificateKeyPairProvider2).getKeyOperations === "function";
}

/** The one place where the key material of a local provider is read. */
function privateKeyOf(provider: ICertificateKeyPairProvider): PrivateKey {
    return provider.getPrivateKey();
}

/**
 * Per-provider cache of the local wrap, keyed by the exact `PrivateKey`
 * object returned: a provider that keeps returning the same envelope hits
 * the cache, one whose key rotated (e.g. after `invalidate()`) gets a
 * fresh wrap.
 */
const localKeyOperationsCache = new WeakMap<ICertificateKeyPairProvider, { key: PrivateKey; ops: IKeyOperations }>();

/**
 * Wraps `provider`'s raw key in a `LocalKeyOperations` — sync fast path
 * included — cached per provider and refreshed on key rotation. This is
 * the ONE place a local provider's key material crosses into the
 * key-operations world; the built-in providers implement their
 * {@link ICertificateKeyPairProvider2.getKeyOperations} with it.
 */
export function localKeyOperationsOfProvider(provider: ICertificateKeyPairProvider): IKeyOperations {
    const key = privateKeyOf(provider);
    const cached = localKeyOperationsCache.get(provider);
    if (cached && cached.key === key) {
        return cached.ops;
    }
    const ops = keyOperationsFromPrivateKey(key);
    localKeyOperationsCache.set(provider, { key, ops });
    return ops;
}

/**
 * The key of `provider` as an {@link IKeyOperations}, whether or not the
 * provider implements {@link ICertificateKeyPairProvider2}: an implementing
 * provider answers for itself (an opaque provider MUST, since its
 * `getPrivateKey()` throws); any other provider gets the
 * {@link localKeyOperationsOfProvider} wrap.
 */
export function getKeyOperationsFromProvider(provider: ICertificateKeyPairProvider): IKeyOperations {
    if (providesKeyOperations(provider)) {
        return provider.getKeyOperations();
    }
    return localKeyOperationsOfProvider(provider);
}

/** the same cache as {@link localKeyOperationsCache}, for a key on an elliptic curve; null for another key */
const localEcKeyOperationsCache = new WeakMap<ICertificateKeyPairProvider, { key: PrivateKey; ops: IEcKeyOperations | null }>();

/**
 * The key of `provider` as an {@link IEcKeyOperations} when that key is on
 * an elliptic curve, and null when it is not: the twin of
 * {@link getKeyOperationsFromProvider}, which is for an RSA key.
 *
 * A provider that implements {@link ICertificateKeyPairProvider2} and gives
 * the operations of a key on a curve answers for itself. Any other provider
 * gets a local wrap of its private key, cached and refreshed as for an RSA
 * key.
 *
 * null always means "the key is not on a curve". A provider that cannot give
 * its key at all makes this function throw the error of the provider.
 */
export function getEcKeyOperationsFromProvider(provider: ICertificateKeyPairProvider): IEcKeyOperations | null {
    let providerError: unknown;
    if (providesKeyOperations(provider)) {
        try {
            const provided: unknown = provider.getKeyOperations();
            // the provider answered: its key is on a curve or it is not
            return isEcKeyOperations(provided) ? provided : null;
        } catch (err) {
            // a built-in provider cannot wrap a key on a curve as an RSA key: the private key says
            // what it is. The error is kept for a provider that has no private key to give.
            providerError = err;
        }
    }
    let key: PrivateKey;
    try {
        key = privateKeyOf(provider);
    } catch (err) {
        throw providerError ?? err;
    }
    const cached = localEcKeyOperationsCache.get(provider);
    if (cached && cached.key === key) {
        return cached.ops;
    }
    let ops: IEcKeyOperations | null = null;
    try {
        ops = ecKeyOperationsFromPrivateKey(key);
    } catch {
        // not a key on an elliptic curve
    }
    localEcKeyOperationsCache.set(provider, { key, ops });
    return ops;
}

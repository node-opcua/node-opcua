/**
 * @module node-opcua-secure-channel
 *
 * The table of the SecurityPolicies that an application defined with {@link definePolicy}.
 * A policy is known when it is in this table. It is offered by a server or a client only when
 * the application lists it.
 */
import type { SecurityPolicyDefinition } from "./define_policy.js";

const registryKey = Symbol.for("node-opcua.securityPolicyRegistry");

// the table is kept on globalThis: two installed copies of this package share it
function getRegistry(): Map<string, SecurityPolicyDefinition> {
    const holder = globalThis as unknown as Record<symbol, Map<string, SecurityPolicyDefinition> | undefined>;
    let registry = holder[registryKey];
    if (!registry) {
        registry = new Map<string, SecurityPolicyDefinition>();
        holder[registryKey] = registry; // check-proto-pollution: ok - the key is a constant Symbol
    }
    return registry;
}

/**
 * Add a definition to the table. A second definition of the same uri by another object throws.
 * The same object again does nothing.
 * @internal
 */
export function registerSecurityPolicy(definition: SecurityPolicyDefinition): void {
    const registry = getRegistry();
    const known = registry.get(definition.uri);
    if (known === definition) {
        return;
    }
    if (known) {
        throw new Error(`the SecurityPolicy ${definition.uri} is already defined`);
    }
    registry.set(definition.uri, definition);
}

/**
 * The definition of a policy that was defined with {@link definePolicy}, or undefined.
 * @internal
 */
export function findSecurityPolicyDefinition(uri: string): SecurityPolicyDefinition | undefined {
    return getRegistry().get(uri);
}

/**
 * Remove a definition from the table: a test needs it to clean up.
 * @internal
 */
export function _unregisterSecurityPolicyForTest(uri: string): void {
    getRegistry().delete(uri);
}

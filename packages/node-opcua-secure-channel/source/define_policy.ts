/**
 * @module node-opcua-secure-channel
 *
 * Define a SecurityPolicy outside of this package.
 */
import { type CryptoFactory, getCryptoFactory, getPolicyPackage, SecurityPolicy } from "./security_policy.js";
import { findSecurityPolicyDefinition, registerSecurityPolicy } from "./security_policy_registry.js";

/**
 * A SecurityPolicy that an application defined with {@link definePolicy}.
 *
 * @unstable The shape of this symbol can change in any release: it is an Unstable API of
 * EXPERIMENTAL.md. It is on when you use it, there is no switch and it logs no warning.
 */
export interface SecurityPolicyDefinition {
    readonly uri: string;
    /** the value to use where the code wants a SecurityPolicy: the uri */
    readonly securityPolicy: SecurityPolicy;
    readonly cryptoFactory: CryptoFactory;
}

/**
 * true when `value` is the result of {@link definePolicy}.
 *
 * @unstable The shape of this symbol can change in any release: it is an Unstable API of
 * EXPERIMENTAL.md. It is on when you use it, there is no switch and it logs no warning.
 */
export function isSecurityPolicyDefinition(value: unknown): value is SecurityPolicyDefinition {
    if (typeof value !== "object" || value === null) {
        return false;
    }
    const uri = (value as { uri?: unknown }).uri;
    return typeof uri === "string" && findSecurityPolicyDefinition(uri) === value;
}

function checkUri(uri: unknown): asserts uri is string {
    if (typeof uri !== "string") {
        throw new Error("definePolicy: the uri must be a string");
    }
    const index = uri.indexOf("#");
    if (index < 0 || index === uri.length - 1) {
        throw new Error(`definePolicy: the uri ${uri} must have a "#" followed by the name of the policy`);
    }
    // fromURI looks up the part after the "#" in the enum
    const name = uri.split("#")[1];
    if ((Object.values(SecurityPolicy) as string[]).includes(uri)) {
        // only a policy of the enum that this package does not define, and that a package of
        // node-opcua defines (see getPolicyPackage), can be defined
        if (!getPolicyPackage(uri)) {
            throw new Error(`definePolicy: the uri ${uri} is the uri of a policy of node-opcua`);
        }
    } else if (Object.keys(SecurityPolicy).includes(name)) {
        throw new Error(`definePolicy: the name ${name} of the uri ${uri} is the name of a policy of node-opcua`);
    }
    if (findSecurityPolicyDefinition(uri)) {
        throw new Error(`definePolicy: the uri ${uri} is already defined`);
    }
}

/**
 * The definition of the policy that {@link definePolicy} defined for this uri, or undefined. A package
 * that defines a policy uses it to give the same definition when it is loaded a second time.
 *
 * @unstable The shape of this symbol can change in any release: it is an Unstable API of
 * EXPERIMENTAL.md. It is on when you use it, there is no switch and it logs no warning.
 */
export function getDefinedPolicy(uri: string): SecurityPolicyDefinition | undefined {
    return findSecurityPolicyDefinition(uri);
}

/**
 * Define a new SecurityPolicy. The policy is known when this function returns. A server
 * offers it, and a client uses it, only when the application gives it in the option
 * `securityPolicies` of the server or `securityPolicy` of the client.
 *
 * With `extends`, the policy takes the CryptoFactory of the policy it extends, and the
 * fields of `cryptoFactory` replace the fields of it.
 *
 * @unstable The shape of this symbol can change in any release: it is an Unstable API of
 * EXPERIMENTAL.md. It is on when you use it, there is no switch and it logs no warning.
 */
export function definePolicy(options: {
    uri: string;
    extends: SecurityPolicy | SecurityPolicyDefinition;
    cryptoFactory?: Partial<Omit<CryptoFactory, "securityPolicy">>;
}): SecurityPolicyDefinition;
export function definePolicy(options: {
    uri: string;
    cryptoFactory: Omit<CryptoFactory, "securityPolicy">;
}): SecurityPolicyDefinition;
export function definePolicy(options: {
    uri: string;
    extends?: SecurityPolicy | SecurityPolicyDefinition;
    cryptoFactory?: Partial<Omit<CryptoFactory, "securityPolicy">>;
}): SecurityPolicyDefinition {
    const uri = options.uri;
    checkUri(uri);
    let parentFactory: CryptoFactory | null = null;
    if (options.extends !== undefined) {
        const parent = typeof options.extends === "string" ? options.extends : options.extends.securityPolicy;
        parentFactory = parent === SecurityPolicy.None ? null : getCryptoFactory(parent);
        if (!parentFactory) {
            throw new Error(`definePolicy: the policy ${uri} cannot extend ${parent}, which has no CryptoFactory`);
        }
    }
    const securityPolicy = uri as SecurityPolicy;
    const cryptoFactory = Object.freeze({
        ...parentFactory,
        ...options.cryptoFactory,
        securityPolicy
    }) as CryptoFactory;
    const definition: SecurityPolicyDefinition = Object.freeze({ uri, securityPolicy, cryptoFactory });
    registerSecurityPolicy(definition);
    return definition;
}

/**
 * @module node-opcua-address-space.DataAccess
 */

import type { INamespace, ModellingRuleType, UAVariable } from "node-opcua-address-space-base";
import { assert } from "node-opcua-assert";
import { coerceLocalizedText, type LocalizedTextLike } from "node-opcua-data-model";
import { DataType, Variant } from "node-opcua-variant";

/**
 * The promote step shared by the two-state and multi-state discrete variables: swap the
 * prototype to the impl class, run its post-initialize, then any extra step the variant needs.
 */
export function promoteDiscreteNode<T>(
    node: UAVariable,
    // biome-ignore lint/suspicious/noExplicitAny: mixin-style constructor lookup needs any[]
    ctor: new (...args: any[]) => T,
    postInit?: (promoted: T) => void
): T {
    if (node instanceof ctor) {
        return node; // already promoted
    }
    Object.setPrototypeOf(node, ctor.prototype);
    assert(node instanceof ctor);
    const promoted = node as T;
    (promoted as unknown as { _post_initialize(): void })._post_initialize();
    postInit?.(promoted);
    return promoted;
}

/** adds a scalar LocalizedText property (TrueState, FalseState, ...) to a discrete variable */
export function addLocalizedTextProperty(
    namespace: INamespace,
    variable: UAVariable,
    name: string,
    value: LocalizedTextLike,
    modellingRule?: ModellingRuleType
): UAVariable {
    return namespace.addVariable({
        browseName: { name, namespaceIndex: 0 },
        dataType: "LocalizedText",
        minimumSamplingInterval: 0,
        propertyOf: variable,
        typeDefinition: "PropertyType",
        modellingRule: modellingRule ? "Mandatory" : undefined,
        value: new Variant({
            dataType: DataType.LocalizedText,
            value: coerceLocalizedText(value)
        })
    });
}

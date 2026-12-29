/**
 * @module node-opcua-client-proxy
 */
import { setOwnProperty } from "node-opcua-utils";

import { ProxyBaseNode } from "./proxy_base_node.js";

/**
 * names that the proxy object needs for itself, on top of whatever its prototype chain
 * already defines. The data fields (description, browseName, dataValue ...) are not listed:
 * a child with such a name replaces the field.
 */
const reservedNames = new Set([
    // a proxy object is returned by async functions: it must not look like a promise
    "then",
    "catch",
    "finally",
    "toJSON",
    "prototype",
    "constructor",
    "__proto__",
    // own fields of ProxyBaseNode and EventEmitter
    "nodeId",
    "proxyManager",
    "__monitoredItem",
    "_events",
    "_eventsCount",
    "_maxListeners"
]);

/** true when a child with this name cannot be exposed as `obj[name]` */
export function isReservedChildName(name: string): boolean {
    return !name || name.startsWith("$") || reservedNames.has(name) || name in ProxyBaseNode.prototype;
}

/**
 * expose a child as `obj[name]`, unless the name is reserved. A child with a reserved name
 * is still available in $components, $organizes, $properties or $methods.
 */
export function installChildAccessor(obj: ProxyBaseNode, name: string, child: unknown): void {
    if (isReservedChildName(name)) {
        return;
    }
    setOwnProperty(obj as unknown as Record<string, unknown>, name, child);
}

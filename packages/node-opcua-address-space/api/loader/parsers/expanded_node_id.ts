import { coerceNodeId, ExpandedNodeId, type NodeId, resolveNodeId } from "node-opcua-nodeid";

// textual form of an ExpandedNodeId, as found in <ExpandedNodeId><Identifier>...</Identifier></ExpandedNodeId>:
// an optional server index, an optional namespace uri, then a plain nodeId. see OPC UA part 6.
const regexServerIndex = /^svr=([0-9]+);(.*)$/;
const regexNamespaceUri = /^nsu=(.*?);(.*)$/;

/**
 * `translateNodeId`, when given, resolves the nodeId of an ExpandedNodeId that names neither a
 * namespace uri nor a server: only then is its namespace index one of the document's own.
 */
export function parseExpandedNodeId(text: string, translateNodeId?: (nodeId: string) => NodeId): ExpandedNodeId {
    let remaining = text.trim();
    let serverIndex = 0;
    let namespaceUri: string | null = null;

    const serverIndexMatch = remaining.match(regexServerIndex);
    if (serverIndexMatch) {
        serverIndex = parseInt(serverIndexMatch[1], 10);
        remaining = serverIndexMatch[2];
    }
    const namespaceUriMatch = remaining.match(regexNamespaceUri);
    if (namespaceUriMatch) {
        // the two characters a uri must have percent-encoded here
        namespaceUri = namespaceUriMatch[1].replace(/%3B/gi, ";").replace(/%25/g, "%");
        remaining = namespaceUriMatch[2];
    }
    const nodeId =
        translateNodeId && !serverIndex && !namespaceUri
            ? translateNodeId(resolveNodeId(remaining).toString())
            : coerceNodeId(remaining);
    return new ExpandedNodeId(nodeId.identifierType, nodeId.value, nodeId.namespace, namespaceUri, serverIndex);
}

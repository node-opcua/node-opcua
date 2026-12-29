/**
 * @module node-opcua-server
 */
import { NodeClass } from "node-opcua-data-model";
import { coerceNodeId, type NodeId, type NodeIdLike } from "node-opcua-nodeid";
import { checkFilter, type FilterContext } from "node-opcua-service-filter";
import type { BrowsePath, ContentFilter } from "node-opcua-types";
import { DataType, Variant } from "node-opcua-variant";

export const serverObjectNodeId = coerceNodeId("ns=0;i=2253");
export const baseEventTypeNodeId = coerceNodeId("ns=0;i=2041");
export const overflowEventTypeNodeId = coerceNodeId("ns=0;i=3035");
export const overflowSourceName = "Internal/EventQueueOverflow";
export const overflowMessage = "Event queue overflow";
export const overflowSeverity = 1;

/** the value of each BaseEventType field of an EventQueueOverflowEventType Event (OPC 10000-5 6.4.34) */
export function overflowEventFieldValue(name: string, eventId: Buffer, now: Date): Variant | null {
    switch (name) {
        case "EventId":
            return new Variant({ dataType: DataType.ByteString, value: eventId });
        case "EventType":
            return new Variant({ dataType: DataType.NodeId, value: overflowEventTypeNodeId });
        case "SourceNode":
            return new Variant({ dataType: DataType.NodeId, value: serverObjectNodeId });
        case "SourceName":
            return new Variant({ dataType: DataType.String, value: overflowSourceName });
        case "Time":
        case "ReceiveTime":
            return new Variant({ dataType: DataType.DateTime, value: now });
        case "Message":
            return new Variant({ dataType: DataType.LocalizedText, value: { text: overflowMessage } });
        case "Severity":
            return new Variant({ dataType: DataType.UInt16, value: overflowSeverity });
        default:
            return null;
    }
}

const fieldPrefix = "OverflowEventField.";

/**
 * A FilterContext that describes one EventQueueOverflowEventType Event, with no address space:
 * its type is EventQueueOverflowEventType, a subtype of BaseEventType, and it has the fields of BaseEventType.
 * It answers the same on a node of the address space and on a node whose address space is elsewhere.
 */
class OverflowEventFilterContext implements FilterContext {
    public readonly eventSource = overflowEventTypeNodeId;
    private readonly eventId = Buffer.alloc(16);
    private readonly now = new Date();

    isSubtypeOf(nodeId: NodeId, baseType: NodeId): boolean {
        return (
            nodeId.toString() === overflowEventTypeNodeId.toString() &&
            (baseType.toString() === overflowEventTypeNodeId.toString() || baseType.toString() === baseEventTypeNodeId.toString())
        );
    }
    getTypeDefinition(_nodeId: NodeId): NodeId | null {
        return null;
    }
    getNodeClass(nodeId: NodeId): NodeClass {
        return nodeId.toString().startsWith(`ns=0;s=${fieldPrefix}`) ? NodeClass.Variable : NodeClass.ObjectType;
    }
    readNodeValue(nodeId: NodeIdLike): Variant {
        const name = coerceNodeId(nodeId).toString().replace(`ns=0;s=${fieldPrefix}`, "");
        return overflowEventFieldValue(name, this.eventId, this.now) ?? new Variant();
    }
    browsePath(browsePath: BrowsePath): NodeId | null {
        const elements = browsePath.relativePath.elements ?? [];
        const name = elements.length === 1 ? elements[0].targetName.name : null;
        if (!name || elements[0].targetName.namespaceIndex !== 0 || !overflowEventFieldValue(name, this.eventId, this.now)) {
            return null;
        }
        return coerceNodeId(`ns=0;s=${fieldPrefix}${name}`);
    }
}

/** true if the where clause of an item lets the EventQueueOverflowEventType Event through (no where clause: true) */
export function whereClauseAcceptsOverflowEvent(whereClause: ContentFilter | null | undefined): boolean {
    if (!whereClause || !whereClause.elements || whereClause.elements.length === 0) {
        return true;
    }
    // a where clause that excludes some events (Not) does not exclude this one because it has not their fields
    return checkFilter(new OverflowEventFilterContext(), whereClause, { nullIsFalse: true });
}

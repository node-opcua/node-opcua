/**
 * @module node-opcua-server
 */
import { coerceNodeId } from "node-opcua-nodeid";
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

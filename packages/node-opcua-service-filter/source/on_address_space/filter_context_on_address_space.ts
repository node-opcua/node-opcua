import type {
    BaseNode,
    IAddressSpace,
    IEventData,
    ISessionContext,
    UADataType,
    UAObject,
    UAObjectType,
    UAReferenceType,
    UAVariable,
    UAVariableType
} from "node-opcua-address-space-base";
import { NodeClass } from "node-opcua-data-model";
import type { DataValue } from "node-opcua-data-value";
import { make_warningLog } from "node-opcua-debug";
import { coerceNodeId, NodeId, type NodeIdLike, sameNodeId } from "node-opcua-nodeid";
import { StatusCodes } from "node-opcua-status-code";
import type { BrowsePath } from "node-opcua-types";
import { DataType, Variant } from "node-opcua-variant";
//
import type { FilterContext } from "../filter_context.js";

const warningLog = make_warningLog("Filter");

export class FilterContextOnAddressSpace implements FilterContext {
    public eventSource: NodeId;

    constructor(
        private sessionContext: ISessionContext,
        private eventData: IEventData
    ) {
        this.eventSource = this.eventData.getEventDataSource()?.nodeId || NodeId.nullNodeId;
    }

    getNodeClass(nodeId: NodeId): NodeClass {
        const addressSpace = this.getAddressSpace();
        const node = addressSpace.findNode(nodeId);
        return node ? node.nodeClass : NodeClass.Unspecified;
    }

    isSubtypeOf(nodeId: NodeId, baseType: NodeId): boolean {
        const addressSpace = this.getAddressSpace();
        const node = addressSpace.findNode(nodeId);
        const baseTypeNode = addressSpace.findNode(baseType);
        if (!node || !baseTypeNode) {
            warningLog("invalid node - must be specifed ");
            return false;
        }
        if (node.nodeClass === NodeClass.ObjectType && baseTypeNode.nodeClass === NodeClass.ObjectType) {
            return (node as UAObjectType).isSubtypeOf(baseTypeNode as UAObjectType);
        }
        if (node.nodeClass === NodeClass.VariableType && baseTypeNode.nodeClass === NodeClass.VariableType) {
            return (node as UAVariableType).isSubtypeOf(baseTypeNode as UAVariableType);
        }
        if (node.nodeClass === NodeClass.ReferenceType && baseTypeNode.nodeClass === NodeClass.ReferenceType) {
            return (node as UAReferenceType).isSubtypeOf(baseTypeNode as UAReferenceType);
        }
        if (node.nodeClass === NodeClass.DataType && baseTypeNode.nodeClass === NodeClass.DataType) {
            return (node as UADataType).isSubtypeOf(baseTypeNode as UADataType);
        }
        if (node.nodeClass === NodeClass.Object && baseTypeNode.nodeClass === NodeClass.ObjectType) {
            const obj = node as UAObject;
            return obj.typeDefinitionObj.isSubtypeOf(baseTypeNode as UAObjectType);
        }
        if (node.nodeClass === NodeClass.Variable && baseTypeNode.nodeClass !== NodeClass.VariableType) {
            const obj = node as UAVariable;
            return obj.typeDefinitionObj.isSubtypeOf(baseTypeNode as UAVariableType);
        }
        return false;
    }

    getTypeDefinition(nodeId: NodeId): NodeId | null {
        const addressSpace = this.getAddressSpace();
        const node = addressSpace.findNode(nodeId);
        if (!node) return null;
        if (node.nodeClass === NodeClass.Object || node.nodeClass === NodeClass.Variable) {
            return (node as UAObject | UAVariable).typeDefinition;
        }
        return null;
    }

    readNodeValue(nodeId: NodeIdLike): Variant {
        nodeId = coerceNodeId(nodeId);

        const addressSpace = this.getAddressSpace();

        // use  cache/snapshot if available
        const value = this.eventData._readValue(nodeId);
        if (value) {
            // a field of a condition is the value of one of its Variables: the session gets it only if a
            // Read of that Variable would give it (the fields of an event raised from its type are no
            // node's value, so they need no check)
            if (this.eventData.getEventDataSource().nodeClass === NodeClass.Object) {
                const fieldNode = addressSpace.findNode(nodeId);
                if (fieldNode && fieldNode.nodeClass === NodeClass.Variable) {
                    const status = (fieldNode as UAVariable).readValueStatus(this.sessionContext);
                    if (status.isNotGood()) {
                        return new Variant({ dataType: DataType.StatusCode, value: status });
                    }
                }
            }
            return value;
        }

        const node = addressSpace.findNode(nodeId);
        if (!node || node.nodeClass !== NodeClass.Variable) {
            return new Variant();
        }
        return prepare((node as UAVariable).readValue(this.sessionContext));
    }

    private getAddressSpace(): IAddressSpace {
        return this.eventData.getEventDataSource().addressSpace;
    }

    public browsePath(browsePath: BrowsePath): NodeId | null {
        // delegate to eventData if appropriate
        if (sameNodeId(browsePath.startingNode, this.eventSource)) {
            const browseResult = this.eventData._browse(browsePath);
            if (browseResult?.statusCode.isGood() && browseResult.targets && browseResult.targets.length === 1) {
                return browseResult.targets?.[0].targetId;
            }
        }

        // fallback to addressSpace otherwise
        const addressSpace = this.getAddressSpace();
        const browseResult = addressSpace.browsePath(browsePath);
        if (browseResult.statusCode.isNotGood() || !browseResult.targets || browseResult.targets.length !== 1) {
            return null;
        }
        return browseResult.targets[0].targetId;
    }

    setEventSource(eventSource: BaseNode | null) {
        this.eventSource = eventSource ? eventSource.nodeId : NodeId.nullNodeId;
    }
}

function prepare(dataValue: DataValue): Variant {
    if (dataValue.statusCode.isGood()) {
        return dataValue.value;
    }
    if (dataValue.statusCode.value === StatusCodes.BadStateNotActive.value) {
        // OPC 10000-9 v1.05.06, ExclusiveLimitAlarmType: an event field of an inactive LimitState is NULL
        const dataType = dataValue.value?.dataType;
        // DataType.Null is 0, so a missing or Null type falls through to an empty Variant
        return dataType ? new Variant({ dataType, value: null }) : new Variant();
    }
    return new Variant({ dataType: DataType.StatusCode, value: dataValue.statusCode });
}

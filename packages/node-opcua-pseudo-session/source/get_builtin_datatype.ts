import { AttributeIds } from "node-opcua-data-model";
import type { NodeId } from "node-opcua-nodeid";
import { StatusCodes } from "node-opcua-status-code";
import type { DataType } from "node-opcua-variant";
import type { IBasicSessionBrowseAsyncSimple, IBasicSessionReadAsyncSimple } from "./basic_session_interface.js";
import { findBasicDataType } from "./find_basic_datatype.js";

export async function getBuiltInDataType(
    session: IBasicSessionBrowseAsyncSimple & IBasicSessionReadAsyncSimple,
    variableNodeId: NodeId
): Promise<DataType> {
    let dataTypeId = null;
    const nodeToRead = {
        attributeId: AttributeIds.DataType,
        nodeId: variableNodeId
    };
    const dataValue = await session.read(nodeToRead);
    /* c8 ignore start */
    if (dataValue.statusCode.isNot(StatusCodes.Good)) {
        throw new Error(
            `cannot read DataType Attribute ${dataValue.statusCode.toString()} for nodeId ${variableNodeId.toString()}`
        );
    }
    /* c8 ignore stop */
    dataTypeId = dataValue.value.value;
    return await findBasicDataType(session, dataTypeId);
}

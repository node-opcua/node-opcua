import { AttributeIds } from "node-opcua-basic-types";
import { BinaryStream } from "node-opcua-binary-stream";
import { VariableIds } from "node-opcua-constants";
import { resolveNodeId } from "node-opcua-nodeid";
import type { IBasicSessionReadAsyncSimple } from "node-opcua-pseudo-session";

export async function readMaxByteStringLength(session: IBasicSessionReadAsyncSimple): Promise<number> {
    const dataValue = await session.read({
        nodeId: resolveNodeId(VariableIds.Server_ServerCapabilities_MaxByteStringLength),
        attributeId: AttributeIds.Value
    });
    const { statusCode, value } = dataValue;
    // a status such as GoodNoData comes without a value: the limit is not known
    if (!statusCode.isGoodish() || (statusCode.isNotGood() && typeof value?.value !== "number")) {
        return 1024;
    }
    return value.value || BinaryStream.maxByteStringLength;
}

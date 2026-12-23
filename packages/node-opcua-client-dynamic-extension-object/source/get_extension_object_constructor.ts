import type { NodeId } from "node-opcua-nodeid";
import type { IBasicSessionAsync2 } from "node-opcua-pseudo-session";
import type { AnyConstructorFunc } from "node-opcua-schemas";
//
import { getExtraDataTypeManager } from "./get_extra_data_type_manager.js";

/**
 *
 */
export async function getExtensionObjectConstructor(
    session: IBasicSessionAsync2,
    dataTypeNodeId: NodeId
): Promise<AnyConstructorFunc> {
    const dataTypeManager = await getExtraDataTypeManager(session);

    const dataTypeFactory = dataTypeManager.getDataTypeFactory(dataTypeNodeId.namespace);
    const structureInfo = dataTypeFactory.getStructureInfoForDataType(dataTypeNodeId);
    if (structureInfo) {
        return structureInfo.constructor as unknown as AnyConstructorFunc;
    }
    return await dataTypeManager.getExtensionObjectConstructorFromDataTypeAsync(dataTypeNodeId);
}

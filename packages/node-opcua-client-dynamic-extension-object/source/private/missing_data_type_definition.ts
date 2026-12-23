import { ReferenceTypeIds } from "node-opcua-constants";
import { BrowseDirection } from "node-opcua-data-model";
import type { DataValue } from "node-opcua-data-value";
import { type NodeId, resolveNodeId } from "node-opcua-nodeid";
import type { IBasicSessionAsync2 } from "node-opcua-pseudo-session";
import { StructureDefinition } from "node-opcua-types";
import { browseOne } from "./browse_helpers.js";

/**
 * Thrown (internally) by a lazy extraction when the DataTypeDefinition attribute of a DataType does not
 * describe it: the 1.03 dictionaries of the server are then the only description left.
 */
export class MissingDataTypeDefinitionError extends Error {
    constructor(public readonly dataTypeNodeId: NodeId) {
        super(`the DataTypeDefinition of ${dataTypeNodeId.toString()} is missing or empty`);
    }
}

/** true when a DataTypeDescription of a 1.03 dictionary describes one of the encodings of the DataType */
async function isDescribedByDictionary(session: IBasicSessionAsync2, dataTypeNodeId: NodeId): Promise<boolean> {
    const forward = async (nodeId: NodeId, referenceTypeId: number) =>
        (
            await browseOne(session, {
                browseDirection: BrowseDirection.Forward,
                includeSubtypes: false,
                nodeId,
                referenceTypeId: resolveNodeId(referenceTypeId),
                resultMask: 0
            })
        ).references ?? [];
    for (const encoding of await forward(dataTypeNodeId, ReferenceTypeIds.HasEncoding)) {
        if ((await forward(encoding.nodeId, ReferenceTypeIds.HasDescription)).length > 0) {
            return true;
        }
    }
    return false;
}

/**
 * Verifies that the DataTypeDefinition read on a concrete DataType is enough to know it.
 *
 * A Good but empty definition is ambiguous: it is the one of a structure that has no field, and it is also what
 * a node-opcua server answers for the structures of a 1.03 nodeset that carries no <Definition>. It is trusted
 * unless a dictionary describes the type.
 *
 * @throws MissingDataTypeDefinitionError
 */
export async function verifyDataTypeDefinition(
    session: IBasicSessionAsync2,
    dataTypeNodeId: NodeId,
    dataValue: DataValue
): Promise<void> {
    const definition = dataValue.statusCode.isGood() ? dataValue.value?.value : null;
    if (!definition) {
        throw new MissingDataTypeDefinitionError(dataTypeNodeId);
    }
    if (
        definition instanceof StructureDefinition &&
        !definition.fields?.length &&
        (await isDescribedByDictionary(session, dataTypeNodeId))
    ) {
        throw new MissingDataTypeDefinitionError(dataTypeNodeId);
    }
}

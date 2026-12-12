import { ReferenceTypeIds } from "node-opcua-constants";
import { AttributeIds, BrowseDirection, NodeClassMask } from "node-opcua-data-model";
import { type NodeId, resolveNodeId } from "node-opcua-nodeid";
import { browseAll, type IBasicSessionAsync2 } from "node-opcua-pseudo-session";
import type { BrowseResult } from "node-opcua-service-browse";

/**
 * Follows the DataTypeDescriptions of a 1.03 dictionary back to their DataTypes
 * (description <-HasDescription- encoding <-HasEncoding- DataType) and tells whether every
 * concrete one exposes a DataTypeDefinition that describes at least one field.
 * Four service calls per dictionary whatever its size: browseAll splits by the server limits.
 * Returns undefined when the dictionary leads to no DataType.
 */
export async function dictionaryTypesHaveDataTypeDefinition(
    session: IBasicSessionAsync2,
    dictionary: NodeId
): Promise<boolean | undefined> {
    const descriptions = await browseAll(session, {
        browseDirection: BrowseDirection.Forward,
        includeSubtypes: false,
        nodeClassMask: NodeClassMask.Variable,
        nodeId: dictionary,
        referenceTypeId: resolveNodeId(ReferenceTypeIds.HasComponent),
        resultMask: 0
    });
    const inverse = (nodeIds: NodeId[], referenceTypeId: number) =>
        browseAll(
            session,
            nodeIds.map((nodeId) => ({
                browseDirection: BrowseDirection.Inverse,
                includeSubtypes: false,
                nodeId,
                referenceTypeId: resolveNodeId(referenceTypeId),
                resultMask: 0
            }))
        );
    const firstTargets = (results: BrowseResult[]): NodeId[] => {
        const targets: NodeId[] = [];
        for (const result of results) {
            const target = result.references?.[0]?.nodeId;
            if (target) {
                targets.push(target);
            }
        }
        return targets;
    };

    const encodings = firstTargets(
        await inverse(
            (descriptions.references || []).map((r) => r.nodeId),
            ReferenceTypeIds.HasDescription
        )
    );
    const dataTypes = encodings.length ? firstTargets(await inverse(encodings, ReferenceTypeIds.HasEncoding)) : [];
    if (dataTypes.length === 0) {
        return undefined;
    }
    const dataValues = await session.read(
        dataTypes.flatMap((nodeId) => [
            { nodeId, attributeId: AttributeIds.IsAbstract },
            { nodeId, attributeId: AttributeIds.DataTypeDefinition }
        ])
    );
    for (let i = 0; i < dataTypes.length; i++) {
        const isAbstract = dataValues[2 * i].value?.value === true;
        const dataTypeDefinition = dataValues[2 * i + 1];
        if (isAbstract) {
            continue;
        }
        // a Good but empty definition says nothing: a node-opcua server answers one for the
        // structures of a 1.02/1.03 nodeset that carries no <Definition>
        const definition = dataTypeDefinition.value?.value as { fields?: unknown[] | null } | null;
        if (!dataTypeDefinition.statusCode.isGood() || !definition?.fields || definition.fields.length === 0) {
            return false;
        }
    }
    return true;
}

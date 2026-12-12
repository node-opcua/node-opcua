import { ReferenceTypeIds } from "node-opcua-constants";
import { AttributeIds, BrowseDirection, NodeClassMask } from "node-opcua-data-model";
import { type NodeId, resolveNodeId } from "node-opcua-nodeid";
import type { IBasicSessionAsync2 } from "node-opcua-pseudo-session";
import { hasBoostedSession } from "../get_extra_data_type_manager.js";
import { browseOne } from "./browse_helpers.js";

/**
 * Tells whether one DataTypeDescription leads to a DataType whose DataTypeDefinition is usable:
 * description <-HasDescription- encoding <-HasEncoding- DataType.
 * Returns undefined when the chain is broken or the DataType is abstract.
 */
async function descriptionHasDataTypeDefinition(session: IBasicSessionAsync2, description: NodeId): Promise<boolean | undefined> {
    const inverse = (nodeId: NodeId, referenceTypeId: number) =>
        browseOne(session, {
            browseDirection: BrowseDirection.Inverse,
            includeSubtypes: false,
            nodeId,
            referenceTypeId: resolveNodeId(referenceTypeId),
            resultMask: 0
        });
    const encoding = (await inverse(description, ReferenceTypeIds.HasDescription)).references?.[0]?.nodeId;
    if (!encoding) {
        return undefined;
    }
    const dataType = (await inverse(encoding, ReferenceTypeIds.HasEncoding)).references?.[0]?.nodeId;
    if (!dataType) {
        return undefined;
    }
    const [isAbstract, dataTypeDefinition] = await session.read([
        { nodeId: dataType, attributeId: AttributeIds.IsAbstract },
        { nodeId: dataType, attributeId: AttributeIds.DataTypeDefinition }
    ]);
    if (isAbstract.value?.value === true) {
        return undefined;
    }
    // a Good but empty definition says nothing: a node-opcua server answers one for the
    // structures of a 1.02/1.03 nodeset that carries no <Definition>
    const definition = dataTypeDefinition.value?.value as { fields?: unknown[] | null } | null;
    return dataTypeDefinition.statusCode.isGood() && !!definition?.fields && definition.fields.length > 0;
}

/**
 * Follows the DataTypeDescriptions of a 1.03 dictionary back to their DataTypes and tells
 * whether every concrete one exposes a DataTypeDefinition that describes at least one field.
 *
 * Each description is an independent chain of small calls. A boosted session runs all the
 * chains at once and groups their calls; any other session runs them one after the other and
 * stops at the first concrete verdict, true or false: the DataTypes of one dictionary are
 * generated alike, so the first concrete one speaks for the dictionary.
 * Returns undefined when the dictionary leads to no concrete DataType.
 */
export async function dictionaryTypesHaveDataTypeDefinition(
    session: IBasicSessionAsync2,
    dictionary: NodeId
): Promise<boolean | undefined> {
    const descriptions =
        (
            await browseOne(session, {
                browseDirection: BrowseDirection.Forward,
                includeSubtypes: false,
                nodeClassMask: NodeClassMask.Variable,
                nodeId: dictionary,
                referenceTypeId: resolveNodeId(ReferenceTypeIds.HasComponent),
                resultMask: 0
            })
        ).references?.map((r) => r.nodeId) ?? [];

    if (hasBoostedSession(session)) {
        const verdicts = await Promise.all(
            descriptions.map((description) => descriptionHasDataTypeDefinition(session, description))
        );
        if (verdicts.includes(false)) {
            return false;
        }
        return verdicts.includes(true) ? true : undefined;
    }
    for (const description of descriptions) {
        const verdict = await descriptionHasDataTypeDefinition(session, description);
        if (verdict !== undefined) {
            return verdict;
        }
    }
    return undefined;
}

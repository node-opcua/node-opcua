import type { IAddressSpace, INamespace, UADataType, UAVariable, UAVariableType } from "node-opcua-address-space-base";
import assert from "node-opcua-assert";
import { DataType } from "node-opcua-basic-types";
import { NodeClass, QualifiedName } from "node-opcua-data-model";
import { DataValue } from "node-opcua-data-value";
import { make_debugLog, make_warningLog } from "node-opcua-debug";
import { ExtensionObject } from "node-opcua-extension-object";
import { type ExpandedNodeId, NodeId } from "node-opcua-nodeid";
import type { StructureField } from "node-opcua-types";
import { Variant } from "node-opcua-variant";
import type { TranslationTable } from "../../api/xml_writer.js";
import type { BaseNodeImpl } from "../base_node_impl.js";
import type { NamespacePrivate } from "../namespace_private.js";
import { ReferenceImpl } from "../reference_impl.js";
import type { UAVariableImpl } from "../ua_variable_impl.js";
import type { UAVariableTypeImpl } from "../ua_variable_type_impl.js";

const warningLog = make_warningLog("construct_namespace_dependency");
const _debugLog = make_debugLog("construct_namespace_dependency");

interface RequiredModel {
    requiredNamespaceIndexes: number[];
    nbTypes: number;
}
/** @internal */
export function _recomputeRequiredModelsFromTypes(namespace: INamespace, cache?: Map<number, RequiredModel>): RequiredModel {
    if (namespace.index === 0) {
        return { requiredNamespaceIndexes: [], nbTypes: 1 };
    }
    if (cache) {
        if (cache.has(namespace.index)) {
            return cache.get(namespace.index) as RequiredModel;
        }
    }
    const requiredNamespaceIndexes = [0];
    const requiredModelsSet = new Set<number>();
    requiredModelsSet.add(0);
    const namespace_ = namespace as NamespacePrivate;
    let nbTypes = 0;
    const addressSpace = namespace.addressSpace;
    const types = [NodeClass.VariableType, NodeClass.ObjectType, NodeClass.ReferenceType, NodeClass.DataType];
    const instances = [NodeClass.Variable, NodeClass.Object, NodeClass.Method];

    const consider = (requiredModel: number) => {
        if (requiredModel !== namespace.index && !requiredModelsSet.has(requiredModel)) {
            requiredModelsSet.add(requiredModel);
            requiredNamespaceIndexes.push(requiredModel);
        }
    };

    const _visitedDataType: Set<string> = new Set<string>();

    function exploreDataTypeField(field: StructureField) {
        const dataType = field.dataType;
        const namespaceIndex = dataType.namespace;
        consider(namespaceIndex);
        const dataTypeNode = addressSpace.findDataType(field.dataType);
        if (dataTypeNode) {
            exploreDataTypes(dataTypeNode);
        }
    }
    function exploreDataTypes(dataTypeNode: UADataType): void {
        if (!dataTypeNode) {
            return;
        }
        const dataType = dataTypeNode.nodeId;
        if (_visitedDataType.has(dataType.toString())) {
            return;
        }
        /* c8 ignore start */
        if (dataTypeNode.nodeClass !== NodeClass.DataType) {
            warningLog("exploreDataTypes! ignoring ", dataTypeNode.toString());
            return;
        }
        /* c8 ignore stop */

        const namespaceIndex = dataType.namespace;
        consider(namespaceIndex);
        // mark the dataType as visited *before* exploring its fields: a structure may refer to
        // itself (directly or through a cycle), and marking it afterwards would recurse forever
        _visitedDataType.add(dataType.toString());
        if (dataTypeNode.isStructure()) {
            const definition = dataTypeNode.getStructureDefinition();
            for (const field of definition.fields || []) {
                exploreDataTypeField(field);
            }
        }
    }

    function exploreExtensionObject(e: ExtensionObject) {
        assert(!(e instanceof Variant));
        const nodeId = e.schema.encodingDefaultXml || e.schema.dataTypeNodeId || e.schema.dataTypeNodeId;
        consider(nodeId.namespace);
        /* c8 ignore start */
        if (e.schema.dataTypeNodeId.isEmpty()) {
            warningLog("Cannot find dataTypeNodeId for ", e.schema.name);
        }
        /* c8 ignore stop */
        const d = addressSpace.findNode(e.schema.dataTypeNodeId) as UADataType | null;
        /* c8 ignore next */
        if (!d) return;
        exploreDataTypes(d);
    }

    function exploreDataValue(uaVariable: UAVariableImpl) {
        if (uaVariable.getBasicDataType() !== DataType.ExtensionObject) {
            return;
        }
        if (!uaVariable.$dataValue) return;
        const variant = uaVariable.$dataValue.value;
        if (!variant) return;
        const value: unknown = variant.value;
        if (!value) return;
        if (Array.isArray(value)) {
            (value as ExtensionObject[]).forEach(exploreExtensionObject);
        } else {
            exploreExtensionObject(value as ExtensionObject);
        }
    }
    for (const node of namespace_.nodeIterator()) {
        const isType = types.indexOf(node.nodeClass);
        const isInstance = instances.indexOf(node.nodeClass);
        if (isType !== -1) {
            nbTypes++;
            const superTypes = node.findReferencesAsObject("HasSubtype", false);
            if (superTypes.length === 0) {
                continue;
            }
            if (superTypes.length !== 1) {
                continue;
            }
            const superType = superTypes[0];
            if (superType.nodeId.namespace === 0) {
                continue;
            }
            const requiredModel = superType.nodeId.namespace;
            consider(requiredModel);
        } else if (isInstance !== -1) {
            if (node.nodeClass === NodeClass.Variable || node.nodeClass === NodeClass.VariableType) {
                const dataTypeNodeId = (node as UAVariable | UAVariableType).dataType;
                const dataTypeNode = addressSpace.findDataType(dataTypeNodeId);
                if (dataTypeNode) {
                    consider(dataTypeNode.nodeId.namespace);
                } else {
                    /* c8 ignore start */
                    if (dataTypeNodeId.value !== 0) {
                        warningLog("Warning: Cannot find dataType", dataTypeNodeId.toString());
                    }
                    /* c8 ignore stop */
                }
                const nodeV = node as UAVariableImpl;
                exploreDataValue(nodeV);
            }

            const typeDefinitions = node.findReferencesAsObject("HasTypeDefinition", true);
            if (typeDefinitions.length === 0) {
                continue;
            }
            if (typeDefinitions.length !== 1) {
                continue;
            }
            const typeDefinition = typeDefinitions[0];
            const requiredModel = typeDefinition.nodeId.namespace;
            consider(requiredModel);
        }
    }

    const result: RequiredModel = { requiredNamespaceIndexes: requiredNamespaceIndexes, nbTypes: nbTypes };
    if (cache) {
        cache.set(namespace.index, result);
    }
    return result;
}

/** @internal */
export function _recomputeRequiredModelsFromTypes2(namespace: INamespace, cache?: Map<number, RequiredModel>): RequiredModel {
    const addressSpace = namespace.addressSpace;

    const { requiredNamespaceIndexes } = _recomputeRequiredModelsFromTypes(namespace, cache);

    const set = new Set<number>(requiredNamespaceIndexes);
    const pass2: number[] = [];
    for (const r of requiredNamespaceIndexes) {
        if (r === 0) {
            pass2.push(0);
            continue;
        }
        const namespaces = _recomputeRequiredModelsFromTypes(addressSpace.getNamespace(r), cache);
        for (const nIndex of namespaces.requiredNamespaceIndexes) {
            if (!set.has(nIndex)) {
                set.add(nIndex);
                pass2.push(nIndex);
            }
        }
        pass2.push(r);
    }

    return { requiredNamespaceIndexes: pass2, nbTypes: 0 };
}

/** @internal */
export function _getCompleteRequiredModelsFromValuesAndReferences(
    namespace: INamespace,
    priorityList: number[],
    cache?: Map<number, RequiredModel>
): number[] {
    const namespace_ = namespace as NamespacePrivate;

    const thisPriority = priorityList[namespace.index];

    const requiredNamespaceIndexes = _recomputeRequiredModelsFromTypes2(namespace, cache).requiredNamespaceIndexes;
    const requiredModelsSet: Set<number> = new Set<number>([...requiredNamespaceIndexes]);

    const consider = (requiredModel: number) => {
        if (requiredModel !== namespace.index && !requiredModelsSet.has(requiredModel)) {
            requiredModelsSet.add(requiredModel);
            requiredNamespaceIndexes.push(requiredModel);
        }
    };

    // the exporter translates every NodeId a value holds (an Argument's DataType, a NodeId field of
    // a structure, a NodeId variable), so each of their namespaces is a dependency whatever its priority
    const exploreValue = (value: unknown): void => {
        if (value === null || value === undefined) return;
        if (value instanceof NodeId) {
            // an ExpandedNodeId naming a uri or a server has no index into this server's namespaces
            const { namespaceUri, serverIndex } = value as ExpandedNodeId;
            if (!namespaceUri && !serverIndex) consider(value.namespace);
        } else if (value instanceof QualifiedName) {
            // unlike the one of a NodeId, its index may be any number
            if (value.namespaceIndex < priorityList.length) consider(value.namespaceIndex);
        } else if (value instanceof DataValue) {
            exploreValue(value.value);
        } else if (value instanceof Variant) {
            exploreValue(value.value);
        } else if (Array.isArray(value)) {
            for (const element of value) exploreValue(element);
        } else if (value instanceof ExtensionObject) {
            // its TypeId is written too, and a held structure can come from a model nothing else needs
            consider(value.schema.encodingDefaultXml?.namespace ?? 0);
            for (const fieldValue of Object.values(value)) exploreValue(fieldValue);
        }
    };

    const addressSpace = namespace.addressSpace;
    const nonHierarchicalReferencesType = addressSpace.findReferenceType("NonHierarchicalReferences");

    //const maxIndex = Math.max(...requiredNamespaceIndexes);
    for (const node of namespace_.nodeIterator()) {
        if (node.nodeClass === NodeClass.Variable) {
            exploreValue((node as UAVariableImpl).$dataValue?.value);
        } else if (node.nodeClass === NodeClass.VariableType) {
            exploreValue((node as UAVariableTypeImpl).value);
        }
        // the exporter translates the RoleId of every RolePermission too: a role of a model the
        // namespace uses nothing else from is a dependency all the same
        for (const rolePermission of (<BaseNodeImpl>node).rolePermissions || []) {
            consider(rolePermission.roleId.namespace);
        }
        const references = (<BaseNodeImpl>node).allReferences();
        for (const reference of references) {
            // check referenceId
            // resolved here: a reference nobody has looked at since the load carries only the NodeId of its type
            const namespaceIndexOfReferenceType = ReferenceImpl.resolveReferenceType(addressSpace, reference)?.nodeId.namespace;
            if (namespaceIndexOfReferenceType !== 0 && namespaceIndexOfReferenceType !== namespace.index) {
                const refPriority = priorityList[namespaceIndexOfReferenceType];
                if (refPriority <= thisPriority) {
                    consider(namespaceIndexOfReferenceType);
                }
            }
            const namespaceIndexOfTargetNode = reference.nodeId.namespace;
            if (namespaceIndexOfTargetNode !== 0 && namespaceIndexOfTargetNode !== namespace.index) {
                const refPriority = priorityList[namespaceIndexOfTargetNode];
                if (refPriority <= thisPriority) {
                    consider(namespaceIndexOfTargetNode);
                } else {
                    const referenceType = ReferenceImpl.resolveReferenceType(addressSpace, reference);
                    if (referenceType) {
                        // For forward NonHierarchicalReferences (e.g. HasInterface),
                        // always include the target namespace as a dependency
                        // regardless of priority, since the current node owns
                        // this relationship.
                        if (
                            reference.isForward &&
                            nonHierarchicalReferencesType &&
                            referenceType.isSubtypeOf(nonHierarchicalReferencesType)
                        ) {
                            consider(namespaceIndexOfTargetNode);
                        }
                        // For inverse HierarchicalReferences (e.g. Organizes),
                        // always include the target namespace as a dependency
                        // regardless of priority, since the reference is
                        // stored on this node (organizedBy pattern).
                        const hierarchicalReferencesType = addressSpace.findReferenceType("HierarchicalReferences");
                        if (
                            !reference.isForward &&
                            hierarchicalReferencesType &&
                            referenceType.isSubtypeOf(hierarchicalReferencesType)
                        ) {
                            consider(namespaceIndexOfTargetNode);
                        }
                    }
                }
            }
        }
    }
    return requiredNamespaceIndexes;
}

/**
 *
 * @param namespace
 * @returns the order
 *
 *      ---
 *  ua, own , di  => 0 , 2,  1
 *
 *      ---
 *  ua, own , di , kitchen , own2,  adi  => 0 , 2,  3, 1
 *
 *                           ---
 *  ua, own , di , kitchen , own2,  adi  => 0 , 2,  3,  5, 1
 */
export function constructNamespacePriorityTable(addressSpace: IAddressSpace): { loadingOrder: number[]; priorityTable: number[] } {
    // - Namespace 0 will always be 0
    // - Namespace with requiredModels are considered to be companion specification,
    //   so RequireModel will be used to determine the order
    // - Namespaces with no requiredModel are more complicated:
    //
    //   we study ObjectType,ReferenceType, DataType and VariableType
    //   to find strong dependencies between namespace.
    //
    //   if the namespace doesn't define ObjectType,ReferenceType, DataType and VariableType
    //   it will be considered as instance namespaces and will added at the end
    //   in the same order as they appear,
    const namespaces = addressSpace.getNamespaceArray();

    const loadingOrder: number[] = [0];

    const map = new Map<number, { nbTypes: number; requiredNamespaceIndexes: number[]; namespace: INamespace }>();
    for (let i = 0; i < namespaces.length; i++) {
        const { nbTypes, requiredNamespaceIndexes } = _recomputeRequiredModelsFromTypes(namespaces[i], map);
        map.set(namespaces[i].index, { nbTypes, requiredNamespaceIndexes, namespace: namespaces[i] });
    }

    const visited = new Set<number>();
    visited.add(0);

    const h = (n: INamespace) => {
        if (visited.has(n.index)) {
            return;
        }
        visited.add(n.index);
        const data = map.get(n.index);
        if (!data) return;
        const { requiredNamespaceIndexes } = data;
        for (const r of requiredNamespaceIndexes || []) {
            h(namespaces[r]);
        }
        loadingOrder.push(n.index);
    };

    for (let i = 0; i < namespaces.length; i++) {
        const entry = map.get(i);
        if (entry?.nbTypes) {
            h(namespaces[i]);
        }
    }
    for (let i = 0; i < namespaces.length; i++) {
        const entry = map.get(i);
        if (!entry?.nbTypes) {
            h(namespaces[i]);
        }
    }

    const priorityTable: number[] = [];
    for (let i = 0; i < loadingOrder.length; i++) {
        const namespaceIndex = loadingOrder[i];
        assert(namespaceIndex !== -1);
        priorityTable[namespaceIndex] = i;
    }

    return { loadingOrder, priorityTable };
}

const _doDebug = false;
export function constructNamespaceDependency(namespace: INamespace, priorityTable?: number[]): INamespace[] {
    const addressSpace = namespace.addressSpace;
    priorityTable = priorityTable || constructNamespacePriorityTable(addressSpace).priorityTable;
    const requiredNamespaceIndexes = _getCompleteRequiredModelsFromValuesAndReferences(namespace, priorityTable);
    return [...requiredNamespaceIndexes.map((r) => addressSpace.getNamespace(r)), namespace];
}

/**
 * @private
 * @internal
 */
export function _constructNamespaceTranslationTable(dependency: INamespace[], exportedNamespace: INamespace): TranslationTable {
    const translationTable: TranslationTable = new Map();
    if (!dependency || dependency.length === 0) {
        translationTable.set(0, 0);
        return translationTable;
        // throw new Error("Cannot constructNamespaceTranslationTable on empty dependency");
    }
    assert(dependency[0].namespaceUri === "http://opcfoundation.org/UA/");

    let counter = 0;
    translationTable.set(dependency[0].index, counter++);
    //
    // the exported namespace goes next, at 1 -- unless it *is* the UA namespace, which the line
    // above has already placed at 0. Overwriting it there sent every ns0 id to ns=1, an index the
    // <NamespaceUris> of such a document never declares, which is why exporting the UA namespace
    // used to produce a document that could not be loaded back
    if (exportedNamespace && !translationTable.has(exportedNamespace.index)) {
        translationTable.set(exportedNamespace.index, counter++);
    }
    for (let i = 1; i < dependency.length; i++) {
        const dep = dependency[i];
        if (exportedNamespace && exportedNamespace === dep) {
            continue;
        }
        translationTable.set(dep.index, counter++);
    }
    return translationTable;
}

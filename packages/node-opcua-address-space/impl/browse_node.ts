/**
 * @module node-opcua-address-space
 *
 * BaseNodeImpl methods moved out of the class as `this:`-typed functions, so the class file
 * keeps only what is genuinely about the node itself. Delegates in the class call these.
 */

import { isDeepStrictEqual as isEqual } from "node:util";
import type {
    BaseNode,
    BrowseDescriptionOptions2,
    ISessionContext,
    UAMethod,
    UAObject,
    UAReference,
    UAReferenceType,
    UAVariable,
    UAVariableType
} from "node-opcua-address-space-base";
import { assert } from "node-opcua-assert";
import { BrowseDirection, NodeClass, QualifiedName, type QualifiedNameLike } from "node-opcua-data-model";
import { NodeId, sameNodeId } from "node-opcua-nodeid";
import type { ReferenceDescription } from "node-opcua-service-browse";
import type { RelativePathElement } from "node-opcua-types";
import { dumpReferenceDescriptions, dumpReferences } from "../api/helpers/dump_tools.js";
import {
    _asObject,
    _filter_by_context,
    _filter_by_direction,
    _filter_by_nodeClass,
    _filter_by_referenceType,
    _filter_by_userFilter,
    _is_valid_BrowseDirection,
    _select_by_browse_name,
    BaseNodeImpl,
    debugLog,
    doDebug,
    errorLog,
    HasComponentReferenceType,
    HasEventSourceReferenceType,
    HasNotifierReferenceType,
    HasPropertyReferenceType,
    normalize_referenceTypeId,
    OrganizesReferenceType,
    referenceScanMemoThreshold,
    resolveReferenceNode,
    resolveReferenceType,
    resolveScannedReferences,
    warningLog,
    wellKnownReferenceTypes
} from "./base_node_impl.js";
import {
    _constructReferenceDescription,
    _get_HierarchicalReference,
    BaseNode_getCache,
    BaseNode_getPrivate,
    type ReferenceScanMemo
} from "./base_node_private.js";
import { ReferenceImpl } from "./reference_impl.js";
import type { ReferenceIndex } from "./reference_index.js";
import { referenceTypeVersion } from "./reference_type_version.js";

export function findReferencesEx(
    this: BaseNodeImpl,
    referenceType: string | NodeId | UAReferenceType,
    browseDirection?: BrowseDirection
): UAReference[] {
    browseDirection = browseDirection !== undefined ? browseDirection : BrowseDirection.Forward;
    assert(_is_valid_BrowseDirection(browseDirection));
    assert(browseDirection !== BrowseDirection.Both);

    const referenceTypeNode = coerceReferenceType.call(this, referenceType);

    if (!referenceTypeNode) {
        // note: when loading nodeset2.xml files, reference type may not exit yet
        // throw new Error("expecting valid reference name " + strReference);
        return [];
    }

    const isForward = browseDirection === BrowseDirection.Forward;
    const _private = BaseNode_getPrivate(this);

    // Memoized per reference type and direction, on the nodes where a scan is worth remembering:
    // a scan touches every reference of the node and runs checkHasSubtype on each, and the same
    // question is asked over and over (every child lookup, every browse) of folders, types and
    // the Server object. A leaf variable holds three references; scanning them costs less than
    // the map would, and a model with a hundred thousand of them cannot afford one map each.
    // The memo goes with the rest of _cache whenever a reference is added or removed, and when
    // a reference type was created since it was built.
    const memoize = _private._referenceIdx.size + _private._back_referenceIdx.size > referenceScanMemoThreshold;
    let entry: ReferenceScanMemo | undefined;
    const slot = isForward ? 0 : 1;
    if (memoize) {
        const _cache = BaseNode_getCache(this);
        if (_cache._refExVersion !== referenceTypeVersion.count) {
            _cache._refEx = undefined;
            _cache._refExVersion = referenceTypeVersion.count;
        }
        if (!_cache._refEx) {
            _cache._refEx = new Map();
        }
        entry = _cache._refEx.get(referenceTypeNode);
        if (!entry) {
            entry = [undefined, undefined, false, false];
            _cache._refEx.set(referenceTypeNode, entry);
        }
        const memoized = entry[slot];
        if (memoized) {
            if (entry[slot + 2]) {
                // a reference was scanned before its target existed: the same answer as a
                // fresh scan, which resolves every target it can
                entry[slot + 2] = resolveScannedReferences(this.addressSpace, memoized);
            }
            return memoized;
        }
    }

    const results: UAReference[] = [];
    const addressSpace = this.addressSpace;
    let unresolved = false;
    const process = (referenceIdx: ReferenceIndex) => {
        for (const ref of referenceIdx.values()) {
            if (ref.isForward === isForward && referenceTypeNode.checkHasSubtype(ref.referenceType)) {
                // callers read ref.node: resolved here, once per reference, for the references a
                // load left unresolved (the end-of-load sweep no longer visits every one)
                if (!(ref as ReferenceImpl).node && !resolveReferenceNode(addressSpace, ref)) {
                    unresolved = true;
                }
                results.push(ref);
            }
        }
    };
    process(_private._referenceIdx);
    process(_private._back_referenceIdx);
    if (entry) {
        // the array is handed out again on every hit: frozen, so that a caller changing it
        // fails loudly rather than changing what every later caller sees
        entry[slot] = Object.freeze(results) as UAReference[];
        entry[slot + 2] = unresolved;
    }
    return results;
}

export function findReferences_no_cache(this: BaseNodeImpl, referenceTypeNode: UAReferenceType, isForward = true): UAReference[] {
    const _private = BaseNode_getPrivate(this);
    const result: UAReference[] = [];
    const addressSpace = this.addressSpace;
    const keep = (ref: UAReference) => {
        if (ref.isForward === isForward && sameNodeId(ref.referenceType, referenceTypeNode.nodeId)) {
            if (!(ref as ReferenceImpl).node) {
                resolveReferenceNode(addressSpace, ref);
            }
            result.push(ref);
        }
    };
    for (const ref of _private._referenceIdx.values()) {
        keep(ref);
    }
    for (const ref of _private._back_referenceIdx.values()) {
        keep(ref);
    }
    return result;
}

export function findReferences(
    this: BaseNodeImpl,
    referenceType: string | NodeId | UAReferenceType,
    isForward = true
): UAReference[] {
    const referenceTypeNode = coerceReferenceType.call(this, referenceType);
    if (!referenceTypeNode) {
        // note: when loading nodeset2.xml files, reference type may not exit yet
        // throw new Error("expecting valid reference name " + strReference);
        return [];
    }
    // the memo is for the nodes a scan is worth remembering on (see findReferencesEx): on a
    // leaf node, scanning three references costs less than the memo would, and the memo
    // (a cache object, a Map, a key string and a result array per question) was the single
    // largest part of what a node weighed: every node is asked its type definition once
    const _private = BaseNode_getPrivate(this);
    if (_private._referenceIdx.size + _private._back_referenceIdx.size <= referenceScanMemoThreshold) {
        return this.findReferences_no_cache(referenceTypeNode, isForward);
    }
    const _cache = BaseNode_getCache(this);
    _cache._ref = _cache._ref || new Map();

    const hash = `r|${referenceTypeNode.nodeId.toString()}|${isForward ? "f" : "b"}`;

    if (_cache._ref.has(hash)) {
        return _cache._ref.get(hash) || [];
    }
    /* c8 ignore start */
    if (doDebug && !this.addressSpace.findReferenceType(referenceTypeNode.nodeId)) {
        throw new Error(`expecting valid reference name ${referenceType}`);
    }
    /* c8 ignore stop */
    const result = Object.freeze(this.findReferences_no_cache(referenceTypeNode, isForward)) as UAReference[];
    _cache._ref.set(hash, result);
    return result;
}

export function findReference(
    this: BaseNodeImpl,
    strReference: string | NodeId | UAReferenceType,
    isForward?: boolean
): UAReference | null {
    const refs = this.findReferences(strReference, isForward);
    if (refs.length !== 1 && refs.length !== 0) {
        throw new Error("findReference: expecting only one or zero element here");
    }
    return refs[0] || null;
}

export function findReferencesExAsObject(
    this: BaseNodeImpl,
    referenceType: string | NodeId | UAReferenceType,
    browseDirection?: BrowseDirection
): BaseNode[] {
    const references = this.findReferencesEx(referenceType, browseDirection);
    return _asObject<BaseNode>(references, this.addressSpace);
}

export function findReferencesAsObject(
    this: BaseNodeImpl,
    referenceType: string | NodeId | UAReferenceType,
    isForward?: boolean
): BaseNode[] {
    const references = this.findReferences(referenceType, isForward);
    return _asObject<BaseNode>(references, this.addressSpace);
}

/**
 * return an array with the Aggregates of this object.
 */
export function getAggregates(this: BaseNodeImpl): BaseNode[] {
    return this.findReferencesExAsObject("Aggregates", BrowseDirection.Forward);
}

/**
 * return an array with the components of this object.
 */
export function getComponents(this: BaseNodeImpl): BaseNode[] {
    return this.findReferencesExAsObject("HasComponent", BrowseDirection.Forward);
}

/**
 *  return a array with the properties of this object.
 */
export function getProperties(this: BaseNodeImpl): BaseNode[] {
    return this.findReferencesExAsObject("HasProperty", BrowseDirection.Forward);
}

export function getChildren(this: BaseNodeImpl): BaseNode[] {
    // return this.findReferencesExAsObject(BaseNodeImpl._hasChild, BrowseDirection.Forward);
    const _cache = BaseNode_getCache(this);
    if (!_cache._children) {
        _cache._children = this.findReferencesExAsObject(BaseNodeImpl._hasChild, BrowseDirection.Forward);
    }
    return _cache._children;
}

/**
 * return a array with the notifiers of this object.
 * only reference of exact type HasNotifier are returned.
 */
export function getNotifiers(this: BaseNodeImpl): BaseNode[] {
    return this.findReferencesAsObject(HasNotifierReferenceType, true);
}

/**
 * return a array with the event source of this object.
 *  only reference of exact type HasEventSource are returned.
 */
export function getEventSources(this: BaseNodeImpl): BaseNode[] {
    return this.findReferencesAsObject(HasEventSourceReferenceType, true);
}

/**
 * return a array of the objects for which this node is an EventSource
 */
export function getEventSourceOfs(this: BaseNodeImpl): BaseNode[] {
    return this.findReferencesAsObject(HasEventSourceReferenceType, false);
}

/**
 * the children of this node named `browseName` reached through a reference of type
 * `referenceType` or a subtype of it, read from the child index rather than by scanning the
 * references of the node again
 */
export function _selectChildren(
    this: BaseNodeImpl,
    browseName: QualifiedNameLike,
    namespaceIndex: number | undefined,
    referenceType: NodeId
): BaseNode[] {
    const references = _select_by_browse_name(_get_HierarchicalReference(this), browseName, namespaceIndex);
    if (references.length === 0) {
        return [];
    }
    const referenceTypeNode = this.addressSpace.findReferenceType(referenceType);
    if (!referenceTypeNode) {
        return [];
    }
    const selected: BaseNode[] = [];
    for (const reference of references) {
        if (referenceTypeNode.checkHasSubtype(reference.referenceType)) {
            const node = ReferenceImpl.resolveReferenceNode(this.addressSpace, reference);
            if (node) {
                selected.push(node);
            }
        }
    }
    if (selected.length > 1 && typeof browseName === "string" && (namespaceIndex === null || namespaceIndex === undefined)) {
        warningLog("Multiple children exist with name ", browseName, " please specify a namespace index");
    }
    return selected;
}

export function getComponentByName(
    this: BaseNodeImpl,
    browseName: QualifiedNameLike,
    namespaceIndex?: number
): UAVariable | UAObject | null {
    const select = _selectChildren.call(this, browseName, namespaceIndex, HasComponentReferenceType);
    assert(select.length <= 1, "BaseNode#getComponentByName found duplicated reference");
    if (select.length === 1) {
        const component = select[0];
        if (component.nodeClass === NodeClass.Method) {
            warningLog("please use getMethodByName to retrieve a method");
            return null;
        }
        assert(component.nodeClass === NodeClass.Variable || component.nodeClass === NodeClass.Object);
        return component as unknown as UAVariable | UAObject;
    } else {
        return null;
    }
}

export function getPropertyByName(this: BaseNodeImpl, browseName: QualifiedNameLike, namespaceIndex?: number): UAVariable | null {
    const select = _selectChildren.call(this, browseName, namespaceIndex, HasPropertyReferenceType);
    assert(select.length <= 1, "BaseNode#getPropertyByName found duplicated reference");
    if (select.length === 1 && select[0].nodeClass !== NodeClass.Variable) {
        throw new Error("Expecting a property to be of nodeClass==NodeClass.Variable");
    }
    return select.length === 1 ? (select[0] as unknown as UAVariable) : null;
}

export function getFolderElementByName(
    this: BaseNodeImpl,
    browseName: QualifiedNameLike,
    namespaceIndex?: number
): BaseNode | null {
    const select = _selectChildren.call(this, browseName, namespaceIndex, OrganizesReferenceType);
    return select.length === 1 ? select[0] : null;
}

/**
 * returns the list of nodes that this folder object organizes
 */
export function getFolderElements(this: BaseNodeImpl): BaseNodeImpl[] {
    return this.findReferencesExAsObject("Organizes", BrowseDirection.Forward) as BaseNodeImpl[];
}

/**
 * returns the list of methods that this object provides
 * @return an array with Method objects.
 *
 *
 * Note: internally, methods are special types of components
 */
export function getMethods(this: BaseNodeImpl): UAMethod[] {
    const components = this.getComponents();
    return components.filter((obj) => obj.nodeClass === NodeClass.Method) as UAMethod[];
}

/**
 * returns the method exposed by this object and with the given nodeId
 */
export function getMethodById(this: BaseNodeImpl, nodeId: NodeId): UAMethod | null {
    const methods = this.getMethods();
    const found = methods.find((m: UAMethod) => m.nodeId.toString() === nodeId.toString());
    return found || null;
}

export function getMethodByName(this: BaseNodeImpl, methodName: QualifiedNameLike, namespaceIndex?: number): UAMethod | null {
    // methods are components of a special node class
    const select = _selectChildren
        .call(this, methodName, namespaceIndex, HasComponentReferenceType)
        .filter((node) => node.nodeClass === NodeClass.Method);
    assert(select.length <= 1, "BaseNode#getMethodByName found duplicated reference");
    return select.length === 1 ? (select[0] as UAMethod) : null;
}

/**
 *
 * @param relativePathElement
 * @param isLast
 * @return {NodeId[]}
 */
export function browseNodeByTargetName(this: BaseNodeImpl, relativePathElement: RelativePathElement, isLast: boolean): NodeId[] {
    relativePathElement.targetName = relativePathElement.targetName || new QualifiedName({});
    // part 4.0 v1.03 $7.26 RelativePath
    // The BrowseName of the target node.
    // The final element may have an empty targetName. In this situation all targets of the references identified by
    // the referenceTypeId are the targets of the RelativePath.
    // The targetName shall be specified for all other elements.
    // The current path cannot be followed any further if no targets with the specified BrowseName exist.
    assert(relativePathElement.targetName instanceof QualifiedName);
    assert(relativePathElement.targetName.namespaceIndex >= 0);
    assert((relativePathElement.targetName.name?.length || 0) > 0);

    // The type of reference to follow from the current node.
    // The current path cannot be followed any further if the referenceTypeId is not available on the Node instance.
    // If not specified then all References are included and the parameter includeSubtypes is ignored.
    assert(Object.hasOwn(relativePathElement, "referenceTypeId"));

    // Indicates whether the inverse Reference should be followed.
    // The inverse reference is followed if this value is TRUE.
    assert(Object.hasOwn(relativePathElement, "isInverse"));

    // Indicates whether subtypes of the ReferenceType should be followed.
    // Subtypes are included if this value is TRUE.
    assert(Object.hasOwn(relativePathElement, "includeSubtypes"));

    // A forward step naming its target through a hierarchical reference type, the shape of
    // almost every TranslateBrowsePath element, is a lookup in the child index rather than a
    // scan of every reference of the node; the filter below still applies to what it finds.
    const references = _hierarchicalStepCandidates.call(this, relativePathElement) ?? this.allReferences();

    const _check_reference = (reference: UAReference) => {
        if (relativePathElement.referenceTypeId.isEmpty()) {
            return true;
        }
        assert(relativePathElement.referenceTypeId instanceof NodeId);
        if ((relativePathElement.isInverse && reference.isForward) || (!relativePathElement.isInverse && !reference.isForward)) {
            return false;
        }
        assert(Object.hasOwn(reference, "isForward"));
        const referenceType = resolveReferenceType(this.addressSpace, reference);
        const referenceTypeId = referenceType.nodeId;

        if (sameNodeId(relativePathElement.referenceTypeId, referenceTypeId)) {
            return true;
        }
        if (relativePathElement.includeSubtypes) {
            const baseType = this.addressSpace.findReferenceType(relativePathElement.referenceTypeId);
            if (baseType && referenceType.isSubtypeOf(baseType)) {
                return true;
            }
        }
        return false;
    };

    const nodeIdsMap: Record<string, BaseNode> = {};
    let nodeIds: NodeId[] = [];

    for (const reference of references) {
        if (!_check_reference(reference)) {
            continue;
        }

        const obj = resolveReferenceNode(this.addressSpace, reference);

        /* c8 ignore start */
        if (!obj) {
            throw new Error(` cannot find node with id ${reference.nodeId.toString()}`);
        }
        /* c8 ignore stop */

        if (isEqual(obj.browseName, relativePathElement.targetName)) {
            // compare QualifiedName

            const key = obj.nodeId.toString();
            if (!Object.hasOwn(nodeIdsMap, key)) {
                nodeIds.push(obj.nodeId);
                nodeIdsMap[key] = obj;
            }
        }
    }

    if (nodeIds.length === 0 && (this.nodeClass === NodeClass.ObjectType || this.nodeClass === NodeClass.VariableType)) {
        const nodeType = this as unknown as UAVariableType;

        if (nodeType.subtypeOf) {
            // browsing also InstanceDeclarations included in base type
            const baseType = this.addressSpace.findNode(nodeType.subtypeOf) as BaseNode;
            const n = (baseType as BaseNodeImpl).browseNodeByTargetName(relativePathElement, isLast);
            nodeIds = ([] as NodeId[]).concat(nodeIds, n);
        }
    }
    return nodeIds;
}

/**
 * the references of this node that can answer a relative path element, taken from the child
 * index, or null when the element is one the index cannot answer (an inverse step, an
 * unspecified or non-hierarchical reference type, no target name)
 */
export function _hierarchicalStepCandidates(this: BaseNodeImpl, relativePathElement: RelativePathElement): UAReference[] | null {
    const targetName = relativePathElement.targetName;
    if (relativePathElement.isInverse || !targetName?.name || relativePathElement.referenceTypeId.isEmpty()) {
        return null;
    }
    const wellKnown = wellKnownReferenceTypes(this.addressSpace);
    const referenceType = this.addressSpace.findReferenceType(relativePathElement.referenceTypeId);
    if (!wellKnown || !referenceType) {
        return null;
    }
    if (referenceType !== wellKnown.hierarchicalReferences && !referenceType.isSubtypeOf(wellKnown.hierarchicalReferences)) {
        return null;
    }
    return _select_by_browse_name(_get_HierarchicalReference(this), targetName, targetName.namespaceIndex);
}

/**
 * browse the node to extract information requested in browseDescription
 * and returns an array with reference descriptions
 *
 *
 *
 */
export function browseNode(
    this: BaseNodeImpl,
    browseDescription: BrowseDescriptionOptions2,
    context?: ISessionContext
): ReferenceDescription[] {
    assert(Number.isFinite(browseDescription.nodeClassMask));

    const do_debug = false;

    const _private = BaseNode_getPrivate(this);

    const addressSpace = this.addressSpace;

    const referenceTypeId = normalize_referenceTypeId(addressSpace, browseDescription.referenceTypeId);
    assert(referenceTypeId instanceof NodeId);

    const browseDirection =
        browseDescription.browseDirection !== undefined ? browseDescription.browseDirection : BrowseDirection.Both;

    // get all possible references
    let references = this.allReferences();

    /* c8 ignore start */
    if (do_debug) {
        /* c8 ignore next */
        doDebug && debugLog("all references :", this.nodeId.toString(), this.browseName.toString());
        dumpReferences(addressSpace, [..._private._referenceIdx.values()]);
    }
    /* c8 ignore stop */

    // filter out references not matching referenceType
    references = _filter_by_referenceType.call(this, browseDescription, references, referenceTypeId);

    references = _filter_by_direction(references, browseDirection);

    references = _filter_by_nodeClass.call(this, references, browseDescription.nodeClassMask);

    references = _filter_by_userFilter.call(this, references, context);

    if (context) {
        references = _filter_by_context(this, references, context);
    }
    const referenceDescriptions = _constructReferenceDescription(addressSpace, references, browseDescription.resultMask);

    /* c8 ignore start */
    if (do_debug) {
        dumpReferenceDescriptions(this.addressSpace, referenceDescriptions);
    }
    /* c8 ignore stop */

    return referenceDescriptions;
}

export function allReferences(this: BaseNodeImpl): UAReference[] {
    const _private = BaseNode_getPrivate(this);
    const references = [..._private._referenceIdx.values(), ..._private._back_referenceIdx.values()];
    const addressSpace = this.addressSpace;
    for (const ref of references) {
        if (!(ref as ReferenceImpl).node) {
            resolveReferenceNode(addressSpace, ref);
        }
    }
    return references;
}

export function findHierarchicalReferences(this: BaseNodeImpl): UAReference[] {
    return this.findReferencesEx("HierarchicalReferences", BrowseDirection.Forward);
}

export function getChildByName(this: BaseNodeImpl, browseName: QualifiedNameLike, namespaceIndex?: number): BaseNode | null {
    var childrenMap = _get_HierarchicalReference(this);
    const select = _select_by_browse_name(childrenMap, browseName, namespaceIndex);
    if (select.length === 0) {
        return null;
    }
    const ref = select[0];
    const r = this.addressSpace.findReferenceType(ref.referenceType);
    if (!r) return null;
    const hasChild = this.addressSpace.findReferenceType("HasChild");
    if (!hasChild) {
        return null; // too early, bmy be namespace 0 is still loading
    }
    if (r.isSubtypeOf(hasChild)) {
        return ref.node || null;
    }
    return null;
}

export function coerceReferenceType(this: BaseNodeImpl, referenceType: string | NodeId | UAReferenceType): UAReferenceType | null {
    let result: UAReferenceType | null = null;
    if (typeof referenceType === "string") {
        result = this.addressSpace.findReferenceType(referenceType);
        /* c8 ignore start */
        if (!result) {
            errorLog("referenceType ", referenceType, " cannot be found");
            throw new Error(`Cannot coerce reference with name ${referenceType}`);
        }
        /* c8 ignore stop */
    } else if (referenceType instanceof NodeId) {
        result = this.addressSpace.findNode(referenceType) as UAReferenceType;
        if (!result) {
            return null;
        }
    } else {
        result = referenceType;
    }
    assert(result, "reference must exists");
    assert(result.nodeClass === NodeClass.ReferenceType);
    return result as UAReferenceType;
}

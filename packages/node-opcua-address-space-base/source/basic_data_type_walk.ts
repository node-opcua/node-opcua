/**
 * @module node-opcua-address-space-base
 *
 * The built-in type a DataType stands for: climb HasSubtype until a built-in type of namespace 0.
 * Written once, over any handle a node has (a node object, a node index), so that every address
 * space answers with the same rule.
 */
import { DataType } from "node-opcua-variant";

/** what the DataType resolves to for a write: a built-in type, or one of these */
export enum ResolvedType {
    /** any value (BaseDataType) */
    Any = -1,
    /** any numeric value of a subtype (Number, Integer, UInteger) */
    AbstractNumber = -2,
    /** an extension object of a subtype of Structure */
    Structure = -3,
    /** nothing resolved: the DataType is unknown to the store */
    Unknown = -4
}

export type ResolvedDataType = DataType | ResolvedType;

/** what the walk needs to know of a node, whatever the node handle is */
export interface DataTypeHierarchy<TNode> {
    /** the namespace-0 NUMERIC identifier of the node, undefined for anything else */
    standardId(node: TNode): number | undefined;
    /** the HasSubtype parent of the node, undefined at the root */
    parentOf(node: TNode): TNode | undefined;
}

const STRUCTURE = 22;
const BASE_DATA_TYPE = 24;
const NUMBER = 26;
const INTEGER = 27;
const UINTEGER = 28;
const ENUMERATION = 29;

/** the built-in type a DataType node stands for, or a ResolvedType marker */
export function walkBasicDataType<TNode>(
    node: TNode | undefined,
    hierarchy: DataTypeHierarchy<TNode>,
    maxDepth = 64
): ResolvedDataType {
    let current = node;
    for (let depth = 0; depth <= maxDepth; depth++) {
        if (current === undefined) return ResolvedType.Unknown;
        const id = hierarchy.standardId(current);
        if (id !== undefined) {
            if (id === ENUMERATION) return DataType.Int32;
            if (id === BASE_DATA_TYPE) return ResolvedType.Any;
            if (id === NUMBER || id === INTEGER || id === UINTEGER) return ResolvedType.AbstractNumber;
            if (id === STRUCTURE) return ResolvedType.Structure;
            if (id > 0 && id <= 25) return id as DataType;
        }
        current = hierarchy.parentOf(current);
    }
    return ResolvedType.Unknown;
}

/**
 * The Variant type a Variable of that DataType holds: ExtensionObject for a structure, Variant for any
 * or an abstract number, the built-in type otherwise.
 *
 * It does not decide what Unknown means, and answers undefined: each caller decides, because the two
 * address spaces answer it differently (one gives Null, the other refuses).
 */
export function projectToBasicDataType(resolved: ResolvedDataType): DataType | undefined {
    switch (resolved) {
        case ResolvedType.Structure:
            return DataType.ExtensionObject;
        case ResolvedType.Any:
        case ResolvedType.AbstractNumber:
            return DataType.Variant;
        case ResolvedType.Unknown:
            return undefined;
        default:
            return resolved >= 0 ? (resolved as DataType) : undefined;
    }
}

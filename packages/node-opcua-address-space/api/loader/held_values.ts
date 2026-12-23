/**
 * @module node-opcua-address-space
 *
 * What the value of a record holds, at any depth: a Variant and a DataValue hold a value of their
 * own, so a structure waiting as XML, or an id of the document, may sit several levels down.
 */
import { DataValue, type DataValueOptions } from "node-opcua-data-value";
import { make_warningLog } from "node-opcua-debug";
import type { ExtensionObject } from "node-opcua-extension-object";
import { DataType, Variant, VariantArrayType, type VariantOptions } from "node-opcua-variant";
import { XmlExtensionObjectFragment } from "./nodeset_record.js";

const warningLog = make_warningLog("held_values");

/** how many levels the values of a document may nest: the same limit as the binary decoder (BinaryStream.maxNestingLevel) */
export const MAX_NESTED_VALUES = 128;

/** the options with every element of the value replaced; arrays keep their shape */
function mapElements(options: VariantOptions, map: (element: unknown) => unknown): VariantOptions {
    const { value, arrayType } = options;
    if (value === null || value === undefined) return { ...options };
    const isArray = Array.isArray(value) && arrayType !== VariantArrayType.Scalar;
    const mapOrNull = (element: unknown) => (element === null || element === undefined ? element : map(element));
    return { ...options, value: isArray ? value.map(mapOrNull) : map(value) };
}

/**
 * the options with every element that is neither a Variant nor a DataValue replaced by what `leaf`
 * gives for it; `depth` counts the levels around the Variant that holds the element
 */
export function mapHeldValues(
    options: VariantOptions,
    leaf: (dataType: DataType, element: unknown, depth: number) => unknown,
    depth = 0
): VariantOptions {
    const dataType = options.dataType as DataType;
    switch (dataType) {
        case DataType.Variant:
            return mapElements(options, (e) => mapHeldValues(e as VariantOptions, leaf, depth + 1));
        case DataType.DataValue:
            return mapElements(options, (e) => {
                const dataValue = e as DataValueOptions;
                return { ...dataValue, value: dataValue.value && mapHeldValues(dataValue.value, leaf, depth + 1) };
            });
        case DataType.NodeId:
        case DataType.ExpandedNodeId:
        case DataType.QualifiedName:
        case DataType.ExtensionObject:
            return mapElements(options, (e) => leaf(dataType, e, depth));
        default:
            return options;
    }
}

/** a record holds options at every level; a Variant takes objects, and does not coerce its elements */
export function instantiateHeldValues(options: VariantOptions): VariantOptions {
    switch (options.dataType) {
        case DataType.Variant:
            return mapElements(options, (e) => new Variant(instantiateHeldValues(e as VariantOptions)));
        case DataType.DataValue:
            return mapElements(options, (e) => {
                const dataValue = e as DataValueOptions;
                return new DataValue({ ...dataValue, value: dataValue.value && instantiateHeldValues(dataValue.value) });
            });
        default:
            return options;
    }
}

/** true when a value holds, at any depth, a structure still waiting as XML */
export function holdsXmlFragment(options: VariantOptions): boolean {
    let found = false;
    mapHeldValues(options, (_dataType, element) => {
        found = found || element instanceof XmlExtensionObjectFragment;
        return element;
    });
    return found;
}

/** the value with the structures it holds as XML decoded; one that cannot be is reported and left null */
export function decodeHeldStructures(
    options: VariantOptions,
    decode: (fragment: XmlExtensionObjectFragment, depth: number) => ExtensionObject | null,
    depth = 0
): VariantOptions {
    const decoded = mapHeldValues(
        options,
        (_dataType, element, elementDepth) => {
            if (!(element instanceof XmlExtensionObjectFragment)) return element;
            try {
                return decode(element, elementDepth);
            } catch (err) {
                warningLog(`cannot decode the extension object ${element.typeId.toString()}: ${(err as Error).message}`);
                return null;
            }
        },
        depth
    );
    return instantiateHeldValues(decoded);
}

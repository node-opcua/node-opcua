import type { IAddressSpace, INamespace, UADataType } from "node-opcua-address-space-base";
import { assert } from "node-opcua-assert";
import { type INodeId, NodeId, NodeIdType } from "node-opcua-nodeid";
import { EnumDefinition, StructureDefinition } from "node-opcua-types";
import XMLWriter from "xml-writer";
import type { Namespace } from "../../api/namespace.js";
import type { XmlWriter } from "../../api/xml_writer.js";
import type { AddressSpacePrivate } from "../address_space_private.js";
import type { NamespacePrivate } from "../namespace_private.js";
import { constructNamespaceDependency } from "./construct_namespace_dependency.js";

function dumpEnumeratedType(xw: XmlWriter, e: EnumDefinition, name: string): void {
    xw.startElement("opc:EnumeratedType");
    xw.writeAttribute("Name", name);
    xw.writeAttribute("LengthInBits", "32");
    for (const f of e.fields || []) {
        xw.startElement("opc:EnumeratedValue");
        xw.writeAttribute("Name", f.name || "");
        assert(f.value[0] === 0, "unsupported 64 bit value !");
        xw.writeAttribute("Value", f.value[1].toString());
        xw.endElement();
    }
    xw.endElement();
}
function buildXmlName(addressSpace: AddressSpacePrivate, map: Map<number, string>, nodeId: NodeId): string {
    if (NodeId.sameNodeId(nodeId, NodeId.nullNodeId)) {
        return "ua:ExtensionObject";
    }
    const node = addressSpace.findNode(nodeId);
    /* c8 ignore start */
    if (!node) {
        throw new Error(`Cannot find Node for${nodeId?.toString()}`);
    }
    /* c8 ignore stop */
    const typeName = node.browseName.name || "";

    const n = node.nodeId as INodeId;
    const prefix =
        n.identifierType === NodeIdType.NUMERIC && n.namespace === 0
            ? n.value <= 15
                ? "opc"
                : "ua"
            : map.get(node.nodeId.namespace);
    return `${prefix}:${typeName === "Structure" && prefix === "ua" ? "ExtensionObject" : typeName}`;
}

function dumpDataTypeStructure(
    xw: XmlWriter,
    addressSpace: IAddressSpace,
    map: Map<number, string>,
    structureDefinition: StructureDefinition,
    structureDefinitionBase: StructureDefinition | undefined | null,
    name: string,
    doc?: string
): void {
    xw.startElement("opc:StructuredType");
    xw.writeAttribute("Name", name);
    xw.writeAttribute("BaseType", buildXmlName(addressSpace as AddressSpacePrivate, map, structureDefinition.baseDataType));

    if (doc) {
        xw.startElement("opc:Documentation");
        xw.text(doc);
        xw.endElement();
    }

    const fields = structureDefinition.fields || [];
    // get base class
    const nbFieldsInBase = structureDefinitionBase ? structureDefinitionBase.fields?.length || 0 : 0;

    let optionalsCount = 0;
    for (let index = nbFieldsInBase; index < fields.length; index++) {
        const f = fields[index];
        if (f.isOptional) {
            xw.startElement("opc:Field");
            xw.writeAttribute("Name", `${f.name}Specified`);
            xw.writeAttribute("TypeName", "opc:Bit");
            xw.endElement();
            optionalsCount++;
        }
    }

    /* c8 ignore start */
    if (optionalsCount >= 32) {
        throw new Error("Too many optionals fields");
    }
    /* c8 ignore stop */

    if (optionalsCount) {
        /*
                const padding = optionalsCount <= 8
                    ? (8 - optionalsCount)
                    : (optionalsCount <= 16)
                        ? (16 - optionalsCount)
                        : (32 - optionalsCount)
                    ;
        */
        const padding = 32 - optionalsCount;
        if (padding !== 0) {
            xw.startElement("opc:Field");
            xw.writeAttribute("Name", "Reserved1");
            xw.writeAttribute("TypeName", "opc:Bit");
            xw.writeAttribute("Length", padding.toString());
            xw.endElement();
        }
    }
    for (let index = nbFieldsInBase; index < fields.length; index++) {
        const f = fields[index];

        const isArray = f.valueRank > 0 && f.arrayDimensions?.length;

        if (isArray) {
            xw.startElement("opc:Field");
            xw.writeAttribute("Name", `NoOf${f.name || ""}`);
            xw.writeAttribute("TypeName", "opc:Int32");
            if (f.isOptional) {
                xw.writeAttribute("SwitchField", `${f.name}Specified`);
            }
            xw.endElement();
        }

        xw.startElement("opc:Field");
        xw.writeAttribute("Name", f.name || "");

        const typeName = buildXmlName(addressSpace as AddressSpacePrivate, map, f.dataType);
        xw.writeAttribute("TypeName", typeName);
        if (isArray) {
            xw.writeAttribute("LengthField", `NoOf${f.name || ""}`);
        }
        if (f.isOptional) {
            xw.writeAttribute("SwitchField", `${f.name || ""}Specified`);
        }
        xw.endElement();
    }
    xw.endElement();
}

/**
 * whether the 1.03 dictionary describes `dataType`: it lists Structures and Enumerations only. A
 * basic type's subtype (OPC 30010 AutoID's CodeTypeDataType, a String) has no definition at all,
 * and a bit-mask OptionSet's lists bits, not values: asking for them threw.
 *
 * The abstract root `Structure` is left out, as in the standard dictionary: its supertype
 * BaseDataType has no definition to compare its fields with.
 */
function isDescribedInBSD(dataType: UADataType): boolean {
    if (dataType.isStructure()) {
        // every Structure but the root has a Structure as supertype
        return !!dataType.subtypeOfObj?.isStructure();
    }
    const isOptionSet = !!(dataType as UADataType & { isOptionSetDataType?: boolean }).isOptionSetDataType;
    return !isOptionSet && dataType.isEnumeration();
}

function dumpDataTypeToBSD(xw: XmlWriter, dataType: UADataType, map: Map<number, string>) {
    if (!isDescribedInBSD(dataType)) {
        return;
    }
    const addressSpace = dataType.addressSpace;

    const name: string = dataType.browseName.name || "";

    const definition = dataType.getDefinition();
    if (definition instanceof StructureDefinition) {
        const structureDefinitionBase = dataType.subtypeOfObj?.getStructureDefinition();
        dumpDataTypeStructure(xw, addressSpace, map, definition, structureDefinitionBase, name);
    }
    if (definition instanceof EnumDefinition) {
        dumpEnumeratedType(xw, definition, name);
    }
}

function shortcut(namespace: INamespace) {
    return `n${namespace.index}`;
}
/**
 * Takes the published Namespace, not NamespacePrivate.
 *
 * This function is exported from the package entry, and NamespacePrivate is not: asking for
 * one made it impossible to call from outside, since there is no public way to obtain the
 * argument. The data types it walks now come from the published iterator; the narrowing that
 * remains is for constructNamespaceDependency, which is internal.
 */
export interface DumpToBSDOptions {
    /** which data types the dictionary describes; all of them when absent. Rejected ones are left out, and so are the imports only they needed */
    dataType?(dataType: UADataType): boolean;
}

/** the namespaces (indexes) a data type of the dictionary refers to: its supertype and the types of its fields */
function namespacesReferencedBy(dataType: UADataType): Set<number> {
    const used = new Set<number>();
    const definition = dataType.getDefinition();
    if (definition instanceof StructureDefinition) {
        used.add(definition.baseDataType.namespace);
        for (const field of definition.fields || []) {
            used.add(field.dataType.namespace);
        }
    }
    return used;
}

export function dumpToBSD(namespace: Namespace, options: DumpToBSDOptions = {}): string {
    const accepted = options.dataType;
    const _namespace = namespace as unknown as NamespacePrivate;
    const dependency: INamespace[] = constructNamespaceDependency(_namespace);

    const _addressSpace = _namespace.addressSpace;

    const xw: XmlWriter = new XMLWriter(true);

    //xx xw.startDocument():// { encoding: "utf-8", version: "1.0" });

    xw.startElement("opc:TypeDictionary");

    xw.writeAttribute("xmlns:opc", "http://opcfoundation.org/BinarySchema/");
    xw.writeAttribute("xmlns:xsi", "http://www.w3.org/2001/XMLSchema-instance");
    xw.writeAttribute("xmlns:ua", "http://opcfoundation.org/UA/");
    xw.writeAttribute("xmlns:tns", namespace.namespaceUri);

    const map: Map<number, string> = new Map();

    map.set(namespace.index, "tns");

    // with a predicate, the namespaces only the rejected types refer to are not declared
    let referenced: Set<number> | undefined;
    if (accepted) {
        referenced = new Set<number>();
        for (const dataType of namespace.dataTypeIterator()) {
            if (!accepted(dataType) || !isDescribedInBSD(dataType)) continue;
            for (const index of namespacesReferencedBy(dataType)) referenced.add(index);
        }
    }
    const isImported = (dependantNamespace: INamespace) => !referenced || referenced.has(dependantNamespace.index);

    for (const dependantNamespace of dependency) {
        const namespaceIndex = dependantNamespace.index;
        if (namespaceIndex === 0 || namespaceIndex === namespace.index || !isImported(dependantNamespace)) {
            continue;
        }
        const ns = shortcut(dependantNamespace);
        map.set(namespaceIndex, ns);
        xw.writeAttribute(`xmlns:${ns}`, dependantNamespace.namespaceUri);
    }

    xw.writeAttribute("DefaultByteOrder", "LittleEndian");
    xw.writeAttribute("TargetNamespace", namespace.namespaceUri);

    // <opc:Import Namespace="http://opcfoundation.org/UA/"/>
    for (const dependantNamespace of dependency) {
        if (dependantNamespace.index === namespace.index || !isImported(dependantNamespace)) {
            continue;
        }
        xw.startElement("opc:Import").writeAttribute("Namespace", dependantNamespace.namespaceUri).endElement();
    }
    //
    for (const dataType of namespace.dataTypeIterator()) {
        if (accepted && !accepted(dataType)) continue;
        dumpDataTypeToBSD(xw, dataType, map);
    }
    xw.endElement();
    //    xw.endDocument();

    return xw.toString();
}

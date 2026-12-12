/**
 * @module node-opcua-address-space
 *
 * What one export writes: the namespaces it covers and the filter that leaves things out. Both
 * writers of an export (the record walk and the XML elements) ask the same object, so that the
 * two agree on which nodes and which references are written.
 */
import type {
    BaseNode,
    IAddressSpace,
    NodesetExportFilter,
    NodesetExportOptions,
    UAReference,
    UAVariable,
    UAVariableType
} from "node-opcua-address-space-base";
import type { Variant } from "node-opcua-variant";
import { ReferenceImpl } from "../reference_impl.js";

/**
 * a namespace table that remembers which namespaces were looked up while it was recording: what a
 * document uses is what its writer translated
 */
export class RecordingMap extends Map<number, number> {
    public readonly used = new Set<number>();
    public recording = false;
    public override get(key: number): number | undefined {
        if (this.recording) this.used.add(key);
        return super.get(key);
    }
    /** a lookup that is not a use */
    public peek(key: number): number | undefined {
        return super.get(key);
    }
}

export class NodesetExportScope {
    private readonly accepted = new Map<string, boolean>();
    private readonly claimed = new Set<string>();

    /**
     * @param exportedNamespaces the indexes (in the address space) of the namespaces this export writes
     */
    constructor(
        private readonly addressSpace: IAddressSpace,
        private readonly exportedNamespaces: ReadonlySet<number>,
        private readonly filter?: NodesetExportFilter,
        private readonly valueHook?: NodesetExportOptions["value"]
    ) {}

    /** the value to write for a variable instead of the stored one, if the export says so */
    public overrideValue(node: UAVariable | UAVariableType): Variant | undefined {
        return this.valueHook ? this.valueHook(node) : undefined;
    }

    /** the same scope with nothing claimed yet: one for each writer that walks the export */
    public fresh(): NodesetExportScope {
        return new NodesetExportScope(this.addressSpace, this.exportedNamespaces, this.filter, this.valueHook);
    }

    /** true when the scope changes nothing to what a plain export of one namespace writes */
    public get isTransparent(): boolean {
        return !this.filter && !this.valueHook && this.exportedNamespaces.size <= 1;
    }

    public isExported(namespaceIndex: number): boolean {
        return this.exportedNamespaces.has(namespaceIndex);
    }

    /** the filter's verdict on a node of an exported namespace; final, and asked once for each node */
    public accepts(node: BaseNode): boolean {
        if (!this.filter?.node || !this.exportedNamespaces.has(node.nodeId.namespace)) return true;
        const key = node.nodeId.toString();
        let verdict = this.accepted.get(key);
        if (verdict === undefined) {
            verdict = this.filter.node(node) !== false;
            this.accepted.set(key, verdict);
        }
        return verdict;
    }

    /** true when the filter can reject something: the header then describes what is written */
    public get isFiltering(): boolean {
        return !!(this.filter?.node || this.filter?.reference || this.valueHook);
    }

    /** the filter's verdict on a reference of an exported node, and on its target when this export writes it */
    public allowsReference(node: BaseNode, reference: UAReference): boolean {
        if (!this.filter) return true;
        if (this.filter.reference && this.filter.reference(node, reference) === false) return false;
        if (this.filter.node && this.exportedNamespaces.has(reference.nodeId.namespace)) {
            const target = ReferenceImpl.resolveReferenceNode(this.addressSpace, reference) as BaseNode | null;
            if (target && !this.accepts(target)) return false;
        }
        return true;
    }

    /**
     * A reference between two namespaces this export writes is written once, by the first node
     * that offers it: the one declaring it forward and the one declaring it backward say the same.
     * Returns false for the second.
     */
    public claim(node: BaseNode, reference: UAReference): boolean {
        if (this.exportedNamespaces.size <= 1) return true;
        const other = reference.nodeId;
        if (other.namespace === node.nodeId.namespace || !this.exportedNamespaces.has(other.namespace)) return true;
        const type = reference.referenceType.toString();
        const key = reference.isForward
            ? `${node.nodeId.toString()}|${type}|${other.toString()}`
            : `${other.toString()}|${type}|${node.nodeId.toString()}`;
        if (this.claimed.has(key)) return false;
        this.claimed.add(key);
        return true;
    }
}

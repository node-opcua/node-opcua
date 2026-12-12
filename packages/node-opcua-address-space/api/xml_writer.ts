import type { NodesetExportScope } from "../impl/nodeset_tools/nodeset_export_scope.js";
export type TranslationTable = Map<number, number>;

export interface XmlWriter {
    translationTable: TranslationTable;
    priorityTable: number[];
    visitedNode: Set<string>;
    /** set when the export leaves things out or covers several namespaces; see NodesetExportScope */
    exportScope?: NodesetExportScope;

    startDocument(options: { encoding: string; version: string }): void;
    startElement(elementName: string): this;

    endElement(): this;

    writeAttribute(attributeName: string, attributeValue: string | number): this;

    writeComment(comment: string): this;

    text(str: string): this;

    endDocument(): void;
}

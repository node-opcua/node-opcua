import { coerceQualifiedName, type QualifiedName, type QualifiedNameOptions } from "node-opcua-data-model";
import { make_warningLog } from "node-opcua-debug";
import { type NodeId, resolveNodeId } from "node-opcua-nodeid";
import type { ReaderStateParserLike } from "node-opcua-xml2json";

const warningLog = make_warningLog("qualified_name_parser");

export interface QualifiedNameParserL1 extends ReaderStateParserLike {
    value: QualifiedName | null;
    qualifiedName: QualifiedNameOptions;
    namespaceIndex: number;
}

export interface QualifiedNameParserL2 {
    parent: QualifiedNameParserL1;
    text: string;
}

export const makeQualifiedNameParser = (_translateNodeId: (nodeId: string) => NodeId) => ({
    QualifiedName: {
        init(this: QualifiedNameParserL1) {
            this.qualifiedName = {
                namespaceIndex: 0,
                name: null
            } as QualifiedNameOptions;
            this.namespaceIndex = 0;
            this.value = null;
        },
        parser: {
            Name: {
                finish(this: QualifiedNameParserL2) {
                    this.parent.qualifiedName.name = this.text.trim();
                }
            },
            NamespaceIndex: {
                finish(this: QualifiedNameParserL2) {
                    this.parent.namespaceIndex = parseInt(this.text, 10);
                }
            }
        },
        finish(this: QualifiedNameParserL1) {
            try {
                const t = _translateNodeId(resolveNodeId(`ns=${this.namespaceIndex};i=1`).toString());
                this.qualifiedName.namespaceIndex = t.namespace;
                this.value = coerceQualifiedName(this.qualifiedName);
            } catch (err) {
                warningLog(`cannot read a QualifiedName: ${(err as Error).message}`);
            }
        }
    }
});

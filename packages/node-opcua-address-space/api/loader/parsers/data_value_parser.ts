import type { NodeId } from "node-opcua-nodeid";
import { coerceStatusCode } from "node-opcua-status-code";
import { setOwnProperty } from "node-opcua-utils";
import type { VariantOptions } from "node-opcua-variant";
import type { ReaderStateParserLike } from "node-opcua-xml2json";
import { makeVariantReader } from "./variant_parser.js";

interface DataValueFields {
    value?: VariantOptions;
    statusCode?: unknown;
    sourceTimestamp?: Date;
    sourcePicoseconds?: number;
    serverTimestamp?: Date;
    serverPicoseconds?: number;
}
interface DataValueState {
    value: DataValueFields;
    fields: DataValueFields;
}
type FieldState = { parent: DataValueState; text: string };

/**
 * <DataValue><Value><Value><Double>1</Double></Value></Value><StatusCode><Code>0</Code></StatusCode>...
 * the outer <Value> is the field of the DataValue, the inner one belongs to the Variant it holds.
 * The state's `value` ends up holding the DataValueOptions. A DataValue held by a DataValue is not read.
 */
export function makeDataValueParser(translateNodeId: (nodeId: string) => NodeId): ReaderStateParserLike {
    let held: VariantOptions | undefined;
    const variantReader = makeVariantReader(
        (_self, data: VariantOptions) => {
            held = data;
        },
        translateNodeId,
        { heldByDataValue: true }
    );
    const field = (name: keyof DataValueFields, parse: (text: string) => unknown): ReaderStateParserLike => ({
        finish(this: FieldState) {
            setOwnProperty(this.parent.fields as Record<string, unknown>, name, parse(this.text));
        }
    });
    const date = (text: string) => new Date(text);
    const integer = (text: string) => parseInt(text, 10);
    return {
        init(this: DataValueState) {
            held = undefined;
            this.fields = {};
        },
        parser: {
            Value: variantReader,
            StatusCode: {
                parser: {
                    Code: {
                        finish(this: { parent: { parent: DataValueState }; text: string }) {
                            this.parent.parent.fields.statusCode = coerceStatusCode(integer(this.text));
                        }
                    }
                }
            },
            SourceTimestamp: field("sourceTimestamp", date),
            SourcePicoseconds: field("sourcePicoseconds", integer),
            ServerTimestamp: field("serverTimestamp", date),
            ServerPicoseconds: field("serverPicoseconds", integer)
        },
        finish(this: DataValueState) {
            this.value = held ? { ...this.fields, value: held } : { ...this.fields };
        }
    };
}

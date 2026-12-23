import type { DataValueOptions } from "node-opcua-data-value";
import { setOwnProperty } from "node-opcua-utils";
import type { ReaderStateParserLike } from "node-opcua-xml2json";
import { makeBuiltInTypeReader, type TranslateNodeId, type ValueState } from "./built_in_type_parsers.js";
import { makeVariantElementReader } from "./variant_parser.js";

type DataValueState = ValueState & { fields: DataValueOptions };

/**
 * <DataValue><Value><Value><Double>1</Double></Value></Value><StatusCode><Code>0</Code></StatusCode>...
 * the outer <Value> is the field of the DataValue, the inner one belongs to the Variant it holds.
 * The state's `value` ends up holding the DataValueOptions. `depth` counts the levels around it.
 */
export function makeDataValueParser(translateNodeId: TranslateNodeId, depth: number): ReaderStateParserLike {
    const field = (name: keyof DataValueOptions, reader: ReaderStateParserLike | undefined): ReaderStateParserLike => ({
        ...reader,
        finish(this: ValueState) {
            reader?.finish?.call(this);
            setOwnProperty((this.parent as DataValueState).fields as Record<string, unknown>, name, this.value);
        }
    });
    const builtIn = (name: string) => makeBuiltInTypeReader(name, translateNodeId, depth);
    return {
        init(this: DataValueState) {
            this.fields = {};
        },
        parser: {
            Value: field("value", makeVariantElementReader(translateNodeId, depth + 1)),
            StatusCode: field("statusCode", builtIn("StatusCode")),
            SourceTimestamp: field("sourceTimestamp", builtIn("DateTime")),
            SourcePicoseconds: field("sourcePicoseconds", builtIn("UInt16")),
            ServerTimestamp: field("serverTimestamp", builtIn("DateTime")),
            ServerPicoseconds: field("serverPicoseconds", builtIn("UInt16"))
        },
        finish(this: DataValueState) {
            this.value = this.fields;
        }
    };
}

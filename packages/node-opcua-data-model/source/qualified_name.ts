/**
 * @module node-opcua-data-model
 */
import { assert } from "node-opcua-assert";
import { decodeUAString, decodeUInt16, encodeUAString, encodeUInt16, type UAString, type UInt16 } from "node-opcua-basic-types";
import type { BinaryStream, OutputBinaryStream } from "node-opcua-binary-stream";
import {
    BaseUAObject,
    buildStructuredType,
    check_options_correctness_against_schema,
    FieldCategory,
    type IStructuredTypeSchema,
    parameters,
    registerSpecialVariantEncoder
} from "node-opcua-factory";
import { type ExpandedNodeId, makeExpandedNodeId } from "node-opcua-nodeid";

export const schemaQualifiedName = buildStructuredType({
    baseType: "BaseUAObject",
    name: "QualifiedName",
    category: FieldCategory.basic,
    fields: [
        {
            name: "NamespaceIndex",
            fieldType: "UInt16"
        },
        {
            name: "Name",
            fieldType: "String",
            defaultValue: null
        }
    ]
});
schemaQualifiedName.coerce = coerceQualifiedName;

export interface QualifiedNameOptions {
    namespaceIndex?: UInt16;
    name?: UAString;
}

export class QualifiedName extends BaseUAObject {
    public static schema: IStructuredTypeSchema = schemaQualifiedName;

    public static possibleFields: string[] = ["namespaceIndex", "name"];
    public static encodingDefaultBinary: ExpandedNodeId = makeExpandedNodeId(0, 0);
    public static encodingDefaultXml: ExpandedNodeId = makeExpandedNodeId(0, 0);

    public namespaceIndex: UInt16;
    public name: UAString;

    constructor(options?: QualifiedNameOptions | null | string) {
        super();
        // for de-serialization
        if (options === null || options === undefined) {
            this.namespaceIndex = 0;
            this.name = null;
            return;
        }
        if (typeof options === "string") {
            options = { name: options };
        }
        /* c8 ignore start */
        if (parameters.debugSchemaHelper) {
            const schema = QualifiedName.schema;
            check_options_correctness_against_schema(this, schema, options);
        }
        /* c8 ignore stop */
        this.namespaceIndex = options.namespaceIndex || 0;
        this.name = options.name || null;
    }

    /**
     * encode the object into a binary stream
     */
    public encode(stream: OutputBinaryStream): void {
        super.encode(stream);
        encodeUInt16(this.namespaceIndex, stream);
        encodeUAString(this.name, stream);
    }

    /**
     * decode the object from a binary stream
     */
    public decode(stream: BinaryStream): void {
        super.decode(stream);
        this.namespaceIndex = decodeUInt16(stream);
        this.name = decodeUAString(stream);
    }

    public toString(): string {
        if (this.namespaceIndex) {
            return `${this.namespaceIndex}:${this.name}`;
        }
        return this.name || "<null>";
    }

    public isEmpty(): boolean {
        return !this.name || this.name.length === 0;
    }

    public equals(other: QualifiedName) {
        return this.name === other.name && this.namespaceIndex === other.namespaceIndex;
    }
}

QualifiedName.prototype.schema = QualifiedName.schema;
// not an extension object registerClassDefinition("QualifiedName", QualifiedName);

export type QualifiedNameLike = QualifiedNameOptions | string;

// xx QualifiedName.prototype.isEmpty = function (): boolean {
// xx    return !this.name || this.name.length === 0;
// xx}

function isInteger(value: unknown): boolean {
    return typeof value === "number" && Number.isFinite(value) && Math.floor(value) === value;
}

/**

 * @param value {String}
 * @return {{namespaceIndex: Number, name: String}}
 *
 * @example
 *
 *  stringToQualifiedName("Hello")   => {namespaceIndex: 0, name: "Hello"}
 *  stringToQualifiedName("3:Hello") => {namespaceIndex: 3, name: "Hello"}
 */
export function stringToQualifiedName(value: string): QualifiedName {
    const splitArray = value.split(":");
    let namespaceIndex = 0;

    if (
        !Number.isNaN(parseFloat(splitArray[0])) &&
        Number.isFinite(parseInt(splitArray[0], 10)) &&
        isInteger(parseFloat(splitArray[0])) &&
        splitArray.length > 1
    ) {
        namespaceIndex = parseInt(splitArray[0], 10);
        splitArray.shift();
        value = splitArray.join(":");
    }
    return new QualifiedName({ namespaceIndex, name: value });
}

// the no-argument form has always worked - the body returns null for anything falsy, and
// callers rely on it - but there was no overload saying so
export function coerceQualifiedName(): null;
export function coerceQualifiedName(value: null): null;
export function coerceQualifiedName(value: QualifiedNameLike): QualifiedName;
export function coerceQualifiedName(value: string): QualifiedName;
export function coerceQualifiedName(value?: null | QualifiedNameLike): QualifiedName | null {
    if (!value) {
        return null;
    } else if (value instanceof QualifiedName) {
        return value;
    } else if (typeof value === "string") {
        return stringToQualifiedName(value);
    } else {
        assert(Object.hasOwn(value, "namespaceIndex"));
        assert(Object.hasOwn(value, "name"));
        return new QualifiedName(value);
    }
}

registerSpecialVariantEncoder(QualifiedName);

export function encodeQualifiedName(value: QualifiedName, stream: OutputBinaryStream): void {
    value.encode(stream);
}

export function decodeQualifiedName(stream: BinaryStream, value?: QualifiedName): QualifiedName {
    value = value || new QualifiedName(null);
    value.decode(stream);
    return value;
}

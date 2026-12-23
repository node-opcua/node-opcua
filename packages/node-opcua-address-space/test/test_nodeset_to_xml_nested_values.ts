/**
 * values that a NodeSet2 document could not carry both ways: structures and Variants inside a
 * Variant or a DataValue, matrices, and some of the built-in types.
 */
import { DiagnosticInfo, QualifiedName } from "node-opcua-data-model";
import { DataValue } from "node-opcua-data-value";
import { NodeId, NodeIdType } from "node-opcua-nodeid";
import { StatusCodes } from "node-opcua-status-code";
import { DataType, Variant, VariantArrayType } from "node-opcua-variant";
import should from "should";
import { type AddressSpace, type NodesetRecord, nodesetToImage, recordsToNodeset2XML } from "../dist/api/index.js";
import { makeXmlNodesetRecordReader } from "../dist/api/loader/nodeset_xml_producer.js";
import { type Built, build, exportOf, load, OTHER, plain, readValueOf, typesDocument } from "./nodeset_xml_values_helpers.js";

type Fields = Record<string, unknown>;
const { Scalar, Array: List, Matrix } = VariantArrayType;
const variantOf = (dataType: DataType, value: unknown, arrayType = Scalar) => new Variant({ dataType, arrayType, value });
const matrixOf = (dataType: DataType, dimensions: number[], value: unknown) =>
    new Variant({ dataType, arrayType: Matrix, dimensions, value });

/** what a Variant holds, reduced to data: the class of a structure does not survive JSON, its fields do */
const contentOf = (variant: Variant): unknown => ({
    dataType: DataType[variant.dataType],
    arrayType: VariantArrayType[variant.arrayType],
    dimensions: variant.dimensions ?? null,
    value: plain(
        ArrayBuffer.isView(variant.value) && !Buffer.isBuffer(variant.value) ? Array.from(variant.value as never) : variant.value
    )
});

const variableXml = (name: string, dataType: string, value: string, attributes = "") =>
    `<UAVariable NodeId="ns=1;s=${name}" BrowseName="1:${name}" DataType="${dataType}" ${attributes}><DisplayName>${name}</DisplayName><References><Reference ReferenceType="i=35" IsForward="false">i=85</Reference><Reference ReferenceType="i=40">i=63</Reference></References><Value>${value}</Value></UAVariable>`;
const withVariables = (...variables: string[]) => typesDocument.replace("</UANodeSet>", `${variables.join("\n")}</UANodeSet>`);

const TYPES = 'xmlns="http://opcfoundation.org/UA/2008/02/Types.xsd"';

/** the same document loaded as it is, through an image, and written again from its records */
const ways: [string, (xml: string) => Promise<AddressSpace>][] = [
    ["from the document", (xml) => load(xml)],
    [
        "through an image",
        async (xml) => load(await nodesetToImage({ name: "values", source: () => [new TextEncoder().encode(xml)] }))
    ],
    [
        "through the writer of records",
        async (xml) => {
            const reader = makeXmlNodesetRecordReader();
            const records: NodesetRecord[] = [...reader.write(xml), ...reader.end()];
            return load(recordsToNodeset2XML(records));
        }
    ]
];

/** exports one variable per entry, and checks that each value comes back as it was, whichever way it is loaded */
function comesBack(title: string, valuesOf: (built: Built) => [string, NodeId | string, Variant, number?][]): void {
    it(title, async () => {
        const built = await build();
        try {
            const values = valuesOf(built);
            for (const [name, dataType, value, valueRank] of values) built.add(name, dataType, value, valueRank);
            const expected = values.map(([name]) => [name, contentOf(readValueOf(built.addressSpace, name))]);
            const xml = exportOf(built);
            for (const [way, loadIt] of ways) {
                const reloaded = await loadIt(xml);
                try {
                    const actual = values.map(([name]) => [name, contentOf(readValueOf(reloaded, name))]);
                    should(actual).eql(expected, way);
                } finally {
                    reloaded.dispose();
                }
            }
        } finally {
            built.addressSpace.dispose();
        }
    });
}

describe("NodeSet2 export: nested values, matrices and built-in types", function (this: Mocha.Suite) {
    this.timeout(5 * 60 * 1000);
    const inner = (built: Built, name: string) => built.make("Inner", { name, amount: name.length });
    const structureOf = (built: Built, name: string, fields: Fields): [NodeId, Variant] => [
        built.typeId(name),
        variantOf(DataType.ExtensionObject, built.make(name, fields))
    ];

    describe("Variants", () => {
        comesBack("an array and a matrix of Variants holding structures", (built) => {
            const held = () => variantOf(DataType.ExtensionObject, inner(built, "abc"));
            const heldList = variantOf(DataType.ExtensionObject, [inner(built, "a"), inner(built, "bc")], List);
            const five = variantOf(DataType.Int32, 5);
            return [
                ["List", "BaseDataType", variantOf(DataType.Variant, [held(), five, heldList], List), 1],
                ["Grid", "BaseDataType", matrixOf(DataType.Variant, [2, 2], [held(), five, five, held()]), 2]
            ];
        });
        comesBack("an array of Variants of one element, of several types, and nested", () => [
            ["One", "BaseDataType", variantOf(DataType.Variant, [variantOf(DataType.Int32, 3)], List), 1],
            [
                "Several",
                "BaseDataType",
                variantOf(
                    DataType.Variant,
                    [
                        variantOf(DataType.String, "a"),
                        variantOf(DataType.Double, [1.5, 2.5], List),
                        variantOf(DataType.Variant, [variantOf(DataType.Boolean, true), variantOf(DataType.Byte, 7)], List),
                        variantOf(DataType.NodeId, new NodeId(NodeIdType.STRING, "x", 3))
                    ],
                    List
                ),
                1
            ]
        ]);
        comesBack("a structure held by a DataValue: alone, in an array, in a field, inside a Variant", (built) => {
            const sample = (name: string) =>
                new DataValue({ value: variantOf(DataType.ExtensionObject, inner(built, name)), statusCode: StatusCodes.Good });
            return [
                ["Alone", "DataValue", variantOf(DataType.DataValue, sample("alone"))],
                ["List", "DataValue", variantOf(DataType.DataValue, [sample("a"), sample("bc")], List), 1],
                [
                    "Field",
                    ...structureOf(built, "References", { sample: sample("field"), samples: [sample("x")], anys: [], after: 42 })
                ],
                ["InVariant", "BaseDataType", variantOf(DataType.Variant, [variantOf(DataType.DataValue, sample("deep"))], List), 1]
            ];
        });

        it("reads Variants nested up to 128 levels, and the rest of the document beyond", async () => {
            const nested = (levels: number) =>
                `${"<Variant><Value>".repeat(levels)}<Int32>1</Int32>${"</Value></Variant>".repeat(levels)}`;
            const list = (levels: number) => `<ListOfVariant ${TYPES}>${nested(levels)}</ListOfVariant>`;
            const reloaded = await load(
                withVariables(
                    variableXml("Within", "BaseDataType", list(100), 'ValueRank="1"'),
                    variableXml("Beyond", "BaseDataType", list(20000), 'ValueRank="1"'),
                    variableXml("After", "Int32", `<Int32 ${TYPES}>5</Int32>`)
                )
            );
            try {
                const levelsOf = (name: string): [number, unknown] => {
                    let value = readValueOf(reloaded, name).value;
                    let levels = 0;
                    while (Array.isArray(value) || value instanceof Variant) {
                        if (value instanceof Variant) levels++;
                        value = Array.isArray(value) ? value[0] : value.value;
                    }
                    return [levels, value];
                };
                should(levelsOf("Within")).eql([100, 1]);
                const [levels, innermost] = levelsOf("Beyond");
                should(levels).be.belowOrEqual(129);
                should(innermost).not.eql(1);
                should(readValueOf(reloaded, "After").value).eql(5);
            } finally {
                reloaded.dispose();
            }
        });

        it("reads DiagnosticInfos and DataValues nested beyond 128 levels as far as they go", async () => {
            const levels = 20000;
            const diagnostic = `<DiagnosticInfo ${TYPES}><SymbolicId>7</SymbolicId>${"<InnerDiagnosticInfo>".repeat(levels)}<SymbolicId>1</SymbolicId>${"</InnerDiagnosticInfo>".repeat(levels)}</DiagnosticInfo>`;
            const dataValue = `<DataValue ${TYPES}>${"<Value><Value><DataValue>".repeat(levels)}${"</DataValue></Value></Value>".repeat(levels)}<StatusCode><Code>2147483648</Code></StatusCode></DataValue>`;
            const reloaded = await load(
                withVariables(
                    variableXml("Diagnostic", "DiagnosticInfo", diagnostic),
                    variableXml("Sample", "DataValue", dataValue),
                    variableXml("After", "Int32", `<Int32 ${TYPES}>5</Int32>`)
                )
            );
            try {
                should((readValueOf(reloaded, "Diagnostic").value as DiagnosticInfo).symbolicId).eql(7);
                should((readValueOf(reloaded, "Sample").value as DataValue).statusCode.value).eql(StatusCodes.Bad.value);
                should(readValueOf(reloaded, "After").value).eql(5);
            } finally {
                reloaded.dispose();
            }
        });

        it("keeps the other elements when the structure of one cannot be decoded", async () => {
            const unknown =
                "<ExtensionObject><TypeId><Identifier>ns=1;i=9999</Identifier></TypeId><Body><X/></Body></ExtensionObject>";
            const reloaded = await load(
                withVariables(
                    variableXml(
                        "List",
                        "BaseDataType",
                        `<ListOfVariant ${TYPES}><Variant><Value><Int32>1</Int32></Value></Variant><Variant><Value>${unknown}</Value></Variant><Variant><Value><Int32>3</Int32></Value></Variant></ListOfVariant>`,
                        'ValueRank="1"'
                    )
                )
            );
            try {
                const elements = readValueOf(reloaded, "List").value as Variant[];
                should(elements.map((e) => e.value)).eql([1, null, 3]);
            } finally {
                reloaded.dispose();
            }
        });
    });

    it("ignores a value it cannot read, and loads the rest", async () => {
        const held = (content: string) => `<Variant><Value>${content}</Value></Variant>`;
        const list = (...contents: string[]) => `<ListOfVariant ${TYPES}>${contents.map(held).join("")}</ListOfVariant>`;
        const undeclared = "<NodeId><Identifier>ns=99;i=1</Identifier></NodeId>";
        const mismatched = "<ExtensionObject><TypeId><Identifier>i=885</Identifier></TypeId><Body><X/></Body></ExtensionObject>";
        const reloaded = await load(
            withVariables(
                variableXml("Undeclared", "NodeId", undeclared.replace(">", ` ${TYPES}>`)),
                variableXml("UndeclaredHeld", "BaseDataType", list(undeclared, "<Int32>1</Int32>"), 'ValueRank="1"'),
                variableXml("Mismatched", "BaseDataType", mismatched.replace(">", ` ${TYPES}>`)),
                variableXml(
                    "Texts",
                    "BaseDataType",
                    list("<Int32>abc</Int32>", "<Int64>abc</Int64>", mismatched, "<Int32>1</Int32>"),
                    'ValueRank="1"'
                ),
                variableXml(
                    "Fields",
                    "ns=1;i=1003",
                    `<ExtensionObject ${TYPES}><TypeId><Identifier>ns=1;i=1103</Identifier></TypeId><Body><BuiltIns><Node><Identifier>ns=99;i=1</Identifier></Node><Qualified><NamespaceIndex>99</NamespaceIndex><Name>q</Name></Qualified><Signed>abc</Signed><Status><Code>abc</Code></Status><Diagnostic/><After>42</After></BuiltIns></Body></ExtensionObject>`
                ),
                variableXml("After", "Int32", `<Int32 ${TYPES}>5</Int32>`)
            )
        );
        try {
            const texts = readValueOf(reloaded, "Texts").value as Variant[];
            should(texts.map((e) => e.value)).eql([null, null, null, 1]);
            should((readValueOf(reloaded, "Fields").value as Fields).after).eql(42);
            should(readValueOf(reloaded, "After").value).eql(5);
        } finally {
            reloaded.dispose();
        }
    });

    describe("matrices", () => {
        comesBack("a matrix of numbers, of texts and of structures", (built) => [
            ["Numbers", "Int32", matrixOf(DataType.Int32, [2, 3], new Int32Array([1, 2, 3, 4, 5, 6])), 2],
            ["Texts", "String", matrixOf(DataType.String, [2, 1, 2], ["a", "b", "c", "d"]), 3],
            [
                "Structures",
                built.typeId("Inner"),
                matrixOf(
                    DataType.ExtensionObject,
                    [2, 2],
                    ["a", "bc", "def", "ghij"].map((n) => inner(built, n))
                ),
                2
            ]
        ]);
        comesBack("the matrix fields of a structure", (built) => [
            [
                "Grids",
                ...structureOf(built, "Grids", {
                    fixed: [1, 2, 3, 4, 5, 6],
                    open: [1.5, 2.5, 3.5, 4.5],
                    unknown: [1, 2],
                    inners: [
                        { name: "a", amount: 1 },
                        { name: "b", amount: 2 }
                    ],
                    after: 42
                })
            ]
        ]);

        it("writes Dimensions then Elements, for a value and for a field", async () => {
            const built = await build();
            try {
                built.add("Numbers", "Int32", matrixOf(DataType.Int32, [1, 2], new Int32Array([1, 2])), 2);
                built.add("Grids", ...structureOf(built, "Grids", { fixed: [1, 2, 3, 4, 5, 6], after: 42 }));
                const xml = exportOf(built).replace(/uax:|\s*\n\s*/g, "");
                const dimensions = (...d: number[]) => `<Dimensions>${d.map((n) => `<Int32>${n}</Int32>`).join("")}</Dimensions>`;
                should(xml).match(
                    new RegExp(`<Matrix[^>]*>${dimensions(1, 2)}<Elements><Int32>1</Int32><Int32>2</Int32></Elements></Matrix>`)
                );
                should(xml).containEql(`<Fixed>${dimensions(2, 3)}<Elements><Int32>1</Int32>`);
            } finally {
                built.addressSpace.dispose();
            }
        });

        it("reads the flat form, and reports dimensions that do not fit", async () => {
            const structure = (id: number, body: string) =>
                `<ExtensionObject><TypeId><Identifier>ns=1;i=${id}</Identifier></TypeId><Body>${body}</Body></ExtensionObject>`;
            const innerXml = (name: string) => structure(1100, `<Inner><Name>${name}</Name><Amount>1</Amount></Inner>`);
            const four = ["a", "b", "c", "d"];
            const flat = `<ListOfExtensionObject ${TYPES}>${four.map(innerXml).join("")}</ListOfExtensionObject>`;
            const numbers = `<ListOfInt32 ${TYPES}><Int32>1</Int32><Int32>2</Int32></ListOfInt32>`;
            const wrong = `<Matrix ${TYPES}><Dimensions><Int32>3</Int32></Dimensions><Elements><Int32>1</Int32></Elements></Matrix>`;
            const grids = `<Grids><Fixed><Int32>1</Int32><Int32>2</Int32></Fixed><Open><Dimensions><Int32>9</Int32></Dimensions><Elements><Double>1</Double></Elements></Open><After>42</After></Grids>`;
            const reloaded = await load(
                withVariables(
                    variableXml("Open", "ns=1;i=1000", flat, 'ValueRank="2" ArrayDimensions="0,0"'),
                    variableXml("Declared", "ns=1;i=1000", flat, 'ValueRank="2" ArrayDimensions="2,2"'),
                    variableXml("Numbers", "Int32", numbers, 'ValueRank="2" ArrayDimensions="0,0"'),
                    variableXml("Wrong", "Int32", wrong, 'ValueRank="2" ArrayDimensions="0,0"'),
                    variableXml("Grids", "ns=1;i=1004", structure(1104, grids).replace(">", ` ${TYPES}>`)),
                    variableXml("After", "Int32", `<Int32 ${TYPES}>5</Int32>`)
                )
            );
            try {
                const names = (name: string) => (readValueOf(reloaded, name).value as { name: string }[]).map((e) => e.name);
                should(names("Open")).eql(four);
                should(names("Declared")).eql(four);
                should(readValueOf(reloaded, "Declared").dimensions).eql([2, 2]);
                should(Array.from(readValueOf(reloaded, "Numbers").value)).eql([1, 2]);
                should(Array.from(readValueOf(reloaded, "Wrong").value ?? [])).eql([]);
                const value = readValueOf(reloaded, "Grids").value as Fields;
                should(Array.from(value.fixed as number[])).eql([1, 2]);
                should(value.after).eql(42);
                should(readValueOf(reloaded, "After").value).eql(5);
            } finally {
                reloaded.dispose();
            }
        });

        comesBack("fields whose rank is not one a field may have", (built) => [
            ["Ranks", ...structureOf(built, "Ranks", { oneOrMore: 1, any: 2, scalarOrOne: 3, after: 42 })]
        ]);
    });

    describe("built-in types", () => {
        const markup = `<a href="x">b & c</a> ]]> &lt;`;
        const guids = ["72962B91-FA75-4AE6-8D28-B404DC7DAF63", "00000000-0000-0000-0000-000000000000"];
        const diagnostic = () =>
            new DiagnosticInfo({
                symbolicId: 1,
                namespaceURI: 2,
                locale: 3,
                localizedText: 4,
                additionalInfo: "a < b",
                innerStatusCode: StatusCodes.BadTimeout,
                innerDiagnosticInfo: new DiagnosticInfo({ additionalInfo: "inner" })
            });
        const big = [0x7fffffff, 0xfffffffd];

        comesBack("a scalar and an array of each type", () => [
            ["Status", "StatusCode", variantOf(DataType.StatusCode, StatusCodes.BadTimeout)],
            ["Statuses", "StatusCode", variantOf(DataType.StatusCode, [StatusCodes.BadTimeout, StatusCodes.Good], List), 1],
            ["Diagnostic", "DiagnosticInfo", variantOf(DataType.DiagnosticInfo, diagnostic())],
            ["Diagnostics", "DiagnosticInfo", variantOf(DataType.DiagnosticInfo, [diagnostic(), diagnostic()], List), 1],
            ["SBytes", "SByte", variantOf(DataType.SByte, new Int8Array([-1, 2]), List), 1],
            ["Signed", "Int64", variantOf(DataType.Int64, [big, [0xffffffff, 0xffffffff]], List), 1],
            ["Unsigned", "UInt64", variantOf(DataType.UInt64, [big, [0, 1]], List), 1],
            ["Guids", "Guid", variantOf(DataType.Guid, guids, List), 1],
            ["ByteStrings", "ByteString", variantOf(DataType.ByteString, [Buffer.from("ab"), Buffer.from("c")], List), 1],
            ["Xml", "XmlElement", variantOf(DataType.XmlElement, markup)],
            ["Xmls", "XmlElement", variantOf(DataType.XmlElement, ["<a/>", markup], List), 1]
        ]);
        comesBack("the fields of a structure", (built) => {
            const other = built.addressSpace.getNamespaceIndex(OTHER);
            return [
                [
                    "BuiltIns",
                    ...structureOf(built, "BuiltIns", {
                        xml: markup,
                        xmls: ["<a/>", markup],
                        node: new NodeId(NodeIdType.NUMERIC, 12, other),
                        nodes: [new NodeId(NodeIdType.STRING, "a b", built.namespace.index), new NodeId(NodeIdType.NUMERIC, 85, 0)],
                        qualified: new QualifiedName({ namespaceIndex: other, name: "q" }),
                        signed: big,
                        unsigned: [0xffffffff, 0xfffffffe],
                        status: StatusCodes.BadTimeout,
                        diagnostic: diagnostic(),
                        after: 42
                    })
                ]
            ];
        });

        it("reads the elements an XmlElement holds without escaping", async () => {
            const reloaded = await load(
                withVariables(variableXml("Xml", "XmlElement", `<XmlElement ${TYPES}><a><b>1</b></a></XmlElement>`))
            );
            try {
                should(String(readValueOf(reloaded, "Xml").value).replace(/\s+/g, "")).match(/^<a[^>]*><b>1<\/b><\/a>$/);
            } finally {
                reloaded.dispose();
            }
        });

        it("gives a variable type its matrix, and the structures its Variants hold", async () => {
            const built = await build();
            const inners = ["a", "bc"].map((n) => inner(built, n));
            const values: [string, NodeId | string, Variant, number][] = [
                ["GridType", built.typeId("Inner"), matrixOf(DataType.ExtensionObject, [1, 2], inners), 2],
                ["ListType", "BaseDataType", variantOf(DataType.Variant, [variantOf(DataType.ExtensionObject, inners[0])], List), 1]
            ];
            for (const [browseName, dataType, value, valueRank] of values) {
                const type = built.namespace.addVariableType({ browseName, dataType, valueRank });
                (type as unknown as { value: Variant }).value = value;
            }
            const reloaded = await load(exportOf(built));
            try {
                for (const [browseName, , value] of values) {
                    const type = reloaded.findVariableType(browseName, reloaded.getNamespaceIndex(built.namespace.namespaceUri));
                    should(contentOf((type as unknown as { value: Variant }).value)).eql(contentOf(value));
                }
            } finally {
                built.addressSpace.dispose();
                reloaded.dispose();
            }
        });

        it("reads a structure in a variable whose data type is BaseDataType", async () => {
            const built = await build();
            built.add("Open", "BaseDataType", variantOf(DataType.ExtensionObject, inner(built, "open")));
            const reloaded = await load(exportOf(built));
            try {
                should((readValueOf(reloaded, "Open").value as Fields).name).eql("open");
            } finally {
                built.addressSpace.dispose();
                reloaded.dispose();
            }
        });
    });
});

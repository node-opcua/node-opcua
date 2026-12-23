/**
 * a Variant field of a structure holding a structure or an array, and a value that cannot be
 * written at all: the NodeSet2 writer must write the first and stay well nested on the second.
 */
import { NodeId, NodeIdType } from "node-opcua-nodeid";
import { Range } from "node-opcua-types";
import { DataType, Variant, VariantArrayType } from "node-opcua-variant";
import should from "should";
import type { AddressSpace } from "../dist/api/index.js";
import {
    type Built,
    build,
    EXTRA,
    exportOf,
    extraDocument,
    load,
    nodeDepths,
    plain,
    readValueOf
} from "./nodeset_xml_values_helpers.js";

describe("NodeSet2 export: Variant fields of a structure", function (this: Mocha.Suite) {
    this.timeout(5 * 60 * 1000);

    describe("a Variant field of a structure", () => {
        let built: Built;
        let xml: string;
        let reloaded: AddressSpace;
        before(async () => {
            built = await build(extraDocument);
            const extraIndex = built.addressSpace.getNamespaceIndex(EXTRA);
            const extraType = built.addressSpace.findDataType(new NodeId(NodeIdType.NUMERIC, 2000, extraIndex))!;
            const inner = () => built.make("Inner", { name: "in", amount: 7 });
            const variants: [string, Variant][] = [
                ["HoldsStructure", new Variant({ dataType: DataType.ExtensionObject, value: inner() })],
                ["HoldsRange", new Variant({ dataType: DataType.ExtensionObject, value: new Range({ low: 1, high: 2 }) })],
                [
                    "HoldsStructures",
                    new Variant({
                        dataType: DataType.ExtensionObject,
                        arrayType: VariantArrayType.Array,
                        value: [inner(), inner()]
                    })
                ],
                [
                    "HoldsForeign",
                    new Variant({
                        dataType: DataType.ExtensionObject,
                        value: built.addressSpace.constructExtensionObject(extraType, { name: "far" })
                    })
                ],
                ["HoldsNumbers", new Variant({ dataType: DataType.Int32, arrayType: VariantArrayType.Array, value: [1, 2, 3] })]
            ];
            for (const [name, any] of variants) {
                const holder = built.make("Holder", { any, after: 42 });
                built.add(name, built.typeId("Holder"), new Variant({ dataType: DataType.ExtensionObject, value: holder }));
            }
            built.add("Later", "Int32", new Variant({ dataType: DataType.Int32, value: 5 }));
            xml = exportOf(built);
            reloaded = await load(extraDocument, xml);
        });
        after(() => {
            built.addressSpace.dispose();
            reloaded?.dispose();
        });

        const holderOf = (name: string) => readValueOf(reloaded, name).value as { any: Variant; after: number };

        it("keeps every node a direct child of UANodeSet", () => {
            const depths = nodeDepths(xml);
            should(depths.length).be.greaterThan(5);
            should(depths.filter((d) => d !== 2)).eql([]);
        });

        it("writes the Value of a Variant field in the Types.xsd namespace", () => {
            should(xml).match(/<Any>\s*<uax:Value>\s*<ExtensionObject xmlns="[^"]*Types.xsd">/);
        });

        it("reloads the nodes exported after it", () => {
            should(readValueOf(reloaded, "Later").value).eql(5);
            for (const name of ["HoldsStructure", "HoldsRange", "HoldsStructures", "HoldsForeign", "HoldsNumbers"]) {
                should(holderOf(name).after).eql(42);
            }
        });

        it("reloads the structure the field holds", () => {
            const any = holderOf("HoldsStructure").any;
            should(any.dataType).eql(DataType.ExtensionObject);
            should(plain(any.value)).eql({ name: "in", amount: 7 });
        });

        it("reloads a standard structure the field holds", () => {
            should(plain(holderOf("HoldsRange").any.value)).eql({ low: 1, high: 2 });
        });

        it("reloads an array of structures the field holds", () => {
            const any = holderOf("HoldsStructures").any;
            should(plain(any.value)).eql([
                { name: "in", amount: 7 },
                { name: "in", amount: 7 }
            ]);
        });

        it("declares the namespace of a structure that only a field holds, and reloads it", () => {
            should(xml).containEql(`<Uri>${EXTRA}</Uri>`);
            should(plain(holderOf("HoldsForeign").any.value)).eql({ name: "far" });
        });

        it("reloads an array of numbers the field holds", () => {
            const any = holderOf("HoldsNumbers").any;
            should(any.arrayType).eql(VariantArrayType.Array);
            should(Array.from(any.value as number[])).eql([1, 2, 3]);
        });
    });

    describe("a value that cannot be written", () => {
        const failures: [string, (built: Built) => Variant][] = [
            [
                "a date that is no date, two elements down",
                () => new Variant({ dataType: DataType.DateTime, value: new Date("not a date") })
            ],
            [
                "a structure field that throws, inside the held structure",
                (built) => {
                    const inner = built.make("Inner", { name: "in", amount: 7 });
                    Object.defineProperty(inner, "amount", {
                        enumerable: false,
                        get() {
                            throw new Error("forced failure");
                        }
                    });
                    return new Variant({ dataType: DataType.ExtensionObject, value: inner });
                }
            ]
        ];
        for (const [title, any] of failures) {
            it(`leaves the document well nested: ${title}`, async () => {
                const built = await build();
                const holder = built.make("Holder", { any: any(built), after: 42 });
                built.add("Broken", built.typeId("Holder"), new Variant({ dataType: DataType.ExtensionObject, value: holder }));
                built.add("Later", "Int32", new Variant({ dataType: DataType.Int32, value: 5 }));
                const xml = exportOf(built);
                built.addressSpace.dispose();

                should(nodeDepths(xml).filter((d) => d !== 2)).eql([]);
                const reloaded = await load(xml);
                try {
                    should(readValueOf(reloaded, "Later").value).eql(5);
                    should((readValueOf(reloaded, "Broken").value as { after: number }).after).eql(42);
                } finally {
                    reloaded.dispose();
                }
            });
        }
    });

    it("reads structures nested in one another up to 128 levels", async () => {
        const built = await build();
        const nested = (levels: number) => {
            let any = new Variant({ dataType: DataType.Int32, value: 1 });
            for (let i = 0; i < levels; i++) {
                any = new Variant({ dataType: DataType.ExtensionObject, value: built.make("Holder", { any, after: i }) });
            }
            return any;
        };
        built.add("Nested128", built.typeId("Holder"), nested(128));
        built.add("Nested200", built.typeId("Holder"), nested(200));
        built.add("Later", "Int32", new Variant({ dataType: DataType.Int32, value: 5 }));
        const reloaded = await load(exportOf(built));

        const levelsOf = (browseName: string) => {
            let levels = 0;
            let variant: Variant | null = readValueOf(reloaded, browseName);
            for (; variant?.dataType === DataType.ExtensionObject && variant.value; levels++) {
                variant = (variant.value as { any: Variant }).any;
            }
            return levels;
        };
        should(levelsOf("Nested128")).eql(128);
        should(levelsOf("Nested200")).eql(128);
        should(readValueOf(reloaded, "Later").value).eql(5);
        reloaded.dispose();
        built.addressSpace.dispose();
    });
});

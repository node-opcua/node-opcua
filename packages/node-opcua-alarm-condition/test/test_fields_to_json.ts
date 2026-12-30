import { StatusCodes } from "node-opcua-status-code";
import { DataType, Variant } from "node-opcua-variant";
import should from "should";
import { fieldsToJson } from "../dist/index.js";

describe("fieldsToJson", () => {
    const v1 = new Variant({ dataType: DataType.UInt16, value: 1 });
    const v2 = new Variant({ dataType: DataType.Boolean, value: true });
    const v3 = new Variant({ dataType: DataType.String, value: "three" });

    it("skips a field with an empty name and a field with a null value", () => {
        const data = fieldsToJson(["", "Severity", "Message"], [v1, v2, null as unknown as Variant]) as unknown as Record<
            string,
            unknown
        >;
        should(Object.keys(data)).eql(["severity"]);
        should(data.severity).equal(v2);
    });

    it("nests dotted names by default", () => {
        const data = fieldsToJson(["AckedState.Id", "Severity"], [v2, v3]) as unknown as Record<string, Record<string, unknown>>;
        should(Object.keys(data).sort()).eql(["ackedState", "severity"]);
        should(data.ackedState.id).equal(v2);
        should(data.severity).equal(v3);
    });

    it("keeps dotted names with lower-first-letter segments when flat is true", () => {
        const data = fieldsToJson(["A.B", "ActiveState.Id", "Severity"], [v1, v2, v3], true) as unknown as Record<string, unknown>;
        should(Object.keys(data).sort()).eql(["a.b", "activeState.id", "severity"]);
        should(data["a.b"]).equal(v1);
        should(data["activeState.id"]).equal(v2);
        should(data.severity).equal(v3);
    });

    it("still returns when there are more fields than event fields, without keys for the missing values", () => {
        const data = fieldsToJson(["Severity", "Message"], [v1]) as unknown as Record<string, unknown>;
        should(data.severity).equal(v1);
        should(Object.keys(data)).eql(["severity"]);
    });

    describe("a field that is nested under the value of an earlier field", () => {
        type Nested = Variant & Record<string, Variant & Record<string, Variant>>;
        const text = (value: string) => new Variant({ dataType: DataType.String, value });

        /** the names that are added to the objects that all variants share, and the ones that are replaced */
        function changesOfSharedObjects(action: () => void): string[] {
            const shared: object[] = [Variant, Variant.prototype.encode, StatusCodes.Good];
            for (let o = Variant.prototype; o; o = Object.getPrototypeOf(o)) {
                shared.push(o);
            }
            const before = shared.map((o) => Object.getOwnPropertyDescriptors(o) as Record<string, PropertyDescriptor>);
            const changes: string[] = [];
            try {
                action();
            } finally {
                shared.forEach((o, i) => {
                    for (const name of Object.getOwnPropertyNames(o)) {
                        const was = Object.hasOwn(before[i], name) ? before[i][name] : undefined;
                        const is = Object.getOwnPropertyDescriptor(o, name);
                        if (was?.value === is?.value && was?.get === is?.get) continue;
                        changes.push(name);
                        // put the object back, so that a failure does not change the other tests
                        if (was) {
                            Object.defineProperty(o, name, was);
                        } else {
                            Reflect.deleteProperty(o, name);
                        }
                    }
                });
            }
            return changes;
        }

        it("is a property of this value", () => {
            const active = new Variant({ dataType: DataType.LocalizedText, value: { text: "Active" } });
            const data = fieldsToJson(["ActiveState", "ActiveState.Id"], [active, v2]);
            should(data.activeState).equal(active);
            should((data.activeState.value as unknown as { text: string }).text).equal("Active");
            should(data.activeState.id).equal(v2);
        });

        it("can have nested fields too, also when an intermediate field is missing", () => {
            const data = fieldsToJson(
                ["A", "A.B", "A.B.C", "A.D.E"],
                [text("a"), text("b"), text("c"), text("e")]
            ) as unknown as Nested;
            should(data.a.value).equal("a");
            should(data.a.b.value).equal("b");
            should((data.a.b as unknown as Nested).c.value).equal("c");
            should((data.a.d as unknown as Nested).e.value).equal("e");
        });

        it("keeps the last value of a field that comes twice", () => {
            const data = fieldsToJson(["A", "A.B", "A.B"], [text("a"), text("1"), text("2")]) as unknown as Nested;
            should(data.a.b.value).equal("2");
        });

        for (const name of [
            "__proto__.other",
            "__proto__.__proto__.other",
            "__proto__.__proto__.__proto__.other",
            "__proto__.encode",
            "constructor.other",
            "constructor.prototype.other",
            "Encode.other",
            "Value.other"
        ]) {
            it(`changes only this value: A.${name}`, () => {
                const a = new Variant({ dataType: DataType.StatusCode, value: StatusCodes.Good });
                let data: Nested | undefined;
                const changes = changesOfSharedObjects(() => {
                    data = fieldsToJson(["A", `A.${name}`, "B"], [a, text("x"), text("b")]) as unknown as Nested;
                });
                should(changes).eql([]);
                should(data?.a).equal(a);
                should(data?.b.value).equal("b");
            });
        }

        for (const name of ["__proto__", "constructor", "Encode", "ToString", "Value", "DataType", "DataType.Other"]) {
            it(`keeps the members of the variant: A.${name}`, () => {
                const a = text("a");
                const members = Object.keys(a);
                const data = fieldsToJson(["A", `A.${name}`, "B"], [a, text("x"), text("b")]) as unknown as Nested;
                should(data.a).equal(a);
                should(Object.getPrototypeOf(a)).equal(Variant.prototype);
                should(Object.keys(a)).eql(members);
                should(a.toString()).equal(text("a").toString());
                should(data.b.value).equal("b");
            });
        }
    });
});

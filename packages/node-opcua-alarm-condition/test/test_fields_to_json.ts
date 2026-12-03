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

    it("still returns when there are more fields than event fields", () => {
        const data = fieldsToJson(["Severity", "Message"], [v1]) as unknown as Record<string, unknown>;
        should(data.severity).equal(v1);
        // the missing value is undefined, not null: the key is kept
        should(Object.keys(data).sort()).eql(["message", "severity"]);
        should(data.message).eql(undefined);
    });
});

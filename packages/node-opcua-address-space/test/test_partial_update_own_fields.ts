import type { ExtensionObject } from "node-opcua-extension-object";
import { nodesets } from "node-opcua-nodesets";
import { DataType } from "node-opcua-variant";
import should from "should";

import { AddressSpace, type UAVariable } from "../dist/api/index.js";
import { generateAddressSpace } from "../nodeJS.js";

interface PartialUpdate {
    updateExtensionObjectPartial(partial: Record<string, unknown>): ExtensionObject;
    incrementExtensionObjectPartial(path: string | string[]): void;
}

const key = "partialUpdateMarker";

describe("partial update of a bound structure: own fields only", () => {
    let addressSpace: AddressSpace;
    let variable: UAVariable & PartialUpdate;
    let counter = 0;

    before(async () => {
        addressSpace = AddressSpace.create();
        await generateAddressSpace(addressSpace, [nodesets.standard]);
        addressSpace.registerNamespace("urn:partial-update");
    });
    after(() => {
        addressSpace.dispose();
    });

    function bind(dataTypeName: string, value: Record<string, unknown>) {
        const dataType = addressSpace.findDataType(dataTypeName)!;
        const v = addressSpace.getOwnNamespace().addVariable({
            browseName: `Sample${counter++}`,
            dataType: dataType.nodeId,
            organizedBy: addressSpace.rootFolder.objects
        });
        v.bindExtensionObject(addressSpace.constructExtensionObject(dataType, value));
        return v as unknown as UAVariable & PartialUpdate;
    }
    beforeEach(() => {
        variable = bind("BuildInfo", { productName: "initial", buildNumber: "1" });
    });

    const shared = [Object.prototype, Function.prototype] as unknown as Record<string, unknown>[];
    afterEach(() => {
        for (const p of shared) delete p[key];
    });
    function sharedPrototypesShouldBeUnchanged() {
        for (const p of shared) Object.hasOwn(p, key).should.eql(false);
    }

    const current = (v: UAVariable) => v.readValue().value.value as Record<string, unknown>;

    const forms: [string, (json: string) => void][] = [
        ["updateExtensionObjectPartial", (json) => void variable.updateExtensionObjectPartial(JSON.parse(json))],
        [
            "setValueFromSource",
            (json) => variable.setValueFromSource({ dataType: DataType.ExtensionObject, value: JSON.parse(json) })
        ]
    ];
    for (const [name, update] of forms) {
        it(`${name}: updates the fields and keeps the type of the structure`, () => {
            const proto = Object.getPrototypeOf(variable.$extensionObject);
            update(`{"__proto__":{"a":{}},"a":{"__proto__":{"${key}":"x"}},"productName":"changed"}`);
            sharedPrototypesShouldBeUnchanged();
            should(current(variable).productName).eql("changed");
            should(current(variable).buildNumber).eql("1");
            Object.getPrototypeOf(variable.$extensionObject).should.equal(proto);
        });
        it(`${name}: a value that replaces a field is not followed further than its own fields`, () => {
            update('{"buildDate":{}}');
            update(`{"buildDate":{"__proto__":{"${key}":"x"}}}`);
            sharedPrototypesShouldBeUnchanged();
        });
        it(`${name}: an inherited method is not a field`, () => {
            update(`{"toString":{"__proto__":{"${key}":"x"}}}`);
            sharedPrototypesShouldBeUnchanged();
        });
    }

    it("incrementExtensionObjectPartial: refuses a path that is not made of fields", () => {
        for (const path of [`buildDate.__proto__.__proto__.${key}`, `__proto__.${key}`, `buildDate.constructor.${key}`]) {
            (() => variable.incrementExtensionObjectPartial(path)).should.throw(/not a field/);
            (() => variable.incrementExtensionObjectPartial(path.split("."))).should.throw(/not a field/);
            sharedPrototypesShouldBeUnchanged();
        }
    });

    it("incrementExtensionObjectPartial: increments a nested field and does not modify the path of the caller", () => {
        const v = bind("SessionDiagnosticsDataType", {});
        const path = ["totalRequestCount", "totalCount"];
        v.incrementExtensionObjectPartial(path);
        v.incrementExtensionObjectPartial(path);
        v.incrementExtensionObjectPartial("totalRequestCount.totalCount");
        path.should.eql(["totalRequestCount", "totalCount"]);
        (current(v).totalRequestCount as { totalCount: number }).totalCount.should.eql(3);
    });
});

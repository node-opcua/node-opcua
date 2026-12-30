import type { DataValue } from "node-opcua-data-value";
import { describeWithLeakDetector as describe } from "node-opcua-leak-detector";
import { StatusCodes } from "node-opcua-status-code";
import { DataType } from "node-opcua-variant";
import should from "should";

import { AddressSpace, type UAVariable } from "../dist/api/index.js";
import { create_minimalist_address_space_nodeset } from "../testHelpers.js";

const ONE_HOUR = 60 * 60 * 1000;
// the server clock and Date.now() can differ by a few ms; the source clocks used here are one hour off
const TOLERANCE = 1000;

// issue #1386
// the source timestamp belongs to the application; the server timestamp is the time the server received the
// value (OPC 10000-4 7.11.4), so it comes from the server clock whatever the source clock says
describe("UAVariable#setValueFromSource with a source timestamp (#1386)", () => {
    let addressSpace: AddressSpace;
    let variable: UAVariable;
    before(() => {
        addressSpace = AddressSpace.create();
        create_minimalist_address_space_nodeset(addressSpace);
        variable = addressSpace.registerNamespace("Private").addVariable({ browseName: "Flow", dataType: "Double" });
    });
    after(() => {
        addressSpace.dispose();
    });

    // sets a value, and checks the one the variable holds and the one its observers receive
    function setAndCheck(value: number, sourceTimestamp?: Date) {
        const notified: DataValue[] = [];
        const onChange = (dataValue: DataValue) => notified.push(dataValue);
        variable.on("value_changed", onChange);
        const before = Date.now();
        variable.setValueFromSource({ dataType: DataType.Double, value }, StatusCodes.Good, sourceTimestamp);
        const after = Date.now();
        variable.removeListener("value_changed", onChange);

        should(notified.length).eql(1);
        for (const dataValue of [variable.readValue(), notified[0]]) {
            should(dataValue.value.value).eql(value);
            if (sourceTimestamp) {
                should(dataValue.sourceTimestamp?.getTime()).eql(sourceTimestamp.getTime(), "source timestamp");
            } else {
                should(dataValue.sourceTimestamp?.getTime()).be.within(before - TOLERANCE, after + TOLERANCE, "source timestamp");
            }
            should(dataValue.serverTimestamp?.getTime()).be.within(
                before - TOLERANCE,
                after + TOLERANCE,
                `server timestamp is ${Number(dataValue.serverTimestamp) - before} ms off the server clock`
            );
        }
    }

    it("stamps both timestamps with the server clock when no source timestamp is given", () => {
        setAndCheck(1);
    });

    it("stamps the server timestamp with the server clock when the source clock is behind", () => {
        setAndCheck(2, new Date(Date.now() - ONE_HOUR));
    });

    it("stamps the server timestamp with the server clock when the source clock is ahead", () => {
        setAndCheck(3, new Date(Date.now() + ONE_HOUR));
    });
});

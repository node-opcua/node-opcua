import { get_mini_nodeset_filename } from "node-opcua-address-space/testHelpers.js";
import { DataValue } from "node-opcua-data-value";
import { ReadValueId } from "node-opcua-types";
import { DataType } from "node-opcua-variant";
import should from "should";
import { ServerEngine } from "../source/index.js";

// A plain describe, not describeWithLeakDetector: that one swaps setTimeout, which makes
// getCurrentClock() answer with a new object each time, and the defect pinned here is the one of the
// ordinary clock, a single object whose timestamp is replaced on every call.
describe("ServerEngine - refreshValues - maxAge of a Read of several Variables", () => {
    let engine: ServerEngine;
    const calls: Record<string, number> = { Stale: 0, Fresh1: 0, Fresh2: 0 };

    before((done) => {
        engine = new ServerEngine();
        engine.initialize({ nodeset_filename: get_mini_nodeset_filename() }, () => {
            const namespace = engine.addressSpace?.getOwnNamespace();
            if (!namespace) {
                throw new Error("addressSpace is null");
            }
            // a value held since `serverTimestamp`, as an earlier refresh would have left it
            const bound = (name: string, serverTimestamp: Date) => {
                const variable = namespace.addVariable({ browseName: name, nodeId: `s=${name}`, dataType: "Double" });
                variable.bindVariable({
                    refreshFunc: (callback: (err: Error | null, dataValue?: DataValue) => void) => {
                        calls[name] += 1;
                        const until = Date.now() + 30;
                        while (Date.now() < until) {
                            /* the clock read by this refresh is later than the timestamps the others hold */
                        }
                        callback(null, new DataValue({ value: { dataType: DataType.Double, value: 1 } }));
                    }
                });
                (variable as unknown as { _internal_set_dataValue(d: DataValue, c: null): void })._internal_set_dataValue(
                    new DataValue({
                        value: { dataType: DataType.Double, value: 1 },
                        serverTimestamp,
                        sourceTimestamp: serverTimestamp
                    }),
                    null
                );
            };
            bound("Stale", new Date(Date.now() - 3600_000));
            bound("Fresh1", new Date(Date.now() - 20));
            bound("Fresh2", new Date(Date.now() - 20));
            done();
        });
    });
    after(async () => {
        await engine.shutdown();
    });

    it("a maxAge holds for every Variable of a Read, not only the first one", () => {
        // the stale one is first, and its refresh function takes the clock past the timestamps of the
        // others: a clock kept as getCurrentClock() handed it out, shared with that refresh, lost the
        // maxAge for every Variable after it
        let values: DataValue[] | undefined;
        engine.refreshValues(
            ["Stale", "Fresh1", "Fresh2"].map((name) => new ReadValueId({ nodeId: `ns=1;s=${name}` })),
            5000,
            (err, dataValues) => {
                should(err).eql(null);
                values = dataValues;
            }
        );
        should(values?.length).eql(3);
        should({ stale: calls.Stale, fresh1: calls.Fresh1, fresh2: calls.Fresh2 }).eql({ stale: 1, fresh1: 0, fresh2: 0 });
    });
});

import { type AddressSpace, type CompactAddressSpace, SessionContext } from "node-opcua-address-space";
import type { ApplicationVariableBinding, BindVariableOptions, IApplicationVariable } from "node-opcua-address-space-base";
import type { VariableBinding } from "node-opcua-address-space-store";
import { DataValue } from "node-opcua-data-value";
import { nodesets } from "node-opcua-nodesets";
import { StatusCodes } from "node-opcua-status-code";
import { DataType, Variant } from "node-opcua-variant";
import should from "should";
import { ServerEngine } from "../dist/server_engine.js";

const double = (value: number) => new Variant({ dataType: DataType.Double, value });

/**
 * one Variable of one address space, held as what application code sees of it, together with the
 * two operations the interface deliberately leaves out: the asynchronous read and the write. Each
 * is closed over its own concrete node, so nothing in a test below needs a cast to reach them.
 */
interface Subject {
    variable: IApplicationVariable;
    read: () => Promise<DataValue>;
    write: (dataValue: DataValue) => Promise<void>;
}

describe("IApplicationVariable: the binding options both kinds of Variable honour in full", function () {
    this.timeout(60000);
    let engine: ServerEngine;
    let compact: CompactAddressSpace;
    let ns: number;
    let counter = 0;

    before((done) => {
        engine = new ServerEngine({ applicationUri: "urn:test:compact:application-variable" });
        engine.initialize({ nodeset_filename: nodesets.standard, compactAddressSpace: true }, () => {
            compact = engine.compactAddressSpace as CompactAddressSpace;
            ns = engine.registerCompactNamespace("urn:test:compact:application-variable");
            done();
        });
    });
    after(async () => {
        await engine.shutdown();
    });

    const kinds: [string, () => Subject][] = [
        [
            "node objects",
            () => {
                const concrete = (engine.addressSpace as AddressSpace).getOwnNamespace().addVariable({
                    browseName: `Node_${++counter}`,
                    dataType: "Double",
                    accessLevel: "CurrentRead | CurrentWrite",
                    userAccessLevel: "CurrentRead | CurrentWrite"
                });
                return {
                    variable: concrete,
                    read: () => concrete.readValueAsync(null),
                    write: async (dataValue) => {
                        await concrete.writeValue(SessionContext.defaultContext, dataValue);
                    }
                };
            }
        ],
        [
            "compact",
            () => {
                const browseName = `Compact_${++counter}`;
                const concrete = compact.addVariable({
                    nodeId: `ns=${ns};s=${browseName}`,
                    browseName,
                    organizedBy: compact.findNode("ns=0;i=85") as never,
                    dataType: "ns=0;i=11" as never
                });
                return {
                    variable: concrete,
                    read: () =>
                        new Promise<DataValue>((resolve, reject) =>
                            concrete.readValueAsync(null, (err, dataValue) => (err ? reject(err) : resolve(dataValue as DataValue)))
                        ),
                    write: async (dataValue) => {
                        concrete.writeValue(dataValue);
                    }
                };
            }
        ]
    ];

    it("each form of ApplicationVariableBinding is assignable to both concrete option types", () => {
        const getterBinding: ApplicationVariableBinding = { get: () => double(1) };
        const asNodeObjects1: BindVariableOptions = getterBinding;
        const asCompact1: VariableBinding = getterBinding;

        const timestampedBinding: ApplicationVariableBinding = {
            timestamped_get: async () => new DataValue({ value: double(1) })
        };
        const asNodeObjects2: BindVariableOptions = timestampedBinding;
        const asCompact2: VariableBinding = timestampedBinding;

        const refreshBinding: ApplicationVariableBinding = {
            refreshFunc: (callback) => callback(null, new DataValue({ value: double(1) }))
        };
        const asNodeObjects3: BindVariableOptions = refreshBinding;
        const asCompact3: VariableBinding = refreshBinding;

        for (const x of [asNodeObjects1, asCompact1, asNodeObjects2, asCompact2, asNodeObjects3, asCompact3]) should.exist(x);
    });

    for (const [kind, make] of kinds) {
        describe(kind, () => {
            it("a getter that answers at once is called through", () => {
                const { variable } = make();
                let calls = 0;
                variable.bindVariable({
                    get: () => {
                        calls++;
                        return double(11);
                    }
                });
                const dataValue = variable.readValue();
                should(calls).be.greaterThan(0);
                should(dataValue.statusCode).eql(StatusCodes.Good);
                should(dataValue.value.value).eql(11);
            });

            it("a setter is called through, with the value written", async () => {
                const { variable, write } = make();
                let written: Variant | undefined;
                variable.bindVariable({
                    get: () => double(11),
                    set: (value) => {
                        written = value;
                        return StatusCodes.Good;
                    }
                });
                await write(new DataValue({ value: double(44) }));
                should(written).not.eql(undefined);
                should(written?.value).eql(44);
            });

            it("an asynchronous timestamped getter is called through", async () => {
                const { variable, read } = make();
                let calls = 0;
                variable.bindVariable({
                    timestamped_get: async () => {
                        calls++;
                        return new DataValue({ value: double(22), sourceTimestamp: new Date() });
                    }
                });
                // the node objects call the getter once at bind time: what matters is the read calling it again
                const before = calls;
                const dataValue = await read();
                should(calls).be.greaterThan(before);
                should(dataValue.statusCode).eql(StatusCodes.Good);
                should(dataValue.value.value).eql(22);
            });

            it("a refresh function is called through", async () => {
                const { variable, read } = make();
                let calls = 0;
                variable.bindVariable({
                    refreshFunc: (callback) => {
                        calls++;
                        callback(null, new DataValue({ value: double(33), sourceTimestamp: new Date() }));
                    }
                });
                const before = calls;
                const dataValue = await read();
                should(calls).be.greaterThan(before);
                should(dataValue.statusCode).eql(StatusCodes.Good);
                should(dataValue.value.value).eql(33);
            });

            it("binding twice without overwrite is refused", () => {
                const { variable } = make();
                variable.bindVariable({ get: () => double(1) });
                should(() => variable.bindVariable({ get: () => double(2) })).throw();
                should(variable.readValue().value.value).eql(1);
            });

            it("binding twice with overwrite makes the second binding answer", () => {
                const { variable } = make();
                variable.bindVariable({ get: () => double(1) });
                variable.bindVariable({ get: () => double(2) }, true);
                should(variable.readValue().value.value).eql(2);
            });
        });
    }
});

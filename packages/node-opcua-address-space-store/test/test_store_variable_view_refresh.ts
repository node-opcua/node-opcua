import { NodeClass } from "node-opcua-data-model";
import { DataValue } from "node-opcua-data-value";
import { getCurrentClock } from "node-opcua-date-time";
import { resolveNodeId } from "node-opcua-nodeid";
import { StatusCodes } from "node-opcua-status-code";
import { DataType, Variant } from "node-opcua-variant";
import should from "should";
import { StoreAddressSpace, type StoreVariableView } from "../source/index.js";
import { MAX_JOINED_READS, MAX_REFRESH_WAIT } from "../source/views/store_variable_view.js";

describe("StoreVariableView#readValueAsync", () => {
    let space: StoreAddressSpace;
    let calls: number;
    let variable: StoreVariableView;
    let hanging: Array<(err: Error | null, dataValue?: DataValue) => void>;

    const double = (value: number) => new DataValue({ value: new Variant({ dataType: DataType.Double, value }) });

    beforeEach(() => {
        space = new StoreAddressSpace({ expectedNodes: 64 });
        space.registerNamespace("http://opcfoundation.org/UA/");
        space.registerNamespace("urn:test:refresh");
        // the two nodes addVariable resolves: the DataType and the type definition. No nodeset is
        // loaded, this package does not depend on the one that reads them.
        const bare = (id: string, nodeClass: NodeClass, browseName: string) =>
            space.store.addNode({ nodeId: resolveNodeId(id), nodeClass, browseName, browseNameNamespace: 0 });
        bare("ns=0;i=11", NodeClass.DataType, "Double");
        bare("ns=0;i=63", NodeClass.VariableType, "BaseDataVariableType");
        calls = 0;
        hanging = [];
        variable = space.addVariable({ browseName: "V", dataType: "Double", value: { dataType: DataType.Double, value: 1 } });
    });

    describe("a binding that never answers", () => {
        it("bounds the reads that wait for it, and answers the others BadTooManyOperations", () => {
            variable.bindVariable({
                refreshFunc: (cb) => {
                    calls += 1;
                    hanging.push(cb);
                }
            });
            const answers: Array<DataValue | undefined> = [];
            for (let i = 0; i < MAX_JOINED_READS + 5; i++) {
                variable.readValueAsync(null, (_err, dataValue) => answers.push(dataValue));
            }
            // the read that began the refresh, and MAX_JOINED_READS that joined it, are waiting
            should(calls).eql(1, "one refresh in flight");
            should(answers.length).eql(4, "the four reads past the cap were answered at once");
            for (const dataValue of answers) {
                should(dataValue?.statusCode).eql(StatusCodes.BadTooManyOperations);
            }
            // more reads do not grow the pending list: each is answered, none queued
            variable.readValueAsync(null, (_err, dataValue) => answers.push(dataValue));
            should(answers.length).eql(5);

            // when the binding finally answers, the waiting reads are all released
            hanging[0](null, double(7));
            should(answers.length).eql(5 + MAX_JOINED_READS + 1);
            should(answers[answers.length - 1]?.value.value).eql(7);
        });
    });

    describe("a refresh that is given up on", () => {
        it("tells the reads that waited, calls the binding again, and drops the answer of the old one", () => {
            // a refreshFunc that never calls back used to cost its Variable every read of the
            // process: the reads joined until there were MAX_JOINED_READS of them, and every read
            // after that was answered BadTooManyOperations, with nothing to bring it back. What
            // brings it back is the AGE of the refresh, read off the clock the read carries, so no
            // read has to count the others.
            variable.bindVariable({
                refreshFunc: (cb) => {
                    calls += 1;
                    hanging.push(cb);
                }
            });
            const answers: Array<DataValue | undefined> = [];
            const read = (at: number) =>
                variable.readValueAsync(null, (_err, dataValue) => answers.push(dataValue), {
                    timestamp: new Date(at),
                    picoseconds: 0
                });
            const start = 1_700_000_000_000;
            read(start);
            read(start + 10);
            should(calls).eql(1, "the second read joined the refresh of the first");
            should(answers.length).eql(0, "both are waiting for the binding");

            read(start + MAX_REFRESH_WAIT);
            should(answers.length).eql(2, "the two reads that waited were told");
            should(answers[0]?.statusCode).eql(StatusCodes.BadTimeout);
            should(answers[1]?.statusCode).eql(StatusCodes.BadTimeout);
            should(calls).eql(2, "and the read that found the refresh too old called the binding itself");

            // the binding of the refresh that was given up on answers after all: nothing waits for
            // it, and what it says is not stored over the value the Variable holds
            hanging[0](null, double(7));
            should(answers.length).eql(2);
            should(variable.readValue(null).value.value).eql(1, "the value from before the refresh");

            // the refresh in flight is the second one, and it answers the read that started it
            hanging[1](null, double(9));
            should(answers.length).eql(3);
            should(answers[2]?.value.value).eql(9);
        });
    });

    describe("the clock of the read", () => {
        it("does not stamp a value before the SourceTimestamp its binding gave it", () => {
            // a binding that stamps the value when it answers, later than the clock of the read: the
            // clock of the read is a whole second behind, as the last Variable of a slow Read would be.
            // It stamps from getCurrentClock(), the clock the store compares against: `new Date()` is
            // another time base, about a millisecond apart, which is not what this test is about
            variable.bindVariable({
                timestampedGet: () => {
                    calls += 1;
                    const dataValue = double(3);
                    dataValue.sourceTimestamp = getCurrentClock().timestamp;
                    return dataValue;
                }
            });
            const readClock = { timestamp: new Date(Date.now() - 1000), picoseconds: 0 };
            let answered: DataValue | undefined;
            variable.readValueAsync(
                null,
                (_err, dataValue) => {
                    answered = dataValue;
                },
                readClock
            );
            should(calls).eql(1);
            should(answered).be.instanceOf(DataValue);
            const refreshed = answered as DataValue;
            const source = refreshed.sourceTimestamp as Date;
            const server = refreshed.serverTimestamp as Date;
            should(server.getTime() >= source.getTime()).eql(
                true,
                `the ServerTimestamp ${server.toISOString()} is not before the SourceTimestamp ${source.toISOString()}`
            );
            should(server.getTime()).not.eql(readClock.timestamp.getTime(), "it is not the clock of the read");
        });

        it("stamps a value that carries no SourceTimestamp with the clock of the read", () => {
            variable.bindVariable({
                refreshFunc: (cb) => {
                    calls += 1;
                    cb(null, double(4));
                }
            });
            const readClock = { timestamp: new Date(Date.now() - 1000), picoseconds: 0 };
            let answered: DataValue | undefined;
            variable.readValueAsync(
                null,
                (_err, dataValue) => {
                    answered = dataValue;
                },
                readClock
            );
            should(answered).be.instanceOf(DataValue);
            const refreshed = answered as DataValue;
            should((refreshed.serverTimestamp as Date).getTime()).eql(readClock.timestamp.getTime());
            should((refreshed.sourceTimestamp as Date).getTime()).eql(readClock.timestamp.getTime());
        });
    });

    describe("the notBefore gate", () => {
        it("refreshes when the value was stored in the very millisecond of notBefore, and keeps one stored later", () => {
            variable.bindVariable({
                refreshFunc: (cb) => {
                    calls += 1;
                    cb(null, double(calls + 100));
                }
            });
            const stamp = 1_700_000_000_000;
            const index = variable.index;
            const values = space.store.values;
            // a stored Good value, as a refresh leaves it: no picoseconds
            values.setScalar(index, DataType.Double, 5, 0, stamp, stamp);
            variable.readValueAsync(null, () => undefined, undefined, { timestamp: new Date(stamp), picoseconds: 1 });
            should(calls).eql(1, "the same millisecond, and picoseconds the value cannot match: refreshed");

            values.setScalar(index, DataType.Double, 5, 0, stamp, stamp + 1);
            let answered: DataValue | undefined;
            variable.readValueAsync(
                null,
                (_err, dataValue) => {
                    answered = dataValue;
                },
                undefined,
                { timestamp: new Date(stamp), picoseconds: 1 }
            );
            should(calls).eql(1, "a millisecond later: handed out, the binding is not called");
            should(answered?.value.value).eql(5);

            variable.readValueAsync(null, () => undefined);
            should(calls).eql(2, "no notBefore: always called");
        });
    });
});

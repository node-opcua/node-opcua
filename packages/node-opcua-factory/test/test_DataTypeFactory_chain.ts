import { coerceNodeId } from "node-opcua-nodeid";
import should from "should";
import { DataTypeFactory } from "../dist/index.js";

// The factories of a server with many namespaces: each one falls back to all the factories built
// before it, so a factory deep in the chain reaches the first ones through an exponential number of paths.
function makeChain(length: number): DataTypeFactory[] {
    const factories: DataTypeFactory[] = [];
    for (let i = 0; i < length; i++) {
        factories.push(new DataTypeFactory([...factories]));
    }
    return factories;
}

describe("DataTypeFactory with a long chain of fallback factories", function (this: Mocha.Suite) {
    // a lookup that follows every path takes about 6 s for a chain of 27 (twice as long per factory
    // added), then fails on this timeout; visiting each factory once takes no time
    this.timeout(1000);
    const factories = makeChain(27);
    const last = factories[factories.length - 1];

    it("returns null at once for a DataType no factory knows", () => {
        should(last.getStructureInfoForDataType(coerceNodeId("ns=27;i=4242"))).eql(null);
    });
    it("answers at once for an enumeration or a structure name no factory knows", () => {
        should(last.hasEnumeration("NoSuchEnumeration")).eql(false);
        should(() => last.getEnumeration("NoSuchEnumeration")).throw(/Cannot find enumeration/);
        should(last.hasStructureByTypeName("NoSuchStructure")).eql(false);
        should(() => last.getStructureInfoByTypeName("NoSuchStructure")).throw(/Cannot find StructureType constructor/);
    });
});

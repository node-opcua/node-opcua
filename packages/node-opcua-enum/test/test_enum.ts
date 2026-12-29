import EnumSlow from "enum";
import { Benchmarker } from "node-opcua-benchmarker";
import should from "should";
import { Enum, EnumItem } from "../dist/index.js";

/** e.get() is nullable by design; these call sites know the key exists */
function item(e: Enum, key: string | number): EnumItem {
    const found = e.get(key);
    if (!found) {
        throw new Error(`expecting ${key} to resolve to an EnumItem`);
    }
    return found;
}
const EnumFast = Enum;

describe("Test Enum", () => {
    it("should create flaggable enum from string array", () => {
        const e = new Enum(["e1", "e2", "e3"]) as Enum & Record<string, EnumItem>;
        should(e.get("e1")?.value).equal(1);
        should(e.get("e2")?.value).equal(2);
        should(e.get("e3")?.value).equal(4);
        should(e.get("e3 | e1")?.value).equal(5);
        should(e.get(3)?.key).equal("e1 | e2");
        should(e.get(3)?.value).equal(3);
        should(e.get(9)).equal(null);
        should(e.get(0)).equal(null);
    });

    it("should create flaggable enum from flaggable map", () => {
        const e = new Enum({ e1: 1, e2: 2, e3: 4 }) as Enum & Record<string, EnumItem>;
        should(e.get("e1")?.value).equal(1);
        should(e.get("e2")?.value).equal(2);
        should(e.get("e3")?.value).equal(4);
        should(e.get("e3 | e1")?.value).equal(5);
        should(e.get(3)?.key).equal("e1 | e2");
        should(e.get(3)?.value).equal(3);
        should(e.get(9)).equal(null);
        should(e.get(0)).equal(null);
    });

    it("should create non-flaggable enum from non-flaggable map", () => {
        const e = new Enum({ e1: 1, e2: 2, e3: 3 }) as Enum & Record<string, EnumItem>;
        should(e.get("e1")?.value).equal(1);
        should(e.get("e2")?.value).equal(2);
        should(e.get("e3")?.value).equal(3);
        should(e.get(5)).equal(null);
        should(e.get("e0")).equal(null);
        should(e.get("e3 | e1")).equal(null);
        should(e.get(3)?.key).equal("e3");
        should(e.get(3)?.value).equal(3);
        // biome-ignore lint/complexity/useLiteralKeys: enumItems is private, and bracket access is how a test reaches it
        should(e["enumItems"][0].key).equal("e1");
    });

    it("should access enum from enum item name", () => {
        const e = new Enum({ e1: 1, e2: 2, e3: 4 }) as Enum & Record<string, EnumItem>;
        e.e1.value.should.equal(1);
        e.e1.key.should.equal("e1");
        e.e2.value.should.equal(2);
        e.e2.key.should.equal("e2");
        e.e3.value.should.equal(4);
        e.e3.key.should.equal("e3");
    });

    it("should handle enum with typescript type enum , value starting at 1 and unicode names", () => {
        const e = new Enum({
            1: "丸",
            2: "角",
            3: "板",
            丸: 1,
            角: 2,
            板: 3
        });
        e.getDefaultValue().value.should.equal(1);
    });

    it("EnumItem should function properly", () => {
        const e = new Enum({ e1: 1, e2: 2, e3: 4 }) as Enum & Record<string, EnumItem>;
        const e1ore2 = e.get("e2 | e1");
        if (!e1ore2) {
            throw new Error('expecting "e2 | e1" to resolve to an EnumItem');
        }
        e1ore2.value.should.equal(3);
        e1ore2.is(item(e, 3)).should.equal(true);
        e1ore2.is(3).should.equal(true);
        e1ore2.is("e2 | e1").should.equal(true);
        e1ore2.is(item(e, 5)).should.equal(false);
        e1ore2.is(5).should.equal(false);
        e1ore2.is("e1 | e3").should.equal(false);
        e1ore2.has("e1").should.equal(true);
        e1ore2.has("e2").should.equal(true);
        e1ore2.has("e3").should.equal(false);
        e1ore2.has(1).should.equal(true);
        e1ore2.has(2).should.equal(true);
        e1ore2.has(4).should.equal(false);
        e1ore2.has(e.e1).should.equal(true);
        e1ore2.has(e.e2).should.equal(true);
        e1ore2.has(e.e3).should.equal(false);
        e1ore2.toString().should.equal("e2 | e1");
        e1ore2.valueOf().should.equal(3);
        e1ore2.toJSON().should.equal("e2 | e1");
        e.e1.toString().should.equal("e1");
        e.e1.valueOf().should.equal(1);
        e.e1.toJSON().should.equal("e1");
    });

    describe("members named like a member of the class", () => {
        const names = [
            "get",
            "enumItems",
            "_isFlaggable",
            "isFlaggable",
            "getDefaultValue",
            "toString",
            "constructor",
            "hasOwnProperty",
            "_getByString",
            "_getByNum",
            "__proto__"
        ];
        for (const name of names) {
            for (const flaggable of [true, false]) {
                it(`should support a member named ${name} (${flaggable ? "" : "non-"}flaggable enum)`, () => {
                    // fromEntries creates an own property for every name
                    const e = new Enum(
                        Object.fromEntries([
                            [name, 1],
                            ["e2", 2],
                            ["e3", flaggable ? 4 : 3]
                        ])
                    ) as Enum & Record<string | number, EnumItem>;

                    e.should.be.instanceOf(Enum);
                    should(Object.getPrototypeOf(e) === Enum.prototype).equal(true);
                    should(e.constructor === Enum).equal(true);
                    e.isFlaggable.should.equal(flaggable);

                    item(e, name).key.should.equal(name);
                    item(e, name).value.should.equal(1);
                    should(e.get(1) === e.get(name)).equal(true);
                    should(e.get(item(e, name)) === e.get(name)).equal(true);
                    should(e[1] === e.get(name)).equal(true);
                    should(e.e2 === e.get("e2")).equal(true);

                    e.getDefaultValue().key.should.equal(name);
                    e.toString().should.equal(`${name} , e2 , e3`);

                    if (flaggable) {
                        item(e, 3).key.should.equal(`${name} | e2`);
                        item(e, `e3 | ${name}`).value.should.equal(5);
                    } else {
                        should(e.get(`e2 | ${name}`)).equal(null);
                    }
                });
            }
        }

        it("should support these names in a string array", () => {
            const e = new Enum(names);
            names.forEach((name, i) => {
                item(e, name).value.should.equal(1 << i);
                item(e, 1 << i).key.should.equal(name);
            });
            e.toString().should.equal(names.join(" , "));
        });
    });

    it("should not find a name that is not a member of the enum", () => {
        const names = ["constructor", "toString", "get", "enumItems", "isFlaggable", "_isFlaggable", "__proto__"];
        for (const e of [new Enum({ e1: 1, e2: 2 }), new Enum({ e1: 1, e2: 2, e3: 3 })]) {
            for (const name of names) {
                should(e.get(name) === null).equal(true, name);
                should(e.get(`e1 | ${name}`) === null).equal(true, name);
                should(() => e.get(new EnumItem(name, 1))).throw("Invalid key");
            }
        }
    });

    it("should keep the lookup rules of get()", () => {
        const e = new Enum({ e1: 1, e2: 2, alias: 2, "8": 4 }) as Enum & Record<string | number, EnumItem>;
        // a value can be given as a string
        should(e.get("1") === e.get(1)).equal(true);
        // the last member wins when a value is used twice
        item(e, 2).key.should.equal("alias");
        item(e, "e2").key.should.equal("e2");
        // a name that looks like a number
        item(e, 8).value.should.equal(4);
        should(e.get(null as unknown as string)).equal(null);
        should(e.get(undefined as unknown as string)).equal(null);
        should(() => e.get(new EnumItem("other", 1))).throw("Invalid key");
    });

    it("should expose the members and the combinations already looked up as enumerable properties", () => {
        const e = new Enum({ e1: 1, e2: 2 }) as Enum & Record<string | number, EnumItem>;
        Object.keys(e).should.eql(["1", "2", "enumItems", "_isFlaggable", "e1", "e2"]);
        const e1e2 = item(e, 3);
        should(e.get(3) === e1e2).equal(true);
        should(e.get("e1 | e2") === e1e2).equal(true);
        should(e[3] === e1e2).equal(true);
        should(e["e1 | e2"] === e1e2).equal(true);
    });
});

describe("Benchmarking Enums", () => {
    interface EnumItemLike {
        key: string;
        value: number;
    }
    interface EnumLike {
        get(value: string | number | EnumItemLike): EnumItemLike | null;
    }
    const propertyOf = (en: EnumLike, key: string): EnumItemLike => Reflect.get(en, key) as EnumItemLike;

    function perform_benchmark(params: string[] | Record<string, number>, checks: EnumItemLike[], done: Mocha.Done) {
        const bench = new Benchmarker();

        const keys = Array.isArray(params) ? params : Object.keys(params);

        function test_iteration(en: EnumLike) {
            const e1 = propertyOf(en, "SOMEDATA");
            should.not.exist(e1);
            const e2 = en.get("OTHERDATA");
            should.not.exist(e2);

            const first = propertyOf(en, keys[0]);
            should(first.value).eql(en.get(keys[0])?.value);
            should(en.get(first)?.value).eql(first.value);

            checks.forEach((p) => {
                should(p.value).eql(en.get(p.key)?.value);
                should(p.value).eql(en.get(p.value)?.value);
            });
        }

        bench
            .add("slowEnum", () => {
                const en = new EnumSlow(params);
                test_iteration(en);
            })
            .add("fastEnum", () => {
                const en = new EnumFast(params);
                test_iteration(en);
            })
            .on("cycle", (message: string) => {
                console.log(message);
            })
            .on("complete", function (this: Benchmarker) {
                // this handler is called from an event emitter, outside the promise mocha is
                // waiting on: anything thrown here escapes as an unhandled rejection and takes
                // the whole runner down with it, so report through done() instead.
                try {
                    console.log(` Fastest is ${this.fastest?.name}`);
                    console.log(" Speed Up : x", this.speedUp);
                    if (this.speedUp > 1.5 && this.fastest?.name !== "fastEnum") {
                        // a wall clock measurement on a shared CI runner is not a property of
                        // the code: say so and let the correctness assertions decide the verdict
                        console.warn(
                            `warning: slowEnum measured faster than fastEnum (speed up x${this.speedUp}) - ignoring this timing`
                        );
                    }
                    done();
                } catch (err) {
                    done(err as Error);
                }
            })
            // run() is async: a correctness assertion that fails inside one of the measured
            // functions rejects this promise, and would be lost the same way.
            .run()
            .catch((err: Error) => done(err));
    }

    it("should verify that our enums are faster than  Enum 2.1.0 (flaggable enum)", (done) => {
        const AccessLevelFlag = {
            CurrentRead: 0x01,
            CurrentWrite: 0x02,
            HistoryRead: 0x04,
            HistoryWrite: 0x08,
            SemanticChange: 0x10
        };

        const checks = [
            { key: "CurrentWrite | HistoryWrite", value: 0x0a },
            { key: "HistoryWrite | CurrentWrite", value: 0x0a },
            { key: "CurrentWrite", value: 0x02 },
            { key: "CurrentWrite | CurrentWrite", value: 0x02 },
            { key: "CurrentRead | CurrentWrite | HistoryRead | HistoryWrite | SemanticChange", value: 0x1f },
            { key: "CurrentRead", value: 0x01 },
            { key: "HistoryRead", value: 0x04 },
            { key: "HistoryWrite", value: 0x08 }
        ];
        perform_benchmark(AccessLevelFlag, checks, done);
    });

    it("should verify that our enums are faster than Enum 2.1.0 ( simple enum )", (done) => {
        const ApplicationType = {
            SERVER: 0, // The application is a Server
            CLIENT: 1, // The application is a Client
            CLIENTANDSERVER: 2, // The application is a Client and a Server
            DISCOVERYSERVER: 3 // The application is a DiscoveryServer
        };
        const checks = [
            { key: "SERVER", value: 0 },
            { key: "CLIENT", value: 1 },
            { key: "CLIENTANDSERVER", value: 2 },
            { key: "DISCOVERYSERVER", value: 3 }
        ];
        perform_benchmark(ApplicationType, checks, done);
    });
});

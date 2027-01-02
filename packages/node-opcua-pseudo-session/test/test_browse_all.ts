import "should";
import { DataValue } from "node-opcua-data-value";
import { makeExpandedNodeId } from "node-opcua-nodeid";
import { BrowseResult, ReferenceDescription } from "node-opcua-service-browse";
import { type StatusCode, StatusCodes } from "node-opcua-status-code";
import { DataType } from "node-opcua-variant";
import should from "should";
import { browseAll, browseAll2, type ISessionForBrowseAll } from "../source/browse_all.js";

interface Page {
    statusCode?: StatusCode;
    /** the ids of the references, or null for a null array */
    ids: number[] | null;
    /** the continuation point: undefined when there is none */
    next?: string;
}

const toBrowseResult = ({ statusCode, ids, next }: Page) => {
    const references = ids?.map((id) => new ReferenceDescription({ nodeId: makeExpandedNodeId(id, 1) })) ?? null;
    const result = new BrowseResult({ statusCode: statusCode || StatusCodes.Good, references });
    result.references = references;
    result.continuationPoint = (next === undefined ? undefined : Buffer.from(next)) as Buffer;
    return result;
};

/**
 * A session that gives the scripted pages.
 * - first: the answers of the successive Browse of each node: the last one is repeated
 * - next: the answer for each continuation point
 */
function makeSession(first: Record<string, Page[]>, next: Record<string, Page> = {}) {
    const browseCalls: string[][] = [];
    const browseNextCalls: string[][] = [];
    const count: Record<string, number> = {};
    const session = {
        read: async () => [5, 5].map((value) => new DataValue({ value: { dataType: DataType.UInt32, value } })),
        browse: async (nodes: { nodeId: string }[]) => {
            browseCalls.push(nodes.map((n) => n.nodeId));
            return nodes.map(({ nodeId }) => {
                const n = count[nodeId] || 0;
                count[nodeId] = n + 1;
                return toBrowseResult(first[nodeId][Math.min(n, first[nodeId].length - 1)]);
            });
        },
        browseNext: async (continuationPoints: Buffer[]) => {
            if (browseNextCalls.length > 10) {
                throw new Error("too many BrowseNext");
            }
            const keys = continuationPoints.map((c) => c.toString());
            browseNextCalls.push(keys);
            return keys.map((key) =>
                toBrowseResult(next[key] || { statusCode: StatusCodes.BadContinuationPointInvalid, ids: null })
            );
        }
    } as unknown as ISessionForBrowseAll;
    return { session, browseCalls, browseNextCalls };
}

const nodes = (...names: string[]) => names.map((nodeId) => ({ nodeId }));
const idsOf = (result: BrowseResult) => result.references?.map((r) => r.nodeId.value);

describe("browseAll2", () => {
    it("should collect every page", async () => {
        const { session, browseNextCalls } = makeSession(
            { a: [{ ids: [1], next: "a1" }], b: [{ ids: [10] }] },
            { a1: { ids: [2], next: "a2" }, a2: { ids: [3] } }
        );
        const results = await browseAll2(session, nodes("a", "b"));
        results.map(idsOf).should.eql([[1, 2, 3], [10]]);
        results.map((r) => r.statusCode).should.eql([StatusCodes.Good, StatusCodes.Good]);
        browseNextCalls.should.eql([["a1"], ["a2"]]);
    });

    it("should give the Bad status of a later page with the references received, and complete the other nodes", async () => {
        const { session, browseNextCalls } = makeSession(
            { a: [{ ids: [1], next: "a1" }], b: [{ ids: [10], next: "b1" }] },
            {
                a1: { ids: [2], next: "a2" },
                // a server that gives a continuation point with a Bad status: it must not be used
                a2: { statusCode: StatusCodes.BadUserAccessDenied, ids: null, next: "a2" },
                b1: { ids: [11], next: "b2" },
                b2: { ids: [12], next: "b3" },
                b3: { ids: [13] }
            }
        );
        const results = await browseAll2(session, nodes("a", "b"));
        results.map(idsOf).should.eql([
            [1, 2],
            [10, 11, 12, 13]
        ]);
        results.map((r) => r.statusCode).should.eql([StatusCodes.BadUserAccessDenied, StatusCodes.Good]);
        results.map((r) => r.continuationPoint.length).should.eql([0, 0]);
        browseNextCalls.should.eql([["a1", "b1"], ["a2", "b2"], ["b3"]]);
    });

    for (const statusCode of [StatusCodes.BadContinuationPointInvalid, StatusCodes.BadNoContinuationPoints]) {
        it(`should not browse the node again when a later page gives ${statusCode.name}`, async () => {
            const { session, browseCalls, browseNextCalls } = makeSession(
                { a: [{ ids: [1], next: "a1" }], b: [{ ids: [10] }] },
                { a1: { statusCode, ids: null } }
            );
            const results = await browseAll2(session, nodes("a", "b"));
            results.map((r) => r.statusCode).should.eql([statusCode, StatusCodes.Good]);
            results.map(idsOf).should.eql([[1], [10]]);
            browseCalls.length.should.eql(1);
            browseNextCalls.length.should.eql(1);
        });
    }

    it("should end the list on an empty continuation point, with no more request", async () => {
        const { session, browseNextCalls } = makeSession({ a: [{ ids: [1], next: "a1" }] }, { a1: { ids: [2], next: "" } });
        const [result] = await browseAll2(session, nodes("a"));
        result.statusCode.should.eql(StatusCodes.Good);
        should(idsOf(result)).eql([1, 2]);
        browseNextCalls.should.eql([["a1"]]);
    });

    it("should keep the later references when the first page has null references and a continuation point", async () => {
        const { session } = makeSession({ a: [{ ids: null, next: "a1" }] }, { a1: { ids: [2] } });
        const [result] = await browseAll2(session, nodes("a"));
        should(idsOf(result)).eql([2]);
    });

    it("should browse again only the nodes of the batch that had no continuation point", async () => {
        const refused = { statusCode: StatusCodes.BadNoContinuationPoints, ids: null };
        const { session, browseCalls } = makeSession(
            {
                a: [{ ids: [1], next: "a1" }],
                b: [refused, { ids: [10], next: "b1" }],
                c: [{ ids: [20] }],
                d: [{ ...refused, statusCode: StatusCodes.BadContinuationPointInvalid }, { ids: [30] }]
            },
            { a1: { ids: [2] }, b1: { ids: [11] } }
        );
        const results = await browseAll2(session, nodes("a", "b", "c", "d"));
        results.map(idsOf).should.eql([[1, 2], [10, 11], [20], [30]]);
        results.map((r) => r.statusCode.name).should.eql(["Good", "Good", "Good", "Good"]);
        browseCalls.should.eql([
            ["a", "b", "c", "d"],
            ["b", "d"]
        ]);
    });

    it("should give the Bad status of a node that the server always refuses", async () => {
        const { session, browseCalls } = makeSession({
            a: [{ ids: [1] }],
            b: [{ statusCode: StatusCodes.BadNoContinuationPoints, ids: null }]
        });
        const results = await browseAll2(session, nodes("a", "b"));
        results.map((r) => r.statusCode).should.eql([StatusCodes.Good, StatusCodes.BadNoContinuationPoints]);
        browseCalls.should.eql([["a", "b"], ["b"]]);
    });

    it("should keep an Uncertain status of a later page, and give way to a Bad one", async () => {
        const uncertain = StatusCodes.UncertainNotAllNodesAvailable;
        const { session } = makeSession(
            { a: [{ ids: [1], next: "a1" }], b: [{ ids: [10], next: "b1" }] },
            {
                a1: { statusCode: uncertain, ids: [2], next: "a2" },
                a2: { ids: [3] },
                b1: { statusCode: uncertain, ids: [11], next: "b2" },
                b2: { statusCode: StatusCodes.BadUserAccessDenied, ids: null }
            }
        );
        const results = await browseAll2(session, nodes("a", "b"));
        results.map((r) => r.statusCode).should.eql([uncertain, StatusCodes.BadUserAccessDenied]);
        results.map(idsOf).should.eql([
            [1, 2, 3],
            [10, 11]
        ]);
    });

    it("should not report another Good status of a later page", async () => {
        const { session } = makeSession(
            { a: [{ ids: [1], next: "a1" }] },
            { a1: { statusCode: StatusCodes.GoodNoData, ids: null } }
        );
        const [result] = await browseAll2(session, nodes("a"));
        result.statusCode.should.eql(StatusCodes.Good);
    });

    it("should throw the error of a request that fails", async () => {
        const { session } = makeSession({ a: [{ ids: [1], next: "a1" }] });
        session.browseNext = async () => {
            throw new Error("connection lost");
        };
        await browseAll2(session, nodes("a")).should.be.rejectedWith("connection lost");
    });
});

describe("browseAll", () => {
    it("should give one result per node, in order, across the batches", async () => {
        const first: Record<string, Page[]> = {};
        const names = ["a", "b", "c", "d", "e", "f", "g"];
        names.forEach((name, i) => {
            first[name] = [{ ids: [i], next: name === "b" ? "b1" : undefined }];
        });
        const { session, browseCalls } = makeSession(first, { b1: { statusCode: StatusCodes.BadUserAccessDenied, ids: null } });
        const results = await browseAll(session, nodes(...names));
        results.map(idsOf).should.eql([[0], [1], [2], [3], [4], [5], [6]]);
        results.map((r) => r.statusCode.isBad()).should.eql([false, true, false, false, false, false, false]);
        browseCalls.map((c) => c.length).should.eql([5, 2]);
    });
});

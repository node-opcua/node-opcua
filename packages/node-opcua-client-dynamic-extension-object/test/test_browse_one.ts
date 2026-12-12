import "should";
import { makeExpandedNodeId, resolveNodeId } from "node-opcua-nodeid";
import { BrowseResult } from "node-opcua-service-browse";
import { StatusCodes } from "node-opcua-status-code";
import { ReferenceDescription } from "node-opcua-types";
import { browseOne, type SessionForBrowseOne } from "../source/private/browse_helpers.js";

describe("browseOne", () => {
    const reference = (id: number) => new ReferenceDescription({ nodeId: makeExpandedNodeId(id, 1) });

    it("should return the references gathered so far with the status of a failing BrowseNext", async () => {
        const session = {
            browse: async () =>
                new BrowseResult({
                    statusCode: StatusCodes.Good,
                    references: [reference(1)],
                    continuationPoint: Buffer.from("cp")
                }),
            browseNext: async () => new BrowseResult({ statusCode: StatusCodes.BadContinuationPointInvalid })
        } as unknown as SessionForBrowseOne;

        const result = await browseOne(session, { nodeId: resolveNodeId("ns=1;i=100") });

        result.statusCode.should.eql(StatusCodes.BadContinuationPointInvalid);
        (result.references || []).length.should.eql(1);
    });
});

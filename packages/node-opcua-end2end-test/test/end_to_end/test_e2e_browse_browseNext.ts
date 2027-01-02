import "should";

import {
    type BrowseDescriptionLike,
    BrowseDirection,
    type BrowseResult,
    browseAll,
    type ClientSession,
    NodeClassMask,
    type NodeId,
    OPCUAClient,
    OPCUAServer,
    StatusCodes
} from "node-opcua";
import { describeWithLeakDetector as describe } from "node-opcua-leak-detector";
import should from "should";
import sinon from "sinon";
import { createServerCertificateManager } from "../../test_helpers/createServerCertificateManager.js";

const _doDebug = false;

// #519_NodeCrawler is not browsing some nodes
// #889

describe("testing browse & browseNext", () => {
    let server: OPCUAServer;
    let endpointUrl: string;

    const port = 1975;
    let groupNodeId: NodeId;

    before(async () => {
        const serverCertificateManager = await createServerCertificateManager(port);
        const options = { port, serverCertificateManager };
        server = new OPCUAServer(options);

        await server.initialize();
        const addressSpace = server.engine.addressSpace!;

        const group = addressSpace.getOwnNamespace().addObject({
            browseName: "Group",
            organizedBy: addressSpace.rootFolder.objects
        });
        for (let i = 0; i < 27; i++) {
            addressSpace.getOwnNamespace().addObject({
                browseName: `Object${i}`,
                organizedBy: group
            });
        }
        groupNodeId = group.nodeId;
        await server.start();
        endpointUrl = server.getEndpointUrl();
    });

    let data: { session: ClientSession; client: OPCUAClient };
    beforeEach(async () => {
        const client = OPCUAClient.create({});
        await client.connect(endpointUrl);
        const session = await client.createSession();
        // we want a maximum of 10 references per nodes
        session.requestedMaxReferencesPerNode = 10;
        data = { client, session };
    });

    afterEach(async () => {
        const { session, client } = data;
        await session.close();
        await client.disconnect();
    });
    after(async () => {
        await server.shutdown();
    });

    it("should browse all references of a node using browse and browseNext", async () => {
        const { session } = data;

        const nodeToBrowse: BrowseDescriptionLike = {
            browseDirection: BrowseDirection.Forward,
            nodeClassMask: NodeClassMask.Object,
            nodeId: groupNodeId
        };

        const result: BrowseResult = await session.browse(nodeToBrowse);
        should(result.references?.length).eql(10);

        should.exist(result.continuationPoint);

        const resultNext1: BrowseResult = await session.browseNext(result.continuationPoint, false);

        should(resultNext1.references?.length).eql(10);

        should.exist(resultNext1.continuationPoint);

        const resultNext2: BrowseResult = await session.browseNext(resultNext1.continuationPoint, false);
        should(resultNext2.references?.length).eql(7);
        should.not.exist(resultNext2.continuationPoint);
    });

    it("should browse all references using browseAll  ", async () => {
        const { session } = data;
        const nodeToBrowse: BrowseDescriptionLike = {
            browseDirection: BrowseDirection.Forward,
            nodeClassMask: NodeClassMask.Object,
            nodeId: groupNodeId
        };
        const browseSpy = sinon.spy(session, "browse");
        const browseNextSpy = sinon.spy(session, "browseNext");

        const result = await browseAll(session, nodeToBrowse);
        should(result.references?.length).eql(27);

        browseSpy.callCount.should.eql(1);
        browseNextSpy.callCount.should.eql(2);
    });

    it("should give the Bad status and the references received when the server refuses a BrowseNext", async () => {
        const { session } = data;
        const browseNext = session.browseNext.bind(session) as (c: Buffer[], release: boolean) => Promise<BrowseResult[]>;
        const stub = sinon.stub(session, "browseNext").callsFake((async (continuationPoints: Buffer[], release: boolean) => {
            if (stub.callCount === 2) {
                // the server forgets the continuation points before the last page
                await browseNext(continuationPoints, true);
            }
            return await browseNext(continuationPoints, release);
        }) as unknown as typeof session.browseNext);

        const result = await browseAll(session, {
            browseDirection: BrowseDirection.Forward,
            nodeClassMask: NodeClassMask.Object,
            nodeId: groupNodeId
        });

        result.statusCode.should.eql(StatusCodes.BadContinuationPointInvalid);
        should(result.references?.length).eql(20);
        stub.callCount.should.eql(2);
    });

    it("should browse again the nodes for which the server had no continuation point left", async () => {
        const { session } = data;
        const nodeToBrowse: BrowseDescriptionLike = {
            browseDirection: BrowseDirection.Forward,
            nodeClassMask: NodeClassMask.Object,
            nodeId: groupNodeId
        };
        const { serverCapabilities } = server.engine;
        const maxBrowseContinuationPoints = serverCapabilities.maxBrowseContinuationPoints;
        serverCapabilities.maxBrowseContinuationPoints = 2;
        try {
            // this browse holds one of the two continuation points
            const held: BrowseResult = await session.browse(nodeToBrowse);
            should.exist(held.continuationPoint);
            const browseSpy = sinon.spy(session, "browse");

            const results = await browseAll(session, [nodeToBrowse, nodeToBrowse]);

            results.map((r) => r.statusCode).should.eql([StatusCodes.Good, StatusCodes.Good]);
            results.map((r) => r.references?.length).should.eql([27, 27]);
            browseSpy.callCount.should.eql(2);
        } finally {
            serverCapabilities.maxBrowseContinuationPoints = maxBrowseContinuationPoints;
        }
    });
});

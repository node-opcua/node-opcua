import {
    BonjourHolder,
    FindServersOnNetworkRequest,
    type FindServersOnNetworkRequestOptions,
    type FindServersOnNetworkResponse,
    OPCUAClient,
    type OPCUADiscoveryServer
} from "node-opcua";
import { describeWithLeakDetector as describe } from "node-opcua-leak-detector";
import should from "should";

import { ep, pause, startDiscovery } from "./helpers/index.js";

const portDiscovery = 5918;

// no OPC UA server listens on these ports: they only appear in mDNS announcements
const announcedPort1 = 5919;
const announcedPort2 = 5920;

// findServersOnNetwork() gives the list of servers only: the whole response is needed here
interface ClientWithTransaction {
    performMessageTransaction(
        request: FindServersOnNetworkRequest,
        callback: (err: Error | null, response?: FindServersOnNetworkResponse) => void
    ): void;
}

async function query(endpointUrl: string, options: FindServersOnNetworkRequestOptions): Promise<FindServersOnNetworkResponse> {
    const client = OPCUAClient.create({ endpointMustExist: false, connectionStrategy: { maxRetry: 1 } });
    await client.connect(endpointUrl);
    try {
        return await new Promise((resolve, reject) => {
            (client as unknown as ClientWithTransaction).performMessageTransaction(
                new FindServersOnNetworkRequest(options),
                (err, response) => (err || !response ? reject(err || new Error("no response")) : resolve(response))
            );
        });
    } finally {
        await client.disconnect();
    }
}

describe("DISCO-FSN - FindServersOnNetwork (OPC UA Part 4 5.5.3)", function (this: Mocha.Suite) {
    this.timeout(Math.max(60_000, this.timeout()));

    let discoveryServer: OPCUADiscoveryServer;
    let startTime: Date;
    const holders: BonjourHolder[] = [];

    async function announce(name: string, port: number, capabilities: string[]) {
        const holder = new BonjourHolder();
        holders.push(holder);
        await holder.announcedOnMulticastSubnet({ name, port, capabilities, host: "some-host", path: "/" });
    }

    /** the ports of the announced servers that match, other servers of the network are ignored */
    async function portsMatching(serverCapabilityFilter: string[]): Promise<number[]> {
        const { servers } = await query(ep(discoveryServer), { serverCapabilityFilter });
        return [announcedPort1, announcedPort2].filter((p) => servers?.some((s) => s.discoveryUrl?.includes(`:${p}`)));
    }

    before(async () => {
        startTime = new Date();
        discoveryServer = await startDiscovery(portDiscovery);
        await announce("fsn-1", announcedPort1, ["DA", "HA", "HD"]);
        await announce("fsn-2", announcedPort2, []);
        const deadline = Date.now() + 10_000;
        while ((await portsMatching([])).length < 2) {
            if (Date.now() > deadline) throw new Error("the announced servers have not been discovered");
            await pause(100);
        }
    });
    after(async () => {
        for (const holder of holders) {
            await holder.stopAnnouncedOnMulticastSubnet();
        }
        await discoveryServer.shutdown();
    });

    it("DISCO-FSN-1 lastCounterResetTime should not change between two calls", async () => {
        const beforeCalls = new Date();
        const response1 = await query(ep(discoveryServer), {});
        await pause(20);
        const response2 = await query(ep(discoveryServer), {});
        const resetTime = response1.lastCounterResetTime as Date;
        should(response2.lastCounterResetTime).eql(resetTime);
        // the counter starts with the discovery server
        resetTime.getTime().should.be.within(startTime.getTime(), beforeCalls.getTime());
    });

    it("DISCO-FSN-2 should return the servers that have all the capabilities of the filter", async () => {
        (await portsMatching(["DA"])).should.eql([announcedPort1]);
        (await portsMatching(["HD", "DA"])).should.eql([announcedPort1]);
        (await portsMatching(["DA", "AC"])).should.eql([]);
    });

    it("DISCO-FSN-3 the comparison should be case insensitive", async () => {
        (await portsMatching(["da", "Hd"])).should.eql([announcedPort1]);
    });

    it("DISCO-FSN-4 should compare whole capability names, and not patterns", async () => {
        (await portsMatching(["D"])).should.eql([]);
        (await portsMatching([".*"])).should.eql([]);
        (await portsMatching(["("])).should.eql([]);
    });

    it("DISCO-FSN-5 should return the records in batches, in the order of their recordId", async () => {
        const all = (await query(ep(discoveryServer), {})).servers || [];
        const ids = all.map((s) => s.recordId);
        ids.should.eql([...ids].sort((a, b) => a - b));

        const first = (await query(ep(discoveryServer), { maxRecordsToReturn: 1 })).servers || [];
        first.map((s) => s.recordId).should.eql([ids[0]]);
        const next = (await query(ep(discoveryServer), { startingRecordId: ids[0], maxRecordsToReturn: 1 })).servers || [];
        next.map((s) => s.recordId).should.eql([ids[1]]);
    });

    it("DISCO-FSN-6 should find two servers whose long names differ only after 63 bytes", async () => {
        const prefix = `urn:${"a".repeat(80)}`;
        const names: string[] = [];
        discoveryServer.on("onServerOnNetworkUp", (s) => {
            if (s.serverName?.startsWith("urn:aaaa")) names.push(s.serverName);
        });
        await announce(`${prefix}:1`, announcedPort1, ["DA"]);
        await announce(`${prefix}:2`, announcedPort2, ["DA"]);
        const deadline = Date.now() + 5_000;
        while (names.length < 2 && Date.now() < deadline) await pause(50);
        new Set(names).size.should.eql(2);
        for (const name of names) {
            Buffer.byteLength(name).should.be.belowOrEqual(63);
        }
    });
});

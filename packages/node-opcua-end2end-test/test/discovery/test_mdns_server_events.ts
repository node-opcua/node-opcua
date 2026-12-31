import { isIP } from "node:net";
import os from "node:os";
import {
    findServers,
    makeApplicationUrn,
    type OPCUADiscoveryServer,
    OPCUAServer,
    RegisterServerMethod,
    type ServerOnNetwork
} from "node-opcua";
import { describeWithLeakDetector as describe } from "node-opcua-leak-detector";
import should from "should";

import { createServerCertificateManager } from "../../test_helpers/createServerCertificateManager.js";
import { createAndStartServer, ep, pause, startDiscovery } from "./helpers/index.js";

const portDiscovery = 5915;
const portServer = 5916;

async function waitFor(what: string, predicate: () => boolean, timeout = 10_000): Promise<void> {
    const deadline = Date.now() + timeout;
    while (!predicate()) {
        if (Date.now() > deadline) {
            throw new Error(`timeout while waiting for ${what}`);
        }
        await pause(50);
    }
}

// other OPC UA servers may be visible on the network, and their discoveryUrl is not always a valid URL:
// only look at the server under test
const isServerUnderTest = (s: ServerOnNetwork) => !!s.discoveryUrl?.includes(`:${portServer}`);

describe("DISCO-MDNS - events for the servers discovered on mDNS (issue #1479)", function (this: Mocha.Suite) {
    this.timeout(Math.max(60_000, this.timeout()));

    let discoveryServer: OPCUADiscoveryServer;
    let up: ServerOnNetwork[];
    let down: ServerOnNetwork[];
    let registered: (string | null)[];
    let unregistered: (string | null)[];

    beforeEach(async () => {
        up = [];
        down = [];
        registered = [];
        unregistered = [];
        discoveryServer = await startDiscovery(portDiscovery);
        discoveryServer.on("onServerOnNetworkUp", (s) => isServerUnderTest(s) && up.push(s));
        discoveryServer.on("onServerOnNetworkDown", (s) => isServerUnderTest(s) && down.push(s));
        discoveryServer.on("onRegisterServer", (s) => registered.push(s.serverUri));
        discoveryServer.on("onUnregisterServer", (s) => unregistered.push(s.serverUri));
    });
    afterEach(async () => {
        await discoveryServer.shutdown();
    });

    async function startMdnsServer(options: { hostname?: string; resourcePath?: string }): Promise<OPCUAServer> {
        const server = new OPCUAServer({
            port: portServer,
            ...options,
            serverInfo: { applicationUri: makeApplicationUrn(os.hostname(), "MDNS") },
            registerServerMethod: RegisterServerMethod.MDNS,
            serverCertificateManager: await createServerCertificateManager(portServer)
        });
        await server.start();
        return server;
    }

    it("DISCO-MDNS-1 should raise up and down events for a server that announces itself on mDNS", async () => {
        const server = await startMdnsServer({ resourcePath: "/UA/Test" });
        try {
            await waitFor("onServerOnNetworkUp", () => up.length > 0);

            // Part 12 C.3: host, port and path of the DiscoveryUrl are mapped to the SRV and TXT records
            should(up[0].discoveryUrl).eql(server.getEndpointUrl());
            should(up[0].discoveryUrl).endWith("/UA/Test");
            should(up[0].serverCapabilities).eql([...server.capabilitiesForMDNS].sort());

            // a server seen on mDNS is not authenticated: it is not a registered server
            discoveryServer.registeredServerCount.should.eql(0);
            const { servers } = await findServers(ep(discoveryServer));
            servers.length.should.eql(1, "FindServers returns the LDS only");
        } finally {
            await server.shutdown();
        }
        await waitFor("onServerOnNetworkDown", () => down.length > 0);
        up.length.should.eql(1);
        down.length.should.eql(1);
        down[0].recordId.should.eql(up[0].recordId);
        should(down[0].discoveryUrl).eql(up[0].discoveryUrl);

        registered.should.eql([]);
        unregistered.should.eql([]);
    });

    it("DISCO-MDNS-2 should announce a domain name when the endpoint uses an IP address", async () => {
        const server = await startMdnsServer({ hostname: "127.0.0.1" });
        try {
            new URL(server.getEndpointUrl()).hostname.should.eql("127.0.0.1");
            await waitFor("onServerOnNetworkUp", () => up.length > 0);
            const { hostname, pathname } = new URL(up[0].discoveryUrl || "");
            hostname.should.not.eql("");
            isIP(hostname).should.eql(0, `${hostname} should be a domain name`);
            hostname.should.not.match(/TODO/);
            pathname.should.eql("/");
        } finally {
            await server.shutdown();
        }
    });

    it("DISCO-MDNS-3 should raise onRegisterServer once only for a server that registers itself to the LDS", async () => {
        const server = await createAndStartServer(ep(discoveryServer), portServer, "MDNS3");
        const { applicationUri } = server.serverInfo;
        try {
            // the LDS announces the registered server on mDNS
            await waitFor("onServerOnNetworkUp", () => up.length > 0);
            registered.should.eql([applicationUri]);
        } finally {
            await server.shutdown();
        }
        await waitFor("onServerOnNetworkDown", () => down.length > 0);
        unregistered.should.eql([applicationUri]);
    });
});

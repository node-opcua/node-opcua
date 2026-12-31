import { EventEmitter } from "node:events";
import { make_debugLog } from "node-opcua-debug";
import { describeWithLeakDetector as describe } from "node-opcua-leak-detector";
import should from "should";
import sinon from "sinon";
// The named export, the one `source/bonjourHolder.ts` already uses. This package is ESM now,
// and the default import of a CommonJS dependency is its `module.exports` object rather than
// the class, so `new Bonjour()` and `Bonjour["publish"]` only work through the named export.
import { Bonjour } from "sterfive-bonjour-service";
import {
    type Announcement,
    announcementToServiceConfig,
    BonjourHolder,
    multicastDNSInstanceCount,
    sanitizeMdnsName,
    serviceToString,
    shortenMdnsName,
    truncateMdnsName
} from "../dist/index.js";

const port = 1234;

const debugLog = make_debugLog("Bonjour")!;

describe("Bonjour", () => {
    it("should create a BonjourHolder", () => {
        const holder = new BonjourHolder();
        should(holder).be.instanceOf(BonjourHolder);
        should(holder.serviceConfig).eql(undefined);
    });

    it("should convert an Announcement to a ServiceConfig", () => {
        const announcement: Announcement = {
            name: "name",
            capabilities: ["capability1", "capability2"],
            host: "host",
            path: "path",
            port
        };
        const serviceConfig = announcementToServiceConfig(announcement);
        should(serviceConfig).eql({
            name: "name",
            type: "opcua-tcp",
            protocol: "tcp",
            host: "host",
            port,
            txt: {
                caps: "capability1,capability2",
                path: "path"
            }
        });
    });

    it("should sanitize dots in the mDNS name so it stays a single DNS label", () => {
        // a dot in the instance name is a DNS label separator: the browser reads back only
        // the part before the first dot, so `urn:myhost.local:AA` would collapse to
        // `urn:myhost` and collide with every other server on that host
        should(sanitizeMdnsName("urn:myhost.local:AA")).eql("urn:myhost-local:AA");
        should(sanitizeMdnsName("plain-name")).eql("plain-name");
        const serviceConfig = announcementToServiceConfig({
            name: "urn:myhost.local:AA",
            capabilities: ["DA"],
            host: "myhost.local",
            path: "/",
            port
        });
        should(serviceConfig.name).eql("urn:myhost-local:AA");
    });

    it("should keep an mDNS name of 63 bytes and shorten a longer one, without a collision", () => {
        const name63 = "a".repeat(63);
        should(sanitizeMdnsName(name63)).eql(name63);

        const name1 = sanitizeMdnsName(`${name63}:1`);
        const name2 = sanitizeMdnsName(`${name63}:2`);
        should(Buffer.byteLength(name1)).eql(63);
        should(Buffer.byteLength(name2)).eql(63);
        should(name1).not.eql(name2);
        // the name must not change when a server is announced again
        should(sanitizeMdnsName(`${name63}:1`)).eql(name1);
        should(shortenMdnsName(name1)).eql(name1);
    });

    it("should count bytes and not cut a character when it truncates an mDNS name", () => {
        // 1 + 2 * 31 = 63 bytes, the next character does not fit
        should(truncateMdnsName(`a${"é".repeat(40)}`)).eql(`a${"é".repeat(31)}`);
        // 62 bytes: a character of 2 bytes would end at 64
        should(truncateMdnsName(`aa${"é".repeat(40)}`)).eql(`aa${"é".repeat(30)}`);
    });

    const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

    /**
     * mDNS is a subnet-wide broadcast protocol, so this browser hears every `opcua-tcp`
     * announcement on the network, not only the one the test made: another package's suite
     * running in parallel, or another checkout on the same machine, reaches it too. The spies
     * therefore count only `serviceName`. Without that filter the call-count assertions below
     * are assertions about the whole subnet, which no test can control, and they failed
     * exactly that way under a concurrent `pnpm m run test`.
     */
    function startListner(serviceName: string) {
        const bonjour = new Bonjour();
        const browser = bonjour.find({
            protocol: "tcp",
            type: "opcua-tcp"
        });

        browser.on("up", (service) => {
            /* c8 ignore next */
            debugLog("MDNSResponder : service is up with  ", serviceToString(service));
        });
        browser.on("down", (service) => {
            /* c8 ignore next */
            debugLog("MDNSResponder : service is down with  ", serviceToString(service));
        });

        const spyUp = sinon.spy();
        const spyDown = sinon.spy();
        browser.on("up", (service) => {
            if (service.name === serviceName) {
                spyUp(service);
            }
        });
        browser.on("down", (service) => {
            if (service.name === serviceName) {
                spyDown(service);
            }
        });

        return {
            spyUp,
            spyDown,
            bonjour,
            browser,
            shutdown() {
                browser.stop();
                bonjour.destroy();
            }
        };
    }
    it("should start/stop a BonjourHolder", async () => {
        // unique per run, so a stale announcement from an earlier run cannot be counted either
        const serviceName = `holder-${process.pid}-${Date.now()}`;
        const { spyUp, spyDown, shutdown } = startListner(serviceName);

        const holder = new BonjourHolder();
        should(holder.serviceConfig).eql(undefined);

        const announcement: Announcement = {
            name: serviceName,
            capabilities: ["capability1", "capability2"],
            host: "host",
            path: "path",
            port
        };
        holder.announcedOnMulticastSubnet(announcement);

        await pause(1000);
        should(holder.isStarted()).eql(true);
        should(holder.serviceConfig).not.eql(undefined);

        await pause(500);

        should(spyUp.callCount).eql(1);
        should(spyDown.callCount).eql(0);

        await holder.stopAnnouncedOnMulticastSubnet();
        await pause(500);

        should(holder.isStarted()).eql(false);
        should(holder.serviceConfig).eql(undefined);

        should(spyDown.callCount).eql(1);
        should(spyUp.callCount).eql(1);
        shutdown();
    });
});

// ── releasing the multicast-DNS instance ────────────────────────────────────────
//
// Every exit path of stopAnnouncedOnMulticastSubnet has to release the Bonjour instance it
// acquired. One left behind holds a socket on udp/5353 and keeps the event loop alive, so the
// failure is not an assertion: it is a mocha run that prints its results and then hangs. That
// was seen once for 1h35m, holding six of these sockets.

describe("BonjourHolder multicast-DNS lifetime", () => {
    it("MDNS-1 releases the instance when an announcement was made", async () => {
        const before = multicastDNSInstanceCount();
        const holder = new BonjourHolder();
        await holder.announcedOnMulticastSubnet({ name: "mdns-1", capabilities: ["DA"], host: "host", path: "path", port });
        should(multicastDNSInstanceCount()).eql(before + 1);

        await holder.stopAnnouncedOnMulticastSubnet();
        should(multicastDNSInstanceCount()).eql(before);
        should(holder.isStarted()).eql(false);
    });

    it("MDNS-2 stopping without an announcement releases nothing and returns", async () => {
        const before = multicastDNSInstanceCount();
        const holder = new BonjourHolder();
        await holder.stopAnnouncedOnMulticastSubnet();
        should(multicastDNSInstanceCount()).eql(before);
    });

    it("MDNS-3 stopping twice is safe", async () => {
        const before = multicastDNSInstanceCount();
        const holder = new BonjourHolder();
        await holder.announcedOnMulticastSubnet({ name: "mdns-3", capabilities: ["DA"], host: "host", path: "path", port });
        await holder.stopAnnouncedOnMulticastSubnet();
        await holder.stopAnnouncedOnMulticastSubnet();
        should(multicastDNSInstanceCount()).eql(before);
    });

    it("MDNS-4 releases the instance when the announcement failed", async () => {
        // the announcement rejects on an error event or a 10s timeout. Before the fix the
        // instance was acquired but never reached the release, because stop() returned early
        // on `!this.#_service` - and the pending flag stayed set, so a later stop recursed
        // forever rather than failing.
        const before = multicastDNSInstanceCount();
        const holder = new BonjourHolder();
        const publish = sinon.stub(Bonjour.prototype, "publish").callsFake(() => {
            const service = new EventEmitter() as unknown as ReturnType<Bonjour["publish"]>;
            setImmediate(() => (service as unknown as EventEmitter).emit("error", new Error("announce refused")));
            return service;
        });
        try {
            await holder
                .announcedOnMulticastSubnet({ name: "mdns-4", capabilities: ["DA"], host: "host", path: "path", port })
                .then(
                    () => undefined,
                    () => undefined
                );
        } finally {
            publish.restore();
        }
        await holder.stopAnnouncedOnMulticastSubnet();
        should(multicastDNSInstanceCount()).eql(before);
    });
});

/**
 * @module node-opcua-server-discovery
 */

import { EventEmitter } from "node:events";
import { checkDebugFlag, make_debugLog } from "node-opcua-debug";
import { ObjectRegistry } from "node-opcua-object-registry";
import { ServerOnNetwork, serviceToString } from "node-opcua-service-discovery";
import { Bonjour, type Browser, type Service } from "sterfive-bonjour-service";

const debugLog = make_debugLog("LDSSERVER");
const doDebug = checkDebugFlag("LDSSERVER") || true;

const registry = new ObjectRegistry();

export interface MDNSResponderEvents {
    /** a server has been discovered on mDNS and added to `registeredServers` */
    serverUp: [server: ServerOnNetwork];
    /** a server has said goodbye on mDNS and has been removed from `registeredServers` */
    serverDown: [server: ServerOnNetwork];
}

export class MDNSResponder extends EventEmitter<MDNSResponderEvents> {
    /**
     * the list of servers that have been activated as mDNS service
     */
    public registeredServers: ServerOnNetwork[];

    #bonjour: Bonjour;
    #mDNSBrowser: Browser | undefined;

    #recordId: number;
    /** when the counter of the recordIds started: a client that sees a later time shall read the records again from 0 */
    public readonly lastCounterResetTime: Date = new Date();
    public lastUpdateDate: Date = new Date();

    /**
     * fqdns already present in {@link registeredServers}, keyed by the index in that array.
     * The browser derives `service.name` from the first DNS label of the fqdn, so a name
     * containing dots (e.g. an applicationUri like `urn:myhost.local:AA`) would collapse
     * to the same first label for every server on that host; the fqdn stays unique and is
     * therefore the reliable dedup key.
     */
    #fqdnToIndex: Map<string, number>;

    constructor() {
        super();
        registry.register(this);

        this.registeredServers = [];
        this.#fqdnToIndex = new Map();

        this.#bonjour = new Bonjour();
        this.#recordId = 0;

        this.#mDNSBrowser = this.#bonjour.find({
            protocol: "tcp",
            type: "opcua-tcp"
        });

        const addService = (service: Service) => {
            /* c8 ignore next */
            doDebug && debugLog("adding server ", service.name, "port =", service.port);

            // example:
            // {
            //     addresses: [ '172.18.207.145', 'fe80::d4e3:352c:9f8b:d0db' ],
            //     rawTxt: <Buffer 05 70 61 74 68 3d 08 63 61 70 73 3d 4c 44 53>,
            //     txt: { path: '', caps: 'LDS' },
            //     name: 'UA Local Discovery Server on STERFIVEPC2',
            //     fqdn: 'UA Local Discovery Server on STERFIVEPC2._opcua-tcp._tcp.local',
            //     host: 'STERFIVEPC2.local',
            //     referer:
            //     {
            //        address: '172.18.207.145',
            //        family: 'IPv4',
            //        port: 5353,
            //        size: 363
            //     },
            //     port: 4840,
            //     type: 'opcua-tcp',
            //     protocol: 'tcp',
            //  subtypes: []
            // },

            const fqdn = service.fqdn;
            if (this.#fqdnToIndex.has(fqdn)) {
                /* c8 ignore next */
                doDebug && debugLog("Ignoring existing server ", service.name, fqdn);
                return;
            }

            this.#recordId++;
            const recordId = this.#recordId;
            const serverName = service.name;

            service.txt = service.txt || {};
            const service_txt = service.txt;
            service_txt.caps = service_txt.caps || "";
            const serverCapabilities = service_txt.caps
                .split(",")
                .map((x: string) => x.trim().toUpperCase())
                .filter((x: string) => x.length > 0)
                .sort();

            const path = service_txt.path || "";
            const discoveryUrl = `opc.tcp://${service.host}:${service.port}${path}`;

            this.#fqdnToIndex.set(fqdn, this.registeredServers.length);
            const serverOnNetwork = new ServerOnNetwork({
                discoveryUrl,
                recordId,
                serverCapabilities,
                serverName
            });
            this.registeredServers.push(serverOnNetwork);
            this.lastUpdateDate = new Date(Date.now());

            /* c8 ignore next */
            doDebug && debugLog("a new OPCUA server has been registered on mDNS", service.name, recordId);
            this.emit("serverUp", serverOnNetwork);
        };

        const removeService = (service: Service) => {
            const fqdn = service.fqdn;
            /* c8 ignore next */
            doDebug && debugLog("a OPCUA server has been unregistered in mDNS", service.name, fqdn);
            const index = this.#fqdnToIndex.get(fqdn);
            if (index === undefined) {
                /* c8 ignore next */
                doDebug && debugLog("Cannot find server with fqdn ", fqdn, " in registeredServers");
                return;
            }
            const [removedServer] = this.registeredServers.splice(index, 1); // remove element at index
            this.#fqdnToIndex.delete(fqdn);
            // reindex the entries after the removed one
            for (const [key, idx] of this.#fqdnToIndex) {
                if (idx > index) {
                    this.#fqdnToIndex.set(key, idx - 1);
                }
            }
            this.lastUpdateDate = new Date();
            this.emit("serverDown", removedServer);
        };

        this.#mDNSBrowser.on("up", (service: Service) => {
            /* c8 ignore next */
            doDebug && debugLog("MDNSResponder : service is up with  ", serviceToString(service));
            addService(service);
        });

        this.#mDNSBrowser.on("down", (service: Service) => {
            /* c8 ignore next */
            doDebug && debugLog("MDNSResponder : service is down with  ", serviceToString(service));
            removeService(service);
        });
    }
    public async dispose(): Promise<void> {
        if (this.#mDNSBrowser) {
            this.#mDNSBrowser.stop();
            this.#mDNSBrowser = undefined;
        }
        await new Promise<void>((resolve) => {
            this.#bonjour.unpublishAll(() => {
                this.#bonjour.destroy(() => {
                    resolve();
                });
            });
        });
        registry.unregister(this);
        await new Promise<void>((resolve) => setTimeout(resolve, 100));
    }
}

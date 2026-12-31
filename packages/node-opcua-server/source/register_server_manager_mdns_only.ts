/**
 * @module node-opcua-server
 */
// RegisterServerManagerMDNSONLY

import { EventEmitter } from "node:events";
import { isIP } from "node:net";
import { assert } from "node-opcua-assert";
import { extractFullyQualifiedDomainName } from "node-opcua-hostname";
import { BonjourHolder } from "node-opcua-service-discovery";
import { OPCUABaseServer } from "./base_server.js";
import { type IRegisterServerManager, RegisterServerManagerStatus } from "./i_register_server_manager.js";

/**
 * Split a DiscoveryUrl into the parts of an mDNS announcement (OPC UA Part 12 Annex C.3):
 * the host name goes to the SRV target, the port to the SRV port, and the path to the TXT record.
 * The SRV target must be a domain name: an IP address is replaced by the name of this computer.
 */
async function discoveryUrlToAnnouncement(discoveryUrl: string): Promise<{ host: string; port: number; path: string }> {
    const { hostname, port, pathname } = new URL(discoveryUrl);
    // the URL class keeps the brackets around an IPv6 address
    const isIpAddress = isIP(hostname.replace(/^\[|\]$/g, "")) !== 0;
    return {
        host: isIpAddress ? await extractFullyQualifiedDomainName() : hostname,
        port: parseInt(port, 10),
        path: pathname || "/"
    };
}

/**
 * a RegisterServerManager that declare the server the OPCUA Bonjour service
 * available on the current computer
 */
export class RegisterServerManagerMDNSONLY extends EventEmitter implements IRegisterServerManager {
    public discoveryServerEndpointUrl = "";

    private server?: OPCUABaseServer;
    private bonjour: BonjourHolder;
    private _state: RegisterServerManagerStatus = RegisterServerManagerStatus.NOT_APPLICABLE;

    constructor(options: { server: OPCUABaseServer }) {
        super();
        this.server = options.server;
        assert(this.server);
        assert(this.server instanceof OPCUABaseServer);
        this.bonjour = new BonjourHolder();
        this._state = RegisterServerManagerStatus.INITIALIZING;
    }

    public async stop(): Promise<void> {
        if (this.bonjour) {
            this._state = RegisterServerManagerStatus.UNREGISTERING;
            await this.bonjour.stopAnnouncedOnMulticastSubnet();
            this.emit("serverUnregistered");
            this._state = RegisterServerManagerStatus.INACTIVE;
        }
    }

    public async start(): Promise<void> {
        /* c8 ignore start */
        if (!this.server) {
            throw new Error("internal error");
        }
        /* c8 ignore stop */
        assert(this.server instanceof OPCUABaseServer);

        const capabilities = this.server.capabilitiesForMDNS;
        if (!this.server.serverInfo.applicationUri) {
            throw new Error("internal error: expecting a valid applicationUri");
        }
        const name = this.server.serverInfo.applicationUri;
        const { host, port, path } = await discoveryUrlToAnnouncement(this.server.getEndpointUrl());

        this._state = RegisterServerManagerStatus.REGISTERING;
        await this.bonjour.announcedOnMulticastSubnet({
            capabilities: capabilities,
            name: name,
            path,
            host,
            port
        });
        this._state = RegisterServerManagerStatus.WAITING;
        this.emit("serverRegistered");
    }

    public dispose(): void {
        assert(!this.bonjour.isStarted());
        assert(this.server);
        this.server = undefined;
    }
    public getState(): RegisterServerManagerStatus {
        return this._state;
    }
}

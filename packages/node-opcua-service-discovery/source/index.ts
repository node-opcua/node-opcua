/**
 * @module node-opcua-service-discovery
 */

export type {
    FindServersOnNetworkRequestOptions,
    FindServersRequestOptions,
    RegisterServer2RequestOptions,
    RegisterServerRequestOptions
} from "node-opcua-types";
export {
    FindServersOnNetworkRequest,
    FindServersOnNetworkResponse,
    FindServersRequest,
    FindServersResponse,
    MdnsDiscoveryConfiguration,
    RegisteredServer,
    RegisterServer2Request,
    RegisterServer2Response,
    RegisterServerRequest,
    RegisterServerResponse,
    ServerOnNetwork
} from "node-opcua-types";
export type { Announcement } from "./Announcement.js";
export {
    announcementToServiceConfig,
    sanitizeMdnsName,
    shortenMdnsName,
    truncateMdnsName
} from "./announcement_to_service_config.js";
export { BonjourHolder, multicastDNSInstanceCount } from "./bonjourHolder.js";
export { serverCapabilities } from "./server_capabilities.js";
export {
    isSameService,
    serviceToString
} from "./tools.js";

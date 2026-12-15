import type { ServiceConfig } from "sterfive-bonjour-service";
import type { Announcement } from "./Announcement.js";

/**
 * Make a DNS-SD instance name safe: the name is placed in a single DNS label,
 * so a dot would be read back as a label separator and only the part before the
 * first dot would survive on the browsing side (e.g. `urn:myhost.local:AA`
 * becomes `urn:myhost`), making distinct servers collide under one name.
 * Dots are replaced with hyphens, which are valid in a label.
 */
export function sanitizeMdnsName(name: string): string {
    return name.replace(/\./g, "-");
}

/**
 * Convert an OPCUA mDNS Announcement into a ServiceConfig
 * @param announcement
 * @returns
 */
export function announcementToServiceConfig(announcement: Announcement): ServiceConfig {
    const serviceConfig: ServiceConfig = {
        name: sanitizeMdnsName(announcement.name),
        port: announcement.port,
        protocol: "tcp",
        host: announcement.host,
        txt: {
            caps: announcement.capabilities.sort().join(","),
            path: announcement.path
        },
        type: "opcua-tcp"
    };

    return serviceConfig;
}

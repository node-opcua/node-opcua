import { createHash } from "node:crypto";
import type { ServiceConfig } from "sterfive-bonjour-service";
import type { Announcement } from "./Announcement.js";

/**
 * The longest name of a server on mDNS, in bytes: OPC UA Part 4 §7.13.2 asks for less than 64 bytes,
 * which is also the limit of a DNS label.
 */
const maxMdnsNameLength = 63;

/** Cut `name` to `maxLength` bytes of UTF-8 at most, and never in the middle of a character. */
export function truncateMdnsName(name: string, maxLength = maxMdnsNameLength): string {
    const bytes = Buffer.from(name, "utf-8");
    if (bytes.length <= maxLength) {
        return name;
    }
    let end = maxLength;
    // 0b10xxxxxx is a continuation byte: go back to the start of the character
    while (end > 0 && (bytes[end] & 0xc0) === 0x80) {
        end--;
    }
    return bytes.toString("utf-8", 0, end);
}

/**
 * Make a name fit in 63 bytes, and keep it unique: two long names (applicationUris for instance) often
 * differ by their last characters only, so the end of a long name is replaced by a hash of the whole name.
 */
export function shortenMdnsName(name: string): string {
    if (Buffer.byteLength(name, "utf-8") <= maxMdnsNameLength) {
        return name;
    }
    const suffix = `-${createHash("sha256").update(name).digest("hex").substring(0, 8)}`;
    return truncateMdnsName(name, maxMdnsNameLength - suffix.length) + suffix;
}

/**
 * Make a DNS-SD instance name safe: the name is placed in a single DNS label,
 * so a dot would be read back as a label separator and only the part before the
 * first dot would survive on the browsing side (e.g. `urn:myhost.local:AA`
 * becomes `urn:myhost`), making distinct servers collide under one name.
 * Dots are replaced with hyphens, which are valid in a label.
 * A name that is too long for a label is shortened: its record could not be decoded.
 */
export function sanitizeMdnsName(name: string): string {
    return shortenMdnsName(name.replace(/\./g, "-"));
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

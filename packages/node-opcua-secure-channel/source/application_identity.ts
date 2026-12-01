import type { IEcKeyOperations } from "node-opcua-crypto";
import type { Certificate, IKeyOperations } from "node-opcua-crypto/web";

/**
 * A certificate chain of an application and the key of its first certificate,
 * as opaque operations.
 * @internal node-opcua plumbing: may change in a minor release.
 */
export interface ApplicationIdentity {
    certificateChain: Certificate[];
    keyOperations: IKeyOperations | IEcKeyOperations;
}

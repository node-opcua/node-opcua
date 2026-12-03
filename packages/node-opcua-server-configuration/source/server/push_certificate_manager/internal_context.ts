import type { CertificateManager } from "node-opcua-certificate-manager";
import type { NodeId } from "node-opcua-nodeid";
import type { CertificateSlot } from "node-opcua-pki";
import { FileTransactionManager } from "../file_transaction_manager.js";

export type ActionQueue = (() => Promise<void>)[];

/** The id of the first certificate of a group, in the state of a transaction. */
export const defaultTargetId = "default";

export interface IPushCertificateManagerServer {
    applicationGroup?: CertificateManager;
    userTokenGroup?: CertificateManager;
    httpsGroup?: CertificateManager;
    applicationUri: string;
    /** DNS host names to request in a CreateSigningRequest's SAN, matching the server's own self-signed certificate. */
    dns?: string[];
    /** IP addresses to request in a CreateSigningRequest's SAN, matching the server's own self-signed certificate. */
    ip?: string[];

    getCertificateManager(groupName: string): CertificateManager | null;
    getCertificateTypes(groupName: string): NodeId[] | undefined;
    emit(eventName: string | symbol, ...args: unknown[]): boolean;
}

export class PushCertificateManagerInternalContext {
    public readonly map: { [key: string]: CertificateManager } = {};
    public readonly certificateTypes: { [key: string]: NodeId[] } = {};
    /** true for a group that was given no list of certificate types: its types follow its key */
    public readonly certificateTypesFollowKey: { [key: string]: boolean } = {};
    public readonly fileTransactionManager = new FileTransactionManager();
    /**
     * The certificate manager of a new key that the transaction made, for each
     * certificate: "default" for the first certificate, or the name of a slot.
     * A new key of one certificate is never used to check the certificate of another.
     */
    public readonly tmpCertificateManagers = new Map<string, CertificateManager>();
    /** The slots whose files the transaction changes: their key is read again after ApplyChanges. */
    public readonly changedSlots = new Map<string, CertificateSlot>();
    public actionQueue: ActionQueue = [];
    public operationInProgress = false;

    constructor(private readonly server: IPushCertificateManagerServer) {}

    /** The certificate manager of the new key of the first certificate, when the transaction made one. */
    get tmpCertificateManager(): CertificateManager | undefined {
        return this.tmpCertificateManagers.get(defaultTargetId);
    }
    set tmpCertificateManager(value: CertificateManager | undefined) {
        if (value) {
            this.tmpCertificateManagers.set(defaultTargetId, value);
        } else {
            this.tmpCertificateManagers.delete(defaultTargetId);
        }
    }

    /** Disposes the certificate managers of the new keys and forgets the slots of the transaction. */
    public async clearTransactionTargets(): Promise<void> {
        const managers = [...this.tmpCertificateManagers.values()];
        this.tmpCertificateManagers.clear();
        this.changedSlots.clear();
        for (const manager of managers) {
            await manager.dispose();
        }
    }

    get applicationGroup() {
        return this.server.applicationGroup;
    }
    get userTokenGroup() {
        return this.server.userTokenGroup;
    }
    get httpsGroup() {
        return this.server.httpsGroup;
    }
    get applicationUri() {
        return this.server.applicationUri;
    }
    get dns() {
        return this.server.dns;
    }
    get ip() {
        return this.server.ip;
    }

    getCertificateManager(groupName: string) {
        return this.server.getCertificateManager(groupName);
    }
    getCertificateTypes(groupName: string) {
        return this.server.getCertificateTypes(groupName);
    }
    emit(eventName: string | symbol, ...args: unknown[]) {
        return this.server.emit(eventName, ...args);
    }

    public async dispose(): Promise<void> {
        await this.clearTransactionTargets();

        if (this.fileTransactionManager) {
            await this.fileTransactionManager.abortTransaction();
        }

        this.actionQueue.length = 0;
    }
}

/**
 * @module node-opcua-client-private
 */
import type { SubscriptionId } from "../../client_session.js";

/**
 * - `beforeHook`:    the new session exists, and the hook is not called yet (or must be called again)
 * - `hook`:          the hook `beforeSubscriptionRecreate` is running
 * - `hookFailed`:    the new session is active, and the hook refused to continue: a next attempt calls it again
 * - `subscriptions`: the hook succeeded, the subscriptions are transferred or created again
 */
export type RepairStep = "beforeHook" | "hook" | "hookFailed" | "subscriptions";

/**
 * What remains to do on a session that replaces a lost one.
 * @internal
 */
export class UnfinishedRepair {
    public step: RepairStep = "beforeHook";

    /** the subscriptions of the lost session that are neither transferred nor created again */
    readonly #pending: Set<SubscriptionId>;
    /** those that a TransferSubscriptions request of this session named: the server may have transferred them */
    readonly #transferRequested = new Set<SubscriptionId>();

    constructor(subscriptionIds: SubscriptionId[]) {
        this.#pending = new Set(subscriptionIds);
    }

    public get pendingSubscriptions(): SubscriptionId[] {
        return [...this.#pending];
    }

    public isPending(subscriptionId: SubscriptionId): boolean {
        return this.#pending.has(subscriptionId);
    }

    /** true when the repair has not reached the subscriptions yet, and the request names one that is pending */
    public concerns(request: unknown): boolean {
        if (this.#pending.size === 0 || this.step === "subscriptions") return false;
        const { subscriptionId, subscriptionIds } = request as {
            subscriptionId?: SubscriptionId;
            subscriptionIds?: ArrayLike<SubscriptionId> | null;
        };
        if (subscriptionId !== undefined && this.#pending.has(subscriptionId)) return true;
        return Array.from(subscriptionIds ?? []).some((id) => this.#pending.has(id));
    }

    public noteTransferRequested(subscriptionIds: SubscriptionId[]): void {
        for (const id of subscriptionIds) this.#transferRequested.add(id);
    }

    public wasTransferRequested(subscriptionId: SubscriptionId): boolean {
        return this.#transferRequested.has(subscriptionId);
    }

    /** the subscription is transferred, created again, or marked as incomplete for the Republish step */
    public settle(subscriptionId: SubscriptionId): void {
        this.#pending.delete(subscriptionId);
        this.#transferRequested.delete(subscriptionId);
    }

    /**
     * The server gave this identifier to a new subscription: the lost one no longer exists, and an answer that
     * the identifier belongs to this session says nothing about it. When the client still uses the identifier
     * (`isKnown`), its subscription must be created again.
     */
    public onIdentifierReused(subscriptionId: SubscriptionId, isKnown: boolean): void {
        this.#transferRequested.delete(subscriptionId);
        if (!isKnown) this.#pending.delete(subscriptionId);
    }
}

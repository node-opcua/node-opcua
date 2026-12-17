/**
 * @module node-opcua-address-space
 *
 * Where the address-space-wide HistoryStore lives.
 *
 * Held in a WeakMap keyed by the address space (not as a static on AddressSpaceImpl, which
 * would make the historical-access code import AddressSpaceImpl from a module AddressSpaceImpl
 * itself imports) and not in a single global, so that two address spaces in one process can
 * use two different stores.
 */
import type { HistoryStore, IAddressSpace } from "node-opcua-address-space-base";

const stores = new WeakMap<IAddressSpace, HistoryStore>();

/**
 * Install the history store (outbound port) an address space uses for every historizing
 * variable that does not pass its own `store` option to `installHistoricalDataNode`.
 * Pass `undefined` to uninstall.
 *
 * @example
 * ```ts
 * const addressSpace = AddressSpace.create();
 * installHistoryStore(addressSpace, new BufferedHistoryStore({ store: new SqliteHistoryStore(...) }));
 *
 * // every historizing variable now reads/writes through the store:
 * addressSpace.installHistoricalDataNode(myVariable);
 * ```
 *
 * @param addressSpace the address space to install the store on
 * @param store the store, or undefined to uninstall
 * @see HistoryStore, getHistoryStore
 */
export function installHistoryStore(addressSpace: IAddressSpace, store: HistoryStore | undefined): void {
    if (store) {
        stores.set(addressSpace, store);
    } else {
        stores.delete(addressSpace);
    }
}

/**
 * the history store installed on an address space with {@link installHistoryStore}, if any.
 *
 * @param addressSpace the address space to look up
 * @returns the installed store, or undefined
 */
export function getHistoryStore(addressSpace: IAddressSpace): HistoryStore | undefined {
    return stores.get(addressSpace);
}

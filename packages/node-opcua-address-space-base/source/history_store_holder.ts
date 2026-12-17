/**
 * @module node-opcua-address-space-base
 *
 * Where the address-space-wide HistoryStore lives.
 *
 * Held in a WeakMap keyed by the address space (not as a static on an AddressSpace class, which
 * would make the historical-access code import the class from a module the class itself imports)
 * and not in a single global, so that two address spaces in one process can use two different
 * stores. Lives next to the port so every layer of the stack (node objects, compact store) can
 * see the installed store.
 */
import type { HistoryStore } from "./history_store.js";

// keyed by any address-space-like object: the full IAddressSpace interface is not required,
// the compact StoreAddressSpace is a valid key too
const stores = new WeakMap<object, HistoryStore>();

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
 * @param addressSpace the address space (any address-space object) to install the store on
 * @param store the store, or undefined to uninstall
 * @see HistoryStore, getHistoryStore
 */
export function installHistoryStore(addressSpace: object, store: HistoryStore | undefined): void {
    if (store) {
        stores.set(addressSpace, store);
    } else {
        stores.delete(addressSpace);
    }
}

/**
 * the history store installed on an address space with {@link installHistoryStore}, if any.
 *
 * @param addressSpace the address space (any address-space object) to look up
 * @returns the installed store, or undefined
 */
export function getHistoryStore(addressSpace: object): HistoryStore | undefined {
    return stores.get(addressSpace);
}

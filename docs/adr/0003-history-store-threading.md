# ADR 0003: the history buffer stays in the address-space thread; the store may live in another thread

Status: accepted

## Context

HistoryRead/HistoryUpdate now go through a `HistoryStore` port (`node-opcua-address-space-base`),
with `BufferedHistoryStore` (write-behind window + pending queue, in `node-opcua-address-space`)
as the decorator in front of a real adapter (in-memory today, SQL adapters in
`node-opcua-history-sql` tomorrow).

Two placement questions come up:

1. Where does the *buffer* live? The `value_changed` event that feeds history is synchronous
   and on the OPC UA server thread; `BufferedHistoryStore.insert` must stay non-blocking.
2. Where does the *store* live? `node:sqlite`'s `DatabaseSync` is synchronous: calling it on the
   server thread blocks every other request. PostgreSQL (`pg`) is async and safe on the main
   thread, but a busy database can still add latency to the server loop.

## Decision

- **The buffer belongs to the core, on the address-space thread.** `BufferedHistoryStore`
  stays in front of the port on the server thread: `insert` only appends to memory (window +
  pending queue), reads merge window and backing store. This is what keeps `value_changed`
  fast and gives read-your-writes.
- **The store may live in another thread, and the port is what makes that possible without
  touching the core.** A store adapter is just `HistoryStore`; a
  `WorkerHistoryStore` adapter (future work, `node-opcua-history-sql`) forwards
  `insert`/`insertBatch`/`queryRaw`/`findBoundBefore`/`findBoundAfter` over
  `worker_threads` `postMessage`, with the SQL driver owned by the worker. The buffer is the
  hand-off point: the server thread never waits on the database.
- **Rule of thumb:** synchronous drivers (`node:sqlite`) must be wrapped in the worker
  adapter; async drivers (`pg`, time-series clients) may run on the main thread, and benefit
  from the worker wrapper only under load.
- The flush timer of `BufferedHistoryStore` fires on the caller thread; with a worker-backed
  store the flush only posts messages, so it stays cheap.

## Consequences

- `SqliteHistoryStore` must be documented as "wrap in the worker adapter on a server" until
  the worker adapter ships; using it directly blocks the event loop on each flush batch.
- Continuation cursors are opaque strings, so they cross the thread boundary unchanged —
  keyset pagination works identically in a worker.
- `DataValue` payloads cross the boundary as binary-encoded blobs (see the SQL adapters), not
  as live objects, so no structured-clone hazards with ExtensionObjects.

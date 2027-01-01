# node-opcua-address-space-rust

Rust-backed address space adapter for node-opcua (US-14.9).

Wraps the [rust-opcua](../rust-opcua) compact address space through NAPI-RS bindings,
providing a node-opcua-like API with dramatically faster fill and lower memory usage.

## Benchmark (100k nodes, Apple Silicon, Node 26)

| Metric | TS Compact | Rust/NAPI | Winner |
|---|---|---|---|
| Fill 100k nodes | 16,025ms | 189ms | **Rust 85x** |
| Memory/node | 0.97KB | 0.41KB | **Rust 2.4x less** |
| Read (individual) | 32ms | 307ms | TS 9.7x |
| Read (batch 50k) | 21ms | 245ms | TS 11.5x |

**At 1M nodes:** Rust uses ~410MB vs TS ~969MB, and fills in ~2s vs ~160s.

## Prerequisites

1. **Build the NAPI addon** (from rust-opcua):
   ```bash
   cd /Users/etienne/sterfive/rust-opcua/address-space-napi
   npm install && npx napi build --platform
   ```

2. **Build this package** (from node-opcua):
   ```bash
   cd packages/node-opcua-address-space-rust
   pnpm build
   ```

## Usage

```typescript
import { RustAddressSpace } from "node-opcua-address-space-rust";

const space = new RustAddressSpace();

// Namespaces
const ns = space.registerNamespace("urn:demo");
space.setDefaultNamespace(ns);

// Add variables — NodeId patterns mirror node-opcua:
const h1 = space.addVariable({ browseName: "Temp", value: 42.5 });
// → auto numeric NodeId (counter from 1000)

const h2 = space.addVariable({ nodeId: "i=234", browseName: "Pressure", value: 101.3 });
// → shorthand: ns=<default>;i=234

const h3 = space.addVariable({ nodeId: "s=MySensor", browseName: "Humidity", value: 65.0 });
// → shorthand: ns=<default>;s=MySensor

const h4 = space.addVariable({ nodeId: `ns=${ns};i=1001`, browseName: "Flow", value: 10.0 });
// → full NodeId

// Read
space.readValue(h1);                    // 42.5 (decoded in Rust)
space.readDataValue(h1);                // node-opcua DataValue
space.readValueEncoded(h1);             // Buffer (zero-copy encoded bytes)
space.readValuesBatch([h1, h2, h3]);   // [42.5, 101.3, 65.0]
space.readValuesEncodedBatch([h1, h2]); // { data: Buffer, offsets: number[] }

// Authorization (Authorizer runs in Rust)
space.checkRead(h1, [], 1);                        // 0 (Good) — no roles, mode=None
space.checkRead(h1, ["ns=0;i=15644"], 1);          // 0 (Good) — anonymous
space.checkRead(h1, ["ns=0;i=15680"], 3);          // 0 (Good) — operator + SignAndEncrypt
```

## Configuration

| Option | Default | Description |
|---|---|---|
| `napiPath` | `rust-opcua/address-space-napi/index.js` | Path to the NAPI loader |
| `RUST_OPCUA_NAPI_PATH` env | same | Override via environment variable |

## Architecture

```
node-opcua (TS)          Adapter (this package)     NAPI              Rust
───────────────          ──────────────────────     ────              ────
RustAddressSpace  ────▶  type conversion      ────▶  CompactSpace  ──▶  CompactAddressSpace
                      hot-read cache (plan)         zero-copy Buffer      Authorizer
                      NodeId tracking                                        nodeid_auto
```

- **Storage, fill, authorization** run in Rust (85x fill, 2.4x less memory)
- **Type conversion, API surface** run in TypeScript
- **Read gap** (TS 9.7x faster) is NAPI boundary + blob decode — mitigated by batch APIs and planned hot-read cache

## Testing

```bash
pnpm build && pnpm test
```

Requires the NAPI addon to be built first (see Prerequisites).

## Roadmap

- [x] NAPI bindings + benchmark suite (rust-opcua)
- [x] Adapter package skeleton + tests
- [ ] NodeSet loading through Rust backend
- [ ] Hot-read cache for frequent reads
- [ ] Write API (US-14.6)
- [ ] Change feed / notifications
- [ ] SAB mirror for multi-threaded reads

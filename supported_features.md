# 🧭 Supported Features

node-opcua implements the OPC UA specification (version 1.05) for **servers and clients**, in
TypeScript, on Node.js. This page lists what it supports, using the **official names of the OPC UA
profiles and facets** ([OPC Foundation profile reporting](https://profiles.opcfoundation.org/)),
so you can compare it line by line with any other SDK.

> **How these statuses are checked.** Every night the server runs the OPC Foundation
> Compliance Test Tool (UACTT 1.05.06). A facet is marked ✅ when the code implements it and the
> CTT test scripts of its conformance units pass. The CTT column says what the CTT could check.
> This is a self-assessment, not an OPC Foundation certification.
> Last run: node-opcua **2.190.0**, December 2026.

### Legend

| | Meaning |
|---|---|
| ✅ | Supported |
| 🌓 | Partly supported (the comment says what is missing) |
| 🧪 | Experimental: off by default, API may change. See [EXPERIMENTAL.md](EXPERIMENTAL.md) |
| 🔧 | Supported by node-opcua; your application completes it (the comment says what) |
| 💼 | Provided by a [Sterfive commercial module](#sterfive-solutions-and-components) |
| ❌ | Not yet. **Sponsor wanted**: [help us build it](https://github.com/sponsors/node-opcua) |

**CTT column:** ✔ the CTT scripts pass (n/m: n of the m mandatory units ran a real test script) · ✋ needs manual steps in the CTT · ➖ not exercised by the CTT

### Contents

1. [Server profiles](#server-profiles)
2. [Server facets](#server-facets)
3. [Security](#security)
4. [Transport and discovery](#transport-and-discovery)
5. [Client facets](#client-facets)
6. [Beyond the specification](#beyond-the-specification)
7. [Sterfive solutions and components](#sterfive-solutions-and-components)
8. [Services at a glance](#services-at-a-glance)

---

<a id="server-profiles"></a>

## 🖥️ Server profiles

| Profile | Status | CTT | Comment |
|---|:---:|:---:|---|
| Nano Embedded Device 2017 / 2022 / 2025 Server Profile | ✅ | ✔ 10/15 · 10/19 · 10/18 | |
| Micro Embedded Device 2017 / 2022 / 2025 Server Profile | ✅ | ✔ 13/19 · 17/29 · 17/28 | |
| Embedded 2017 / 2022 / 2025 UA Server Profile | ✅ | ✔ 20/28 · 29/47 · 29/46 | |
| Standard 2017 / 2022 / 2025 UA Server Profile | ✅ | ✔ 31/45 · 31/51 · 31/50 | |

No mandatory unit of these profiles fails in the CTT. The counts show how many of the mandatory
conformance units ran a real test script and passed; the others are manual in the CTT (such as
*Protocol UA TCP*, which a test lab checks by hand) or need a test setup the CTT server does not
offer yet.

<a id="server-facets"></a>

## 🧩 Server facets

### Core and information model

| Facet | Status | CTT | Comment |
|---|:---:|:---:|---|
| Core 2017 / 2022 Server Facet | ✅ | ✔ | |
| Base Server Behaviour Facet | ✅ | ✋ | |
| Method / Method 2022 Server Facet | ✅ | ✔ | |
| Data Access Server Facet | ✅ | ✔ | AnalogItem, EUInformation, TwoState, MultiState |
| ComplexType 2017 Server Facet | ✅ | ✔ | DataTypeDefinition (1.04) and DataTypeDictionary (1.03) |
| Exposes Type System Server Facet | ✅ | ✔ | |
| State Machine 2022 Server Facet | ✅ | ✔ | |
| Model Change Event Server Facet | ✅ | ➖ | raised automatically when nodes are added or deleted |
| AliasName Server Facet | ✅ | ✔ | see [alias_names.md](documentation/alias_names.md) |
| Attribute WriteMask Server Facet | ✅ | ✔ | |
| File Access Server Facet | ✅ | ➖ | FileType, fully supported; for folders (FileDirectoryType) use 💼 FileTransferEx |
| Temporary File Access Server Facet | ❌ | ➖ | |
| Node Management Server Facet | ❌ | ➖ | AddNodes, AddReferences, DeleteNodes, DeleteReferences |
| Query Server Facet | ❌ | ➖ | |
| Request State Change Server Facet (Cancel) | ❌ | ➖ | |
| Sessionless Server Facet | ❌ | ➖ | |

### Subscriptions and events

| Facet | Status | CTT | Comment |
|---|:---:|:---:|---|
| Embedded DataChange Subscription 2022 Server Facet | ✅ | ✔ | |
| Standard DataChange Subscription 2022 Server Facet | ✅ | ✔ | |
| Enhanced DataChange Subscription 2017 Server Facet | ✅ | ✔ | SetTriggering, Republish, TransferSubscriptions, deadband absolute and percent |
| Durable Subscription 2022 Server Facet | 🔧 | ✔ | SetSubscriptionDurable, lifetime up to 2400 h; keeping the queues across a restart is up to your application |
| Aggregate Subscription Server Facet | ❌ | ➖ | AggregateFilter on monitored items |
| Standard Event Subscription 2022 Server Facet | ✅ | ✔ | |
| Address Space Notifier Server Facet | ✅ | ✔ | |
| EventFilter: select clauses | ✅ | ✔ | any field of the event type and its subtypes |
| EventFilter: where clause | 🌓 | ✔ | Part 4 §7.7 allows the basic operators and OfType here. Supported: Equals, GreaterThan, LessThan, GreaterThanOrEqual, LessThanOrEqual, Between, InList, And, Or, Not, OfType. Not yet: IsNull, Like, Cast, BitwiseAnd, BitwiseOr |

### Alarms and Conditions

| Facet | Status | CTT | Comment |
|---|:---:|:---:|---|
| A & C Base Condition 2022 Server Facet | ✅ | ✔ 9/16 | |
| A & C Acknowledgeable Alarm 2022 Server Facet | ✅ | ✔ 9/17 | |
| A & C Alarm 2022 Server Facet | ✅ | ✔ 9/19 | shelving (TimedShelve2, Unshelve2), suppression, OutOfService, silence |
| A & C Exclusive Alarming 2022 Server Facet | ✅ | ✔ 9/20 | Limit, Deviation, Level, RateOfChange |
| A & C Non-Exclusive Alarming 2022 Server Facet | ✅ | ✔ 9/20 | Limit, Deviation, Level, RateOfChange |
| A & C Enable 2022 Server Facet | ✅ | ✔ 9/17 | |
| A & C Refresh2 2022 Server Facet | ✅ | ✔ 9/17 | ConditionRefresh and ConditionRefresh2 |
| A & C CertificateExpiration 2022 Server Facet | ✅ | ✔ 9/19 | follows each certificate of a group |
| A & C Previous Instances 2022 Server Facet | ✅ | ✔ 9/16 | |
| OffNormal, SystemOffNormal, Discrete alarms | ✅ | | |
| A & C Dialog 2022 Server Facet | ❌ | ➖ | |
| A & C AlarmMetrics Server Facet | ❌ | ➖ | |

The A & C units the CTT has not checked yet (*A & C Basic*, *A & C Refresh* and the units that
build on them) need a test alarm that changes state on its own; the test server is getting one.

### Historical Access

| Facet | Status | CTT | Comment |
|---|:---:|:---:|---|
| Historical Raw Data 2022 Server Facet | ✅ | ✋ | built-in in-memory historian; plug in your own storage |
| Historical Access Modified Data 2022 Server Facet | ✅ | ✋ | |
| Historical Aggregate 2022 Server Facet | ✅ | ✋ | ReadProcessed, with `node-opcua-aggregates` |
| Historical Access Structured Data 2022 Server Facet | ✅ | ✔ | |
| Historical Data AtTime 2022 Server Facet | ❌ | ✋ | |
| Base Historical Event 2022 Server Facet | ❌ | ✋ | |
| Historical Data / Event Insert, Replace, Update, Delete | ❌ | ✋ | HistoryUpdate |
| Historical Annotation 2022 Server Facet | ❌ | ✋ | |

### Diagnostics, auditing, redundancy

| Facet | Status | CTT | Comment |
|---|:---:|:---:|---|
| Server, Session and Subscription diagnostics | ✅ | ✔ | |
| Auditing 2022 Server Facet | ✅ | ✔ 10/17 | opt in with `isAuditing` |
| Client Redundancy Server Facet | ✅ | ✔ | |
| Redundancy Visible Server Facet | ❌ | ➖ | |
| Redundancy Transparent Server Facet | ❌ | ➖ | |

<a id="security"></a>

## 🔐 Security

### Security policies

| Security policy | Status | CTT | Comment |
|---|:---:|:---:|---|
| SecurityPolicy – None | ✅ | ✔ | |
| SecurityPolicy [B] – Basic256Sha256 | ✅ | ✔ | |
| SecurityPolicy [A] – Aes128-Sha256-RsaOaep | ✅ | ✔ | |
| SecurityPolicy – Aes256-Sha256-RsaPss | ✅ | ✔ | |
| SecurityPolicy – Basic128Rsa15 | ✅ | ✔ | deprecated by the specification |
| SecurityPolicy – Basic256 | ✅ | ✔ | deprecated by the specification |
| SecurityPolicy [ECC-B] – ECC-nistP256 | 🧪 | ➖ | also ECC_nistP256_AesGcm and ECC_nistP256_ChaChaPoly |
| SecurityPolicy – ECC-nistP384-AesGcm | 🧪 | ➖ | also ECC_nistP384_ChaChaPoly |
| SecurityPolicy – brainpool, curve25519, curve448 | ❌ | ➖ | |
| Message security modes Sign and SignAndEncrypt | ✅ | ✔ | |

### User tokens and access control

| Facet | Status | CTT | Comment |
|---|:---:|:---:|---|
| User Token – Anonymous Server Facet | ✅ | ✔ | |
| User Token – User Name Password Server Facet | ✅ | ✔ | per-endpoint token lists, `allowUnsecurePassword` |
| User Token – X509 Certificate Server Facet | ✅ | ✔ | |
| User Token – JWT / Issued Token Server Facet | ❌ | ➖ | |
| Security User Access Control Full | ✅ | ✔ | RolePermissions, UserRolePermissions, AccessRestrictions |
| User Role Management 2022 Server Facet | ✅ | ➖ | RoleSet methods (AddIdentity, AddApplication, AddEndpoint, ...); see [role_based_security.md](documentation/role_based_security.md) |

### Certificate management

| Facet | Status | CTT | Comment |
|---|:---:|:---:|---|
| Global Certificate Management Server Facet (push model) | ✅ | ✔ | UpdateCertificate, CreateSigningRequest, GetRejectedList, ApplyChanges, TrustList, GetCertificates |
| Pull model (GDS client) | 💼 | | Sterfive GDS |
| Private keys in an HSM or a KMS | ✅ | | see [using_hsm_kms_keys.md](documentation/using_hsm_kms_keys.md) |

<a id="transport-and-discovery"></a>

## 🌐 Transport and discovery

| Profile | Status | CTT | Comment |
|---|:---:|:---:|---|
| UA-TCP UA-SC UA-Binary | ✅ | ✋ | client and server |
| Reverse Connect | ✅ | | client and server; see [reverse_connect.md](documentation/reverse_connect.md) |
| WSS UA-SC UA-Binary | 🌓 | ➖ | browser client only (`node-opcua-client-browser`) |
| HTTPS UA-Binary, HTTPS UA-JSON, WSS UA-JSON | ❌ | ➖ | |
| SOAP-HTTP WS-SC UA-XML | ❌ | ➖ | deprecated by the specification |
| Local Discovery Server (RegisterServer, RegisterServer2) | ✅ | | `node-opcua-local-discovery-server` |
| LDS-ME, multicast discovery (FindServersOnNetwork) | ✅ | | mDNS |
| Global Discovery Server | 💼 | | Sterfive GDS |

<a id="client-facets"></a>

## 👤 Client facets

The CTT tests servers; the client statuses come from the code and its tests.

| Facet | Status | Comment |
|---|:---:|---|
| Core 2022 Client Facet, Base Client Behaviour Facet | ✅ | reconnection, with transfer of subscriptions |
| AddressSpace Lookup Client Facet | ✅ | Browse, TranslateBrowsePath, crawler |
| Attribute Read / Write Client Facet | ✅ | |
| DataChange Subscriber Client Facet | ✅ | |
| Event Subscriber Client Facet | ✅ | |
| Method Client Facet | ✅ | |
| Discovery Client Facet | ✅ | FindServers, GetEndpoints, FindServersOnNetwork |
| Advanced Type Programming Client Facet | ✅ | custom structures decoded from the server's type definitions |
| Historical Access Client Facet | ✅ | raw, modified, processed (aggregates) |
| A & C client | ✅ | acknowledge, confirm, shelve, ConditionRefresh |
| File Access Client Facet | ✅ | |
| Security policies and user tokens | ✅ | the same as the server, ECC 🧪 |
| Query Client Facet | 🌓 | QueryFirst only |
| Node Management Client Facet | ❌ | |
| Redundant Client Facet | ❌ | |
| Global Certificate Management Client Facet | 💼 | Sterfive GDS |

<a id="beyond-the-specification"></a>

## 🚀 Beyond the specification

What node-opcua brings on top of the profiles.

| Feature | Status | What it gives you |
|---|:---:|---|
| Front-thread engine | 🧪 | a server that spreads its sessions over several cores (`FrontThreadEngine`) |
| Compact address space | 🧪 | a smaller memory footprint for large address spaces (`compactAddressSpace`) |
| JSON NodeSet (OPC 10000-6 Annex I) | ✅ | read and write nodesets as JSON and JSONL (`node-opcua-uanodeset-json`) |
| NodeSet-NDJSON load cache | ✅ | nodesets load faster from a cache shipped beside them; see [the RFC](documentation/rfc/nodeset-ndjson.md) |
| NodeSet as RDF | ✅ | export an information model to RDF (`node-opcua-uanodeset-rdf`) |
| 40+ companion specifications | ✅ | DI, Machinery, Robotics, PackML, IJT, LADS, AutoID, ... as ready-to-load npm packages |
| TypeScript from a nodeset | ✅ | typed interfaces generated from any NodeSet2.xml |
| PseudoSession | ✅ | the client API on an address space without a server, for tests |
| Client proxy and crawler | ✅ | objects that follow the server's nodes; a full address-space crawl |
| Getters and setters with the session context | ✅ | per-user values, partial writes with their index range |
| Encrypted private keys, HSM and KMS keys | ✅ | the private key never has to sit in clear on disk |
| ESM and CommonJS | ✅ | both builds, see [migrating_to_esm.md](documentation/migrating_to_esm.md) |

<a id="sterfive-solutions-and-components"></a>

## 💼 Sterfive solutions and components

[Sterfive](https://www.sterfive.com), the maintainers of node-opcua, build these on top of it.

### Solutions

| Solution | What it does |
|---|---|
| [OPC UA Aggregator](https://www.sterfive.com/product/aggregator) | connects to hundreds of OPC UA servers and serves them as one address space, one session |
| [OPC UA Omni-Edge](https://www.sterfive.com/product/omni-edge) | exposes S7, Modbus, EtherNet/IP, EtherCAT, IO-Link, other OPC UA servers and Redis as one OPC UA server, from a YAML file |
| [OPC UA Data Diode](https://www.sterfive.com/product/opcua-data-diode) | replicates an address space through a hardware data diode, one way only |
| [Sterfive GDS](https://www.sterfive.com/product/opcua-gds) | Global Discovery Server: certificate issuance, renewal, trust lists and revocation, PULL and PUSH |
| [OPC UA Toolbox](https://www.sterfive.com/product/toolbox) | command line: analyse a server and rebuild its nodeset.xml |
| [OPC UA for Node-RED](https://www.sterfive.com/product/for-node-red) | OPC UA nodes for Node-RED, built on node-opcua |
| [OPC UA Modeler](https://opcua-modeler.sterfive.io) | write information models in YAML, get NodeSet2.xml; its DSL is [open source](https://github.com/node-opcua/opcua-modeler) |

### Developer components (NodeOPCUA membership)

| Component | Adds |
|---|---|
| [PubSub](https://www.sterfive.com/component/opcua-pubsub): `@sterfive/node-opcua-pubsub-server`, `-client` | PubSub: UADP Publisher and Subscriber profiles, PubSub-Aes128/256-CTR |
| [GDS](https://www.sterfive.com/component/node-opcua-gds): `@sterfive/node-opcua-gds` | GDS server and client, pull model of certificate management |
| [Optimized client](https://www.sterfive.com/component/opcua-optimized-client): `@sterfive/node-opcua-optimized-client` | a client session that follows the server's operation limits and batches requests |
| FileTransferEx | FileDirectoryType: folders and files on the server |
| [Crawler](https://www.sterfive.com/component/crawler): `@sterfive/crawler` | a fast address-space crawler, on the optimized client |

Ask for them at [support.sterfive.com](https://support.sterfive.com).

<a id="services-at-a-glance"></a>

## 📋 Services at a glance

<details>
<summary>Every OPC UA service, server and client</summary>

| Service set | Service | Server | Client |
|---|---|:---:|:---:|
| Discovery | FindServers, GetEndpoints | ✅ | ✅ |
| | FindServersOnNetwork | ✅ | ✅ |
| | RegisterServer, RegisterServer2 | ✅ | ✅ |
| SecureChannel | OpenSecureChannel, CloseSecureChannel | ✅ | ✅ |
| Session | CreateSession, ActivateSession, CloseSession | ✅ | ✅ |
| | Cancel | ❌ | ❌ |
| NodeManagement | AddNodes, AddReferences, DeleteNodes, DeleteReferences | ❌ | ❌ |
| View | Browse, BrowseNext, TranslateBrowsePathsToNodeIds | ✅ | ✅ |
| | RegisterNodes, UnregisterNodes | ✅ | ✅ |
| Query | QueryFirst | ❌ | 🌓 |
| | QueryNext | ❌ | ❌ |
| Attribute | Read, Write | ✅ | ✅ |
| | HistoryRead | 🌓 | ✅ |
| | HistoryUpdate | ❌ | ❌ |
| Method | Call | ✅ | ✅ |
| MonitoredItem | CreateMonitoredItems, ModifyMonitoredItems, DeleteMonitoredItems | ✅ | ✅ |
| | SetMonitoringMode, SetTriggering | ✅ | ✅ |
| Subscription | CreateSubscription, ModifySubscription, DeleteSubscriptions | ✅ | ✅ |
| | Publish, Republish, TransferSubscriptions | ✅ | ✅ |

</details>

---

Missing something you need? ❌ items are waiting for a sponsor:
[become a sponsor](https://github.com/sponsors/node-opcua) or
[contact Sterfive](mailto:contact@sterfive.com).

## Release 2.199.4

  - **behaviour change** file-transfer: `ClientFile.size()` and `openCount()` throw when the status is not Good or there is no
    value, and `readFile` and `readOPCUAFile` throw when the file ends before its `Size`. They gave null, an empty file or a
    cut file. A file with a `Size` of 0 is read to its end, up to 100 MB. (#2096)
  - **behaviour change** address-space: a Write of a Value compares the shape of the value with the ValueRank of the
    variable. A shape that the ValueRank does not take now gives `BadTypeMismatch`. A variable keeps taking the shape
    that it already holds, so set `valueRank` in `addVariable()` for an array. (#2098)
  - **behaviour change** address-space: `addVariable()` takes the ValueRank from the first value when the application
    names no `valueRank` and no `arrayDimensions`: 1 for an array, the number of dimensions for a matrix. It was -1
    (Scalar). A variable whose value comes from a function keeps -1: give it a `valueRank`. (#2100)
  - **behaviour change** pseudo-session: when a BrowseNext fails, `browseAll` gives its Bad status with the references received.
    The status stayed Good, so a cut list looked complete. The Uncertain status of a later page is also given. When the server has
    no continuation point for only some of the nodes, `browseAll` browses these nodes again. It threw a `TypeError`. (#2103)
  - file-transfer: `ClientFile` accepts the Good statuses of a server other than plain `Good`, except
    `GoodCallAgain`. It reported a failure for an operation that the server did, so a caller could send the
    same write two times. (#2093)
  - server-configuration: the push certificate client accepts the Good statuses other than plain `Good`, except
    `GoodCallAgain`. With such a status, `updateCertificate` lost `applyChangesRequired`, and `closeAndUpdate`
    failed after the update. An answer without its result is now an error. (#2095)
  - variant: an Int64 or UInt64 value accepts a `bigint`, in a scalar, an array (also `BigInt64Array` and `BigUint64Array`)
    or a matrix. A number below -4294967296 also converts correctly. A value that you read stays a `[high, low]` pair.
    Issue #1283. (#2097)
  - server-configuration: a certificate check, or an `Open` of the TrustList, waits for the end of a TrustList update. During
    `CloseAndUpdate`, a check could give `BadCertificateRevocationUnknown`: the server closed the channel of the client, or
    refused a new one. `OPCUACertificateManager` has a new method `updateTrustList`. (#2099)
  - file-transfer: `writeOPCUAFile` no longer erases the file without an error when the chunk size is 0: 0 is now the same as no
    chunk size, and a `maxMessageSize` that leaves no room for data is refused before the file is open. The file on the server
    and the local file are closed after each error, and the first error is kept when the close fails too. (#2101)
  - file-transfer: `writeOPCUAFile` now throws when the local file gets shorter during the write. Before, it ended without an error
    and the copy on the server was not complete. (#2102)

## Release 2.199.3

  - certificate-manager: a certificate check never moves a trusted certificate to the rejected folder. Before, this
    occurred when the certificate was trusted during the check, or when its issuer was unknown. Issue #2091. (#2092)

## Release 2.199.2

  - **behaviour change** aggregates: a HistoryRead with ReadProcessedDetails accepts at most 100000 intervals,
    all its nodes together, and answers `BadTooManyOperations` above. An interval that is a fraction of a
    millisecond now gives the exact number of values. (#2079)
  - **behaviour change** discovery: `FindServersOnNetwork` returns only the servers that have all the capabilities of the
    filter, compares whole names, and gives a stable `lastCounterResetTime`. A name above 63 bytes is shortened on mDNS.
    (#2080)
  - **behaviour change** server-configuration: a new private key file gets the passphrase and the file mode (600)
    of the certificate store. A store that has a passphrase and cannot give it answers `BadNotSupported`. (#2084)
  - **behaviour change** client: a warning (W44) shows when the server certificate does not contain the host name of the endpoint URL.
    The new option `serverCertificateHostNameMismatch` selects `warn` (default), `refuse` or `ignore`. A reconnection waits 5 s after
    a server certificate that the client did not accept. (#2085)
  - **behaviour change** client: a session method (`read`, `write`, `browse`, `call`, ...) gives an error when a response does not have
    one result per operation of the request. Before, the call did not settle, or it gave a short array.
    (#2086)
  - **behaviour change** client: a session repair that fails after the new session is active starts again at the hook
    `beforeSubscriptionRecreate`, and the session is restored only when the hook succeeds. While the hook fails, the client
    emits `connection_reestablished`, its other sessions work, and the requests held during the outage are sent. (#2087)
  - client: in the mode `Sign`, a request is always signed; a request that finds an expired security token is refused.
    (#2073)
  - schemas: a copy of a dynamic structure or union made without its constructor (for example with
    `lodash.clonedeep`) no longer throws "missing schema" on `toString`, `toJSON`, `encode` and `decode`, issue #2077. (#2078)
  - discovery: `OPCUADiscoveryServer` raises `onServerOnNetworkUp` and `onServerOnNetworkDown` for the servers that it finds
    on mDNS (issue #1479). A server with `RegisterServerMethod.MDNS` announces its real host name, port and path.
    (#2080)
  - address-space: the session context works on a copy of the array that `getUserRoles` returns, so an application
    can return its stored array, also a frozen one. (#2082)
  - client: an idle session stays alive when its keep-alive request finds an expired security token. The client pings again
    soon after the renewal. Two renewals of an expired token are at least 50 ms apart.
    (#2083)
  - security: the policies `ECC_nistP384_AesGcm` and `ECC_nistP384_ChaChaPoly` (experimental), optional and off by default.
    A server or a client that is given one makes a certificate on the curve P-384 when it has none. A server can have a
    certificate for RSA, P-256 and P-384 at the same time. The first use logs a warning one time for each process. (#2089)
  - secure channel: the new optional field `obsolete` of a `CryptoFactory` is true for `Basic128Rsa15`, `Basic256` and
    `ECC_nistP256` (experimental). Read it with `getCryptoFactory(policy)?.obsolete`. It is for information: the policies
    that are accepted do not change. (#2090)

## Release 2.199.1

  - client: the keep-alive of a session keeps its rate when the wall clock steps back. A client that finds
    its security token expired renews it at once, and reconnects when the renewal fails, in the modes Sign
    and SignAndEncrypt (issue #1394). (#2073)
  - crypto: a certificate on brainpoolP384r1 or brainpoolP512r1 is correct also when the application
    loads its own copy of `@peculiar/x509` (node-opcua-crypto 6.9.1, node-opcua-pki 7.4.5). (#2076)

## Release 2.199.0

  - **breaking** LDS docker image: it runs as the user `node`. Mount `/home/node/.config` in place of `/root/.config`, and on linux
    give the host folder to uid 1000. The encrypted RoleSet archive sets its GCM tag length to 16 bytes: a shorter tag is refused on
    every Node.js version. (#2067)
  - **behaviour change** secure-channel: a client no longer loses the connection when a server answers a
    security token renewal with the token it already has: it keeps the current token and its keys,
    retries before the token expires, and closes the channel at expiry so that it can reconnect. (#2022)
  - **behaviour change** server: the compact store derives UserAccessLevel for the session's roles, serves AccessLevelEx, and a stale view answers BadNodeIdUnknown while setValueFromSource, bindVariable, bindMethod, deleteNode and installHistoricalDataNode throw on it (a second delete through the same view used to be a silent no-op);
    data-model: access-level enum bits take their OPC 10000-3 Table 40/42 values. (#2028)
  - **behaviour change** secure-channel: a request with an undecodable body on an established channel now receives a
    `ServiceFault` instead of being dropped. Malformed input returns `BadDecodingError`; limit violations return
    `BadEncodingLimitsExceeded`. (#2030)
  - **behaviour change** server: the `ClientCertificate` of `SessionSecurityDiagnostics` is the certificate that the client sent
    in CreateSession. A session on a channel with SecurityMode None showed null before (issue #1293). (#2031)
  - **behaviour change** server: the compact address space (experimental, optional, off by default, warns at start)
    applies an empty `DefaultRolePermissions` of a namespace as a policy that grants nothing, as the node objects do. (#2033)
  - **behaviour change** server: a session opened with a user certificate can be activated again, with
    the same user or another one, and can move to another channel. (#2035)
  - **behaviour change** server: an event item with a filter that is not an EventFilter is answered
    `BadFilterNotAllowed`, an EventFilter with no select clause `BadMonitoredItemFilterInvalid`, and a modification that
    gives no filter keeps the current one. The client sends no empty EventFilter. (#2037)
  - **behaviour change** service-filter: a where clause follows Part 4 for null operands (`Not` of an absent field is
    not true) and for operands of two data types. It evaluates `IsNull`, `Like`, `Cast`, `BitwiseAnd` and `BitwiseOr`,
    and `InList` compares any data type. (#2037)
  - **behaviour change** enum: an item can have any name, for example `get`. An item whose name is also a member of
    the class `Enum` is read with `get(name)`, not as a property. (#2039)
  - **behaviour change** client-proxy: a child with the name of a member of the proxy object (for example `On`) no longer
    replaces it. Reach it through `$methods`, `$properties`, `$components` or `$organizes`. (#2041)
  - **behaviour change** server: an EventQueueOverflowEventType event does not go through the where clause of the
    item (Part 4 7.22.3), so a client that selects its own event types also receives it. (#2042)
  - **behaviour change** server: an EventFilter with no valid select clause (a field that an event type declares) is
    answered `BadMonitoredItemFilterInvalid`, with the result of each clause. ModifyMonitoredItems gives these results
    too, and the client keeps them in `filterResult`. (#2043)
  - **behaviour change** address-space: `setValueFromSource` with a source timestamp sets the server timestamp from the
    server clock. Before, the two timestamps were equal. (#2047)
  - **behaviour change** role-set: AddIdentity answers `BadInvalidArgument` for an `X509Subject` criteria over 4096 characters.
    address-space: `FileNodesetImageStore` reads only a regular file of its user or of root, and follows no link. modeler:
    `displayNodeElement` encodes every `&`, `<` and `>`. `opcua-nodeset-live equivalence` uses a new temp directory. (#2050)
  - **behaviour change** server: CreateMonitoredItems and ModifyMonitoredItems answer `BadDeadbandFilterInvalid` for a
    `deadbandType`, and `BadMonitoredItemFilterInvalid` for a `trigger`, that OPC UA Part 4, 7.22.2 does not define. (#2051)
  - **behaviour change** alarm-condition: `fieldsToJson()` skips a nested field with the name of a member of the variant that
    holds it, for example `ActiveState.Value`. Before, the field replaced this member. (#2052)
  - **behaviour change** address-space: a HistoryRead of a Variable with a `historyRead` function from
    `bindVariable()` now answers `BadUserAccessDenied`, as the built-in historian does, when the user does not
    hold ReadHistory. (#2057)
  - **behaviour change** numeric-range: a range with two parts selects a part of each element only on an array of Strings or ByteStrings, and
    the parts go into a new array. Another value, such as a single String, gives `BadIndexRangeNoData`. (#2059)
  - **behaviour change** numeric-range: a range with two parts on a matrix gives the rows and the columns of the matrix that are in the range,
    as for a one-dimensional array. A range that starts after the last row or the last column, or a matrix that does not have two dimensions,
    gives `BadIndexRangeNoData`, for a read and for a write. (#2060)
  - **behaviour change** local-discovery-server: `--tolerant` is now `false` by default, and `--tolerant false` is applied: move the
    certificate of a new server from the `rejected` folder to `trusted/certs`, or start with `--tolerant`. Look also at the files that an
    earlier version added to `trusted/certs`, and remove the ones that you do not know. The options take `true` or `false` only. (#2062)
  - **behaviour change** server: a monitored item on the Value attribute with a filter that is not a monitoring filter is
    answered `BadMonitoredItemFilterInvalid`, in CreateMonitoredItems and in ModifyMonitoredItems. The other items of the
    request are not affected. (#2064)
  - **behaviour change** server: HistoryRead gives the history of a Variable whose asynchronous getter reports an error,
    as Read already answers in this case. (#2066)
  - client: after a connection loss, the server keeps no monitored item that the client does not know.
    `monitor()` and `terminate()` called during the loss, and requests or replies lost in it, are settled
    after the repair. (#2023)
  - client: a second connection loss while a subscription is created again no longer leaves monitored items
    without values. The next repair creates the subscription and all its items again, and a warning reports
    the interrupted attempt. (#2024, #2025)
  - address-space: a browse that needs no continuation point now returns its references when the session has reached
    its browse continuation point limit, instead of `BadNoContinuationPoints`. (#2029)
  - address-space: a historian that answers a raw HistoryRead after the session is closed no longer stops the
    server with `Cannot read properties of null (reading 'registerHistoryReadRaw')` (#2032)
  - address-space: a partial update of a bound structure uses the fields of the structure only, and
    `incrementExtensionObjectPartial` reports a path that is not made of fields. (#2036)
  - client: `connect()` ends with `BadCertificateInvalid` when the endpoint of the server has no certificate, or one that is not DER.
    A client that reconnects tries again. (#2038)
  - schemas: a dynamic union accepts the same field names as a dynamic structure, also in `clone()` and `toJSON()`. (#2040)
  - service-filter: `Equals` and `InList` compare arrays element by element and take null and empty values of one data
    type as equal, and `Cast` converts each element of an array (Part 4 7.7). (#2044)
  - address-space-store: a value read from the shared store (experimental) and its timestamps come from
    one write on ARM64 too. (#2046)
  - server: the lean Read and Write, and the messages between the engine and the front threads, check each item count
    against the bytes that follow it before they decode the items. `decodeDebug` does the same for each array field. (#2048)
  - address-space-store: the shared store (experimental) keeps its strings when they grow in place, and a
    value stays free to read and write after each write of the engine. (#2049)
  - address-space-store: with the shared store (experimental), a front thread asks the engine for a value that it
    cannot read in place, and a text that was never written whole reads as `BadResourceUnavailable`. (#2053)
  - samples: `interactive_client` starts again; a syntax error stopped it at load. lint: biome now also lints the `.js`,
    `.cjs` and `.mjs` files, and an unused variable or import is an error. (#2055)
  - samples: `findServersOnNetwork --capabilities` now filters the servers, `simple_server --keySize` now sets the
    key size of a new server certificate, and `client_example --history` now reads the history of the monitored node.
    The FindServers command of `interactive_client` now shows the servers, and logs the error when the call fails. (#2056)
  - server: an error raised while a monitored item records a value outside a service call is logged with the item and the node, and the item
    continues with the next value. (#2058)
  - server: a monitored item with a deadband compares two values that have no distance (no value, NaN, Infinity, a scalar and an array) for
    being different. A percent deadband whose EURange is not finite counts each change of the value. (#2061)
  - server: a monitored item keeps the client handle 4294967295 when a client gives it at creation; its
    notifications had the handle 0. (#2063)
  - address-space-store: a text in the shared store (experimental) stays whole when the store grows during a write from
    another thread. (#2068)

## Release 2.198.5

  - address-space-store: with front threads, a String or array Variable no longer reads as `null` for a
    short time when a client writes a longer value while the server compacts the shared values.
    (#2021)

## Release 2.198.4

  - **behaviour change** file-transfer: a file handle is valid only for the file object that opened it. (#2017)
  - **behaviour change** address-space: a NodeSet2 export and the loader keep nested Variants, matrices, and values and structure fields of all built-in types.
    An export writes a matrix as the `Matrix` element of Part 6. Earlier versions do not read it correctly. `NodeId` and `QualifiedName` fields of a structure now have the namespace index of the address space. Cached nodeset images are built again. (#2018)
  - **behaviour change** secure-channel: a server channel that is closing handles no more messages. (#2020)
  - secure-channel: a HEL, ACK or ERR chunk is never part of a service message. The message builder now
    reports BadTcpMessageTypeInvalid. (#2019)

## Release 2.198.3

  - **behaviour change** address-space: a NodeSet2 export writes a structure that a Variant field holds, and `ExpandedNodeId` and `DataValue` values.
    The loader reads them. A value that cannot be written does not affect the nodes after it. Cached nodeset images are built again. (#2016)

## Release 2.198.2

  - **behaviour change** client: `DataTypeExtractStrategy.Lazy` reads a DataType, with its inherited fields, when it is first
    used, and reads the 1.03 dictionaries only for a type that has no `DataTypeDefinition`. A Variable of type `BaseDataType`
    accepts a structure, and a union with no selected member (`switchField: 0`) can be encoded. (#2015)

## Release 2.198.1

  - **behaviour change** secure-channel: the server refuses a client certificate that does not have the application instance certificate profile (keyEncipherment for an RSA key, clientAuth in the extended key usage), or whose key size or signature hash does not fit the security policy of the channel. Certificates made by node-opcua-pki already have this profile. (#2014)

## Release 2.198.0

  - **api** server (experimental): a PubSub key service can keep the keys of its SecurityGroups across a restart. Give `keyStore` to `installPubSubKeyService`; the service saves new keys before it gives them to a caller, and loads them again when it makes the group. This is optional and off by default. (#2013)

## Release 2.197.1

  - **api** secure-channel: a SecurityPolicy defined with `definePolicy` can set `symmetricEncryptionAlgorithm` to `"aes-256-gcm"`, with keys of 32 bytes. No standard policy changes.
    (#2012)

## Release 2.197.0

  - **behaviour change** node-opcua-json: the JSON decoder keeps the array elements 0, false and "" of a structure field, where it returned undefined for them before. Only null and undefined elements still decode to undefined. (#1996)
  - **behaviour change** server: a server now advertises 50 browse and 50 history continuation points by default, not 0 (no limit). Each session can have 50 open browse continuation points. An explicit 0 in `serverCapabilities` now stays 0 (no limit), and is not changed to the default.
    (#1997)
  - **behaviour change** discovery: the mDNS instance name of a server is now sanitized (dots replaced with hyphens) before it is published, so a hostname that contains a dot (typical on macOS) no longer makes every server on that host collide under one mDNS name. `FindServersOnNetwork` now returns all registered servers on such hosts.
    (#1998)
  - **behaviour change** address-space: drop the `chalk` and `dequeue` runtime dependencies. Log, dump and `util.inspect` output of address-space nodes is now plain text without ANSI colors; the historian timeline uses a plain array. Internal refactor only, no public signature changed: browse/read logic, node factories and extension-object binding moved out of the `*Impl` classes into companion modules (`browse_node.ts`, `node_factory.ts`, `condition_factory.ts`, `ua_variable_impl_ext_obj.ts`); long methods phase-split (`writeValue`, `execute`, `setState`, `_initialize_condition_node`, `_historyReadRaw`, `addEnumerationType`, `addAnalogDataItem`); internal snake_case function names renamed to camelCase (convention recorded in `docs/adr/0002-address-space-internal-naming.md`); the exclusive/non-exclusive deviation alarms share one mixin (`deviation_alarm_base.ts`) and the discrete variants share `discrete_helpers.ts`.
    (#1999)
  - **behaviour change** node-opcua-address-space-store: a value written in place by another thread is now never read or copied half-written (a rare torn string under load), and a value whose writer was taken over is released instead of served torn. (#2000)
  - **behaviour change** server: when a session is re-activated with a different user (for example `changeUser` to one with lesser access rights), the values its monitored items had read for the previous user are dropped at once and the current values are re-read with the new identity, so a variable the new user may not read answers `BadUserAccessDenied` immediately instead of on the next sampling tick. (#2001)
  - **behaviour change** node-opcua-address-space: the Write service now honours the StatusWrite and TimestampWrite bits of AccessLevel and UserAccessLevel (OPC 10000-3). A Value write that sets a non-Good StatusCode without StatusWrite answers BadWriteNotSupported, one that sets a SourceTimestamp without TimestampWrite likewise, and a write for which the user's UserAccessLevel withholds the bit answers BadUserAccessDenied. The check runs before the server stamps the current time into a missing SourceTimestamp.
    (#2003)
  - **behaviour change** server: CreateSession on a secured channel now requires the channel certificate; an empty certificate is refused with BadCertificateInvalid, and the anonymous TransferSubscriptions identity is read from the channel certificate instead of the caller-supplied application description.
    (#2004)
  - **behaviour change** secure channel: the three SecurityPolicies for a key on an elliptic curve (`ECC_nistP256`, `ECC_nistP256_AesGcm`, `ECC_nistP256_ChaChaPoly`) are now defined in the new package `node-opcua-security-ecc`, which exports them as `EccPolicies` (experimental). An application that imports `node-opcua` has nothing to change. An application that uses `node-opcua-server` or `node-opcua-client` alone with one of these policies must now add `import "node-opcua-security-ecc"`; if not, the constructor throws an error that names the package. New Unstable APIs: `getDefinedPolicy`, `ecdsaSign`, `ecdsaVerify`, `ecdsaVerifyChunk`, `noAsymmetricEncryption`. (#2008)
  - **api** add the `node-opcua-history-sql` package: SQL-backed `HistoryStore` adapters that plug into `installHistoryStore` / the `store` option of `installHistoricalDataNode`, optionally behind `BufferedHistoryStore`. `SqliteHistoryStore` uses the built-in `node:sqlite` (zero native dependency, WAL for file databases); `PostgresHistoryStore` takes any `pg`-compatible client (optional peer). Values are stored as OPC UA binary-encoded DataValues keyed by (nodeId, sourceTimestamp, picoseconds), with keyset-cursor pagination, bounding values and optional per-variable retention. Also ships `TimescaleHistoryStore` (timestamptz hypertable via `create_hypertable`, chunk interval option). Batches flush in one transaction when the driver supports it, retention DELETEs are throttled (not per insert), and the buffer logs flush failures instead of swallowing them. Includes a playground sample (`server_with_sqlite_history_store.ts`). Also adds `WorkerHistoryStore` (run any store in a worker thread, e.g. SQLite off the server's event loop) and aggregate push-down: stores can implement `queryProcessed`/`supportedAggregates`, and `TimescaleHistoryStore` computes Average/Minimum/Maximum/Count natively with `time_bucket` over a numeric_value column. The buffer's pending queue can be bounded with `maxPendingValues`. All adapters (SQL, in-memory, buffered, worker) implement `oldestStoredTimestamp()` (a single indexed `MIN(ts)` on SQL stores) to feed the server-wide HA StartOfArchive. Postgres/TimescaleDB are covered by docker-gated integration tests (`test_history_sql_docker.ts`, skipped unless `HISTORY_SQL_DOCKER=1` with `HISTORY_SQL_PG_URL`/`HISTORY_SQL_TSDB_URL`) run by `.github/workflows/history-sql.yml` with postgres and timescaledb services. (#2002)
  - **api** address-space: add a `HistoryStore` port (`HistoryWriter`/`HistoryReader`) for historical data, so the history of a historizing variable can be stored outside memory. Install one address-space-wide with `installHistoryStore(addressSpace, store)` or per variable with the `store` option of `installHistoricalDataNode`. Ships with `InMemoryHistoryStore` (default, cursor-paginated) and `BufferedHistoryStore` (write-behind decorator with batched flush). HistoryRead raw reads, bounding values and continuation points now go through the port when a store is installed; without one, the legacy in-memory historian is used unchanged.
    `OPCUAServer` accepts a `historyStore` option: the store is installed on the address space at initialize and disposed at shutdown. The engine exposes the store's earliest timestamp as `haStartOfArchive` (bound to the HAConfiguration StartOfArchive/StartOfOnlineArchive variables when the nodeset defines them).
    Store-backed raw reads now page with the store's opaque cursor (cursor continuation points), so a large range is streamed page by page instead of being held in the session. (#2002)
  - **api** secure channel: the new Unstable APIs `KeyEstablishment` and `ecdh` describe how the two sides of a SecureChannel make their nonces and the shared secret. The side that answers now makes its nonce from the nonce of the side that speaks first. The client and server channel layers use it for the ECC policies. Nothing changes on the wire. (#2005)
  - **api** secure channel: the secret of a user identity token now uses `KeyEstablishment`. The unstable functions `makeSignedEphemeralKey`, `makeEccEncryptedSecret` and `readEccEncryptedSecret` changed their shapes. `makeSignedEphemeralKey` no longer returns `ephemeralKey`: it returns `finish`, which gives the shared secret from the public key of the sender. `makeEccEncryptedSecret` takes `senderKeyEstablishment` in place of `senderEphemeralKey`. `readEccEncryptedSecret` takes `receiverPublicKey` and `finish` in place of `receiverEphemeralKey`. `CryptoFactory.ephemeralKeyCurve` is removed: use `keyEstablishment`. Nothing changes on the wire. (#2006)
  - **api** secure channel: the new Unstable API `definePolicy` defines a SecurityPolicy outside of the package, from a URI and the `CryptoFactory` of another policy. A server offers it when it is in `securityPolicies`, and a client uses it with `securityPolicy`. A policy is known when it is defined, and is offered only when the application lists it. The options `securityPolicies` and `securityPolicy` now also accept the result, `SecurityPolicyDefinition`. New Unstable APIs: `isSecurityPolicyDefinition`, `getSecurityPolicyKeyType`, `assertSecurityPolicyIsAvailable`, and the `CryptoFactory` fields `experimental` and `isAvailable`. Nothing changes for an application that does not define a policy. (#2007)
  - **api** secure channel: a SecurityPolicy that `definePolicy` defines now describes itself in its `CryptoFactory`. New Unstable fields: `securityLevel` (the order of preference of the policy, which a server and a discovery client use), `receiverThumbprintHash` (the hash of the `receiverCertificateThumbprint` of an OpenSecureChannel chunk, `sha1` by default) and `minimumChunkSize` (a connection with smaller buffers does not open a SecureChannel with the policy). New Unstable functions: `getSecurityPolicyLevel`, `makeReceiverCertificateThumbprint` and `checkMinimumChunkSize`. The sign and verify functions of the ECC policies now read the `CryptoFactory` that they are called on, so call them as `cryptoFactory.asymmetricSign(...)` and do not take them out of the factory. Nothing changes for the core policies. (#2008)

## Release 2.196.0

  - **behaviour change** server: a requested samplingInterval that is NaN or negative is revised to the subscription's publishing interval, on CreateMonitoredItems and on ModifyMonitoredItems (OPC 10000-4 5.12.1.2).
    A percent deadband that is NaN gives BadDeadbandFilterInvalid, and a refused ModifyMonitoredItems leaves the monitored item unchanged.
    A session-scoped service that fails answers a ServiceFault. (#1984, #1987)
  - **behaviour change** client: the `receiveBufferSize`, `maxMessageSize` and `maxChunkCount` of `transportSettings` now
    also apply to the messages that the client receives, as OPC UA Part 6 (7.1.2.4) describes. Before, the values of the
    Acknowledge of the server applied. (#1985)
  - **behaviour change** address-space: `instantiate()` copies the RolePermissions and AccessRestrictions of each InstanceDeclaration to the new node, as OPC 10000-3 §6.4.2 describes; the compact address space does the same (experimental). The type node's own table stays on the type. Thanks to Tyler Graves for the report.
    (#1986)
  - **behaviour change** secure channel: an OPN (OpenSecureChannel) message must arrive as one final chunk, as OPC UA Part 6 (6.7.2) describes, and that chunk is at most 64 KiB. The message builder refuses a split or larger OPN before it decrypts it.
    (#1989)
  - **behaviour change** role-set-server: `createRoleBasedSecurity` takes each Role from the RoleSet resolver, which
    sees the identity token and the session context. `createUserManager` has a new option `resolveRolesByName`; it keeps
    the lookup by name unless it is `false`. (#1992)
  - **behaviour change** server: an absolute deadbandValue that is NaN or infinite gives BadDeadbandFilterInvalid, on CreateMonitoredItems and on ModifyMonitoredItems, as a percent one already does. (#1993)
  - **behaviour change** server: an event monitored item whose queue overflows now receives an EventQueueOverflowEventType event, as OPC 10000-4 5.13.1.5 asks. The server adds it once, when the first event is discarded: at the front of the queue if discardOldest is true, at the end if it is false. It comes in addition to the queue size and carries the fields that the item selected. The where clause of the item applies to it: a client that filters on its own event type does not receive it. A client with no where clause, or one that names BaseEventType or the overflow type, does. The subscription diagnostic eventQueueOverflowCount counts each discarded event. (#1994)
  - **api** server: `_apply_on_SessionObject` and `_apply_on_Subscription` of `OPCUAServer` now return `void`. If a request fails in them, the server answers a ServiceFault with `BadInternalError`.
    Each promise chain of the packages now handles its rejection, and `lint:ci` refuses a new chain that does not (`check:floatingpromise`). A client subscription skips an event for an unknown `clientHandle`, with a warning. (#1988)
  - secure channel: the server answers an OpenSecureChannel request with no client nonce with BadNonceInvalid, in the modes Sign and SignAndEncrypt. (#1991)

## Release 2.195.0

  - address-space: `dumpToBSD` of namespace 0 no longer throws `BaseDataType (ns=0;i=24) has no
    StructureDefinition`. The dictionary does not describe `Structure`, like the standard dictionary.
    (#1977)
  - server: the node finder of the engine accepts a `nsu=<uri>` NodeId. It resolves the NodeId with the
    address space, which holds the namespace table, so the finder accepts each form that
    `addressSpace.findNode` accepts. (#1978)
  - address-space: a filtered export has two new options. `namespaceOrder: "index"` orders the namespace table by index in the address space. `keepEmptyNamespaces: true` keeps a namespace that the filter left without nodes. Together they keep the namespace index of each NodeId.
    (#1979)
  - client: decide whether the 1.03 dictionaries are needed from the DataTypeDefinition the server really exposes; structures of servers that advertise ComplexTypes2017 but describe their types only in a 1.03 dictionary (CODESYS, ABB AC500) decode again instead of staying OpaqueStructure. DI types of such servers decode too.
    data type discovery sends fewer service calls: it no longer reads the server limits before each browse.
    (#1980)
  - address-space: `generateAddressSpace` no longer stays pending when structure DataTypes depend on
    each other in a cycle (a field of a subtype, or two structures that refer to each other).
    (#1981)

## Release 2.194.0

  - address-space: `toNodeset2XML` and `toNodesetRecords` take a `filter`. Its `node` and `reference`
    functions select the nodes and the references to export. The header lists only the namespaces and
    the RequiredModels that the exported nodes use. Without a filter, the output is the same as before. (#1974)
  - address-space: `namespacesToNodeset2XML` and `namespacesToRecords` export several namespaces into
    one NodeSet2 document. (#1974)
  - address-space: the export takes a `value` function. For a Variable or a VariableType, it gives a
    Variant to write in place of the stored value, or `undefined` to write the stored value. With a
    filter or a `value` function, the export walks the namespaces two times to make the header, so these
    functions must give the same answer each time. (#1974)
  - address-space: `dumpToBSD(namespace, { dataType })` writes a binary dictionary for the data types
    that the `dataType` function accepts. It imports only the namespaces that these data types use.
    Without options, the output is the same as before. (#1974)
  - **behaviour change** address-space: a structure or an enumeration that a nodeset declares without
    a `<Definition>` (a 1.03 nodeset) now gets its fields from the binary dictionary when it loads.
    `getDefinition()` and a Read of the DataTypeDefinition attribute give these fields. Before, they
    gave a definition with no fields, and `toNodeset2XML` wrote no `<Definition>` for these types. A
    definition that the nodeset declares does not change. (#1974)

## Release 2.193.0

  - address-space: the type a DataType stands for is now worked out by one walk shared by the node objects
    and the compact address space (experimental), instead of one written for each. A DataType with no
    HasSubtype parent now gives an error that names it, where it gave a TypeError raised while the error
    message was being built.
  - address-space: a Variable of a compact namespace (experimental) answers `getBasicDataType()`, the
    built-in type its DataType reduces to, with the same answers as a Variable of the node objects: an
    enumeration and its subtypes give `Int32`, a subtype of a built-in type gives that type, a structure
    gives `ExtensionObject`, and `BaseDataType`, `Number`, `Integer` and `UInteger` give `Variant`. A
    Variable with no DataType gives `Null`, as `UAVariable` does, rather than throwing.
  - address-space: application code can now take a Variable of either address space through one
    interface, `IApplicationVariable`, which says what it binds, reads and writes: `UAVariable` extends it
    and the Variable of a compact namespace (experimental) implements it. Binding a Variable of a compact
    namespace that is already bound is now refused unless `overwrite` is given, as it is for an ordinary
    Variable.
  - server: a Read that carries a `maxAge` keeps that `maxAge` for every Variable of the Read. Before,
    a Variable whose binding answered before it returned made every Variable after it in the same Read
    refresh too, whatever its ServerTimestamp, because the Read kept the object `getCurrentClock()`
    hands back and that binding's own reading of the clock gives the object a new timestamp. A Read of
    one Variable, and a Read without a `maxAge`, are unaffected.
  - **behaviour change** server: TranslateBrowsePathsToNodeIds (experimental) follows a path whose
    starting node is in a compact namespace. Before, it gave `BadNodeIdUnknown`, because only the node
    objects answered for the starting node. A path from such a node that leads nowhere gives
    `BadNoMatch`. The compact address space is optional, it is off by default, and it makes a warning
    one time for each process when it starts.
  - **behaviour change** server, address-space: a Variable of a compact namespace (experimental)
    that is bound with `refreshFunc`, `timestampedGet` or `timestamped_get` (the name the node
    objects use for the same function, so a binding written for them keeps working when the
    Variable moves to a compact namespace) gives its value. Before, the store kept the binding and
    never called it, so the Variable gave `BadWaitingForInitialData` and a monitored item on it got
    no sample. A Read now refreshes such a Variable first, and `readValueAsync` puts what it
    fetched into the store, so a monitored item of a subscription gets the value of each refresh.
    A refresh in progress answers every read that arrives while it runs, and each of those reads
    keeps its own access check. A Read that carries a `maxAge` is answered from the value the store
    holds when that value is at least that recent, without calling the binding, as a Read of a
    Variable of the node objects is; a `maxAge` of 0 calls the binding, which is what it asks for.
    The Variables of one Read whose bindings answer before they return carry one ServerTimestamp, from
    one reading of the clock made for that Read; a binding that gives its value a SourceTimestamp later
    than that reading is stamped from a reading of its own, so the clock of the Read does not put its
    ServerTimestamp before its SourceTimestamp. Up to 1000 reads wait on one
    refresh of one Variable; a read that arrives past that gives `BadTooManyOperations`. A refresh
    that has been in flight for more than thirty seconds is given up on at the next read of that
    Variable: the reads waiting for it give `BadTimeout`, that read calls the binding again, and the
    answer the call that was given up on may still give is dropped. So a Read of a Variable whose
    binding stopped answering works again thirty seconds later, instead of giving
    `BadTooManyOperations` for the life of the process.
    A refresh that answers with no value at all gives
    `BadNoDataAvailable` for that Variable, and the other Variables of the Read keep their values.
    A refresh that reports an error puts `BadNoDataAvailable` into the store as well, so a plain
    Read after it does not give the value from before the error with a Good status; that Read
    itself still fails, as a Read of a Variable of the node objects whose refresh reports an error
    does. A binding that gives the same value again
    keeps that value and moves its SourceTimestamp and ServerTimestamp, because the server did
    obtain the value (OPC 10000-4); its listeners are not told, since the value did not change. A
    refresh that answers after its Variable was deleted is dropped, and the read that waited for it
    gives `BadNodeIdUnknown`. A Read of Variables that are bound to nothing asks the store only
    what it can answer from its columns, so it builds no node view for them. The compact address
    space is optional, it is off by default, and it makes a warning one time for each process when
    it starts.
  - address-space: the compact address space (experimental) has `instantiate`. It makes a node of an
    ObjectType or a VariableType, with the Mandatory members of the type and of its supertypes, and
    the Optional members that the caller names. A dotted name (`ServerCapabilities.MaxSessions`)
    names an Optional member deeper in the tree, as the node objects take it. Each member has its
    own members in the same way. A member that the type attaches through a subtype of HasComponent or
    of HasProperty is a member too, and the instance keeps that reference rather than the base one:
    the `1:Identification` that the Machinery companion specs attach to a machine type with HasAddIn
    is one of those, and the node objects clone it the same way. It refuses an abstract type, and it
    never makes a placeholder member. A Method member has no handler: call `bindMethod` on it. It does not copy the
    ArrayDimensions of a member, because the store does not keep them. A member gets the children
    its own declaration carries and the children of its own type that the declaration does not
    repeat, the Mandatory ones always and an Optional one when the caller names it, which is what
    the node objects give it. An instance made under a type is an instance declaration of it: its
    members keep the modelling rules the type gave them, down the whole subtree, so a later
    instantiate of the host type copies them, and an instance made anywhere else keeps none. A
    member that cannot be made leaves no half-built instance behind: what the call made is deleted
    again before the error reaches the caller. The compact address space is optional, it is off by default, and it makes a warning one
    time for each process when it starts.
  - address-space: the compact address space (experimental) keeps the view of a node that took the
    index of a node that was deleted. The view of the deleted node stays in the view cache until the
    cache reaches its slot, and reaching it took the entry of the node that had taken that index
    with it: the application then held two views of one node, so a write told the listeners of one
    of them only, and a monitored item on that node could stop getting samples.
  - address-space: before, a Variable of a compact namespace (experimental) checked an access right at
    each sample. The monitored item approved that right at its creation. The Variable now samples its
    value without this check.
  - address-space: before, a write into the compact store (experimental) made a `Date` object and then
    converted it. The write now reads the clock as a number.
  - variant: before, a comparison of two Variants that hold their binary encoding made a new `Buffer`
    for each Variant. The comparison now reads the bytes and makes no object.
  - server: a check finds a recycled value object. Before, the check decoded both values. A Variant
    that holds its binary encoding decodes a copy of its own bytes. Thus two of these Variants are
    never equal, and the check was not necessary. The check now compares the two Variants by identity.

## Release 2.192.0

  - alarms: new `supportsBranches` option. When set to `false`, an alarm that goes inactive while it is not acknowledged keeps its unacknowledged state and raises one event instead of creating a branch (OPC 10000-9, 5.5.2: branches are optional). (#1967)
  - alarms: an event of an ExclusiveLimitAlarm that is not active gives NULL for the fields of its LimitState,
    and not a StatusCode with `BadStateNotActive` (OPC 10000-9, ExclusiveLimitAlarmType). (#1966)
  - **behaviour change** alarms: Acknowledge of a branch that is acknowledged gives
    `BadConditionBranchAlreadyAcked`. Before, it gave `Good`. (#1967)
  - alarms: Acknowledge, Confirm and AddComment with a NULL comment (empty text and empty locale) keep the
    comment of the condition (OPC 10000-9, 5.7.3). Before, they removed it. (#1967)
  - **behaviour change** alarms: an alarm that is acknowledged or confirmed keeps `Retain` true while it is
    active, or while it waits for an acknowledge or a confirm (OPC 10000-9, 5.5.2).
    Before, `Retain` became false at the acknowledge. ConditionRefresh now gives these alarms. (#1967)
  - **behaviour change** alarms: a Method of a condition, called with ConditionType or one of its subtypes
    as the ObjectId, gives `BadNodeIdInvalid` (OPC 10000-9, Table 35). Before, it gave `BadMethodInvalid`.
    ConditionRefresh and ConditionRefresh2 do not change. (#1967)
  - alarms: the event of an Enable, a Disable, an Acknowledge, a Confirm or an AddComment has the time of
    the call in `Time` and `ReceiveTime`. Before, it kept the time of the previous event. (#1967)

## Release 2.191.0

  - address-space: a role resolver receives `clientCertificate`, the leaf certificate of the Client on the SecureChannel of the Session.

## Release 2.190.0

  - secure-channel: the client checks that each answer to OpenSecureChannel is signed with the certificate of the
    server, with every security policy except None (OPC 10000-6, 6.7.4), and closes the channel when it is not. (#1962)
  - secure-channel: an answer that the server sends after a token renewal names the token whose keys secure it,
    so a subscription no longer stops after a renewal. The client closes and reopens a channel that can no longer
    carry messages, and token lifetimes follow the monotonic clock. (#1961)
  - server: `OPCUAServer` raises `certificateRefused (statusCode, certificate, channel, endpoint)` when it refuses
    the certificate of a client in OpenSecureChannel, and `securityTokenRenewed (securityToken, channel, endpoint)`
    when a client renews the security token of a channel. The certificate is the chain that the client sent. (#1959)
  - server-configuration (experimental): the CertificateExpired alarm of a certificate group follows the
    certificate of the group that expires first, and its CertificateType property gives the type of that certificate. (#1957)
  - server-configuration (experimental): CreateSigningRequest, UpdateCertificate and ApplyChanges take the
    certificate type of the second certificate of a server (for example EccNistP256ApplicationCertificateType
    next to an RSA certificate). A type for which the group has no certificate gives `BadNotSupported`. (#1956)
  - server-configuration: the ServerConfiguration object has the method `GetCertificates` (OPC 10000-12, 7.10.8).
    For a certificate group, it gives each certificate type that has a certificate, and the certificate. (#1950)
  - **behaviour change** server: the ServiceFault for an internal error, when a request handler fails, carries the
    status code `BadInternalError` only. Its `stringTable` is empty. The message and the stack of the error
    are in the server log. (#1945)
  - server (experimental): an `OPCUADiscoveryServer` offers the policies of `eccSecurityPolicies`
    in its option `securityPolicies`, as an `OPCUAServer` does. When its certificate has an RSA key,
    it makes a second certificate with a key on the curve P-256 for these endpoints. Servers with an
    RSA key and servers with a key on a curve can then register with the same discovery server.
  - **behaviour change** server: CreateSession and ActivateSession follow two rules of OPC 10000-4
    for the channel of a session. The certificate in CreateSession is the one of the SecureChannel.
    A session moves only to a SecureChannel with the same security policy and the same mode. A
    request that does not follow a rule gets `BadSecurityChecksFailed`. (#1943)
  - common, server: `SecurityGroupKeyRing` holds the keys of a PubSub SecurityGroup, and
    `installPubSubKeyService` gives a server SecurityGroups and the Method `GetSecurityKeys`
    (OPC 10000-14 §8.3.2). A server that does not call it does not change. The API is unstable.
  - client, server: a self-signed certificate that a client or a server makes for itself is valid from
    5 minutes before its creation. An application with a clock a little behind accepts it at the first
    connection. (#1942)
  - **behaviour change** server: when a server with an RSA key registers with a discovery server,
    it takes only an endpoint with an RSA policy or the policy None. The mode comes first as
    before: SignAndEncrypt, then Sign, then None. When the secure endpoints of the discovery server
    are all for a key on an elliptic curve, the server registers with the mode None and logs a
    warning that names them.
  - server (experimental): a server whose certificate has a key on an elliptic curve registers with
    a discovery server through an endpoint with a policy of `eccSecurityPolicies`. Such a key is
    optional and off by default, and a SecureChannel with such a policy makes a warning one time
    for each process.
  - client, server (experimental): the SecurityPolicy `ECC_nistP256_ChaChaPoly` for a SecureChannel,
    an anonymous session, and user name and user certificate tokens. It is `ECC_nistP256_AesGcm`
    with ChaCha20-Poly1305 (RFC 8439, a key of 256 bits) for the messages and for the
    `EccEncryptedSecret` of a password. It is optional and off by default: turn it on in
    `securityPolicies` of the server. It makes a warning one time for each process, when the first
    SecureChannel uses a policy of `eccSecurityPolicies`.
  - client, server (experimental): user name and user certificate tokens with `ECC_nistP256_AesGcm`.
    The password is an `EccEncryptedSecret` with AES-128-GCM, and the signature of a user
    certificate is bound to the SecureChannel. The endpoints of the policy offer these tokens, also
    when the server does not allow anonymous sessions. (#1937)
  - client, server (experimental): the SecurityPolicy `ECC_nistP256_AesGcm` for a SecureChannel and
    an anonymous session. It uses AES-128-GCM for the messages and the SecureChannelEnhancements.
    Turn it on in `securityPolicies` of the server. (#1936)
  - server (experimental): the second certificate of a server gets the host name check
    (`NODE-OPCUA-W26`) and the chain check (`NODE-OPCUA-W60`) of the first one. (#1935)
  - **behaviour change** client, server: the key length warning `NODE-OPCUA-W04` is now given also
    when the process cannot read the private key (a key behind key operations, or the second
    certificate): the length comes from the certificate. An application whose key is of 1024 bits
    or less and is not readable gets this warning at start where it got none. (#1935)
  - certificate-manager: new option `keyAlgorithm` on `OPCUACertificateManager` says which private key
    the store generates. `{ type: "rsa", modulusLength }` is the default, with 2048 bits. `keySize` is
    its earlier form: it still works and is deprecated. The two options cannot be given together. The
    `modulusLength` is 2048, 3072 or 4096, as for `keySize`. (#1919)
  - certificate-manager (experimental): a certificate store with a private key on an elliptic curve,
    with `keyAlgorithm: { type: "ec", namedCurve }` (`EllipticCurveKeyAlgorithm`), on a NIST or a
    brainpool curve. It is optional and off by default, and it makes a warning one time for each
    process when it starts, also for a store that already holds such a key. Such a store creates its
    self-signed certificate and its certificate signing request. The SecurityPolicies of node-opcua
    use RSA keys: an `OPCUAServer` does not start with such a store. (#1919)
  - server-configuration (experimental): `UpdateCertificate` takes a private key on an elliptic curve
    only for a store that was created with `keyAlgorithm: { type: "ec", namedCurve }`. It answers
    `BadNotSupported` for a store that generates an RSA key. (#1919)
  - server-configuration (experimental): `CreateSigningRequest` with `regeneratePrivateKey` gives a
    store that generates a key on a curve a new key on that curve. (#1919)
  - server-configuration (experimental): a certificate group that is given no list of certificate
    types takes the type of its key. For a key on prime256v1, secp384r1, brainpoolP256r1 or
    brainpoolP384r1, `CreateSigningRequest` and `UpdateCertificate` accept the certificate type of
    that curve (`EccNistP256ApplicationCertificateType` and the three others), and the
    `CertificateTypes` property of `DefaultApplicationGroup` holds it. They answer `BadNotSupported`
    and `BadCertificateInvalid` for an RSA type or the type of another curve. secp521r1 and
    brainpoolP512r1 have no certificate type in OPC UA: give no certificate type for them. A group
    with an RSA key does not change. (#1919)
  - server-configuration: `UpdateCertificate` with an RSA certificate type refuses a certificate
    whose key is on the curve prime256v1 or on a brainpool curve, as it does for the other curves. (#1919)
  - **behaviour change** server-configuration: `UpdateCertificate` answers `BadCertificateInvalid` for
    a `certificateTypeId` string that is not a NodeId, as `CreateSigningRequest` answers
    `BadInvalidArgument` for it. Such a string was read as "no certificate type". Give an empty
    string or the null NodeId for no certificate type. (#1919)
  - server-configuration: the `CertificateTypes` property of `DefaultApplicationGroup` holds the list
    given in `applicationGroupCertificateTypes`, when one is given. (#1919)
  - **behaviour change** certificate-manager: `getTrustStatus` answers `BadCertificateUntrusted` for
    an unknown certificate whose key is on an elliptic curve, or is an RSA key of an unusual length,
    and stores it in the rejected folder. The answer was `BadCertificateInvalid`, and nothing was
    stored. The certificate is not trusted in either case. (#1919)
  - **api** certificate-manager: `keySize` of a certificate manager is an accessor. It throws on a
    store that generates a key on a curve: read `keyAlgorithm` or `getPrivateKeyDescription()`. (#1919)
  - dependencies: node-opcua-crypto 6.5.0 and node-opcua-pki 7.2.0. See their release notes for the
    changes between 6.2.5 and 6.5.0, and between 7.1.6 and 7.2.0. (#1919)
  - **behaviour change** client: the client checks the server part of the CreateSession response, as
    OPC UA Part 4 (5.7.2.2 and 6.1.8) requires, when the security mode is not None. The server
    certificate in the response must be the certificate of the secure channel, else `createSession`
    fails with `BadCertificateInvalid`. The server signature must be valid for the client certificate
    and the client nonce of the request, else `createSession` fails with
    `BadApplicationSignatureInvalid`. A server must send both, as the specification says, for the
    client to open a session on a secure channel. The security mode None does not change. (#1920)
  - secure-channel: a `CryptoFactory` can say three more things about its policy:
    `asymmetricKeyType`, `secureChannelNonceLength` and `asymmetricEncryption`. They are optional,
    and a factory without them is read as before, with `getAsymmetricKeyType`,
    `getSecureChannelNonceLength` and `hasAsymmetricEncryption`. Only the values of the five RSA
    policies are implemented, and no behaviour changes for them. (#1921)
  - secure-channel (unstable): the client and the server build the options of an OpenSecureChannel
    message with one function, `makeOpenSecureChannelSecurityOptions`. It is an Unstable API of
    `EXPERIMENTAL.md`: its parameters can change in any release. (#1921)
  - secure-channel: the table of policies has `SecurityPolicy.ECC_nistP256`. Its OpenSecureChannel
    message can be made, and read by a `MessageBuilder` created with the new option
    `acceptSignedOnlyOpenSecureChannel`: it is signed with ECDSA on the curve nistP256 and it is not
    encrypted, whatever the security mode. (#1923)
  - secure-channel (experimental): a `ClientSecureChannelLayer` and a `ServerSecureChannelLayer`
    open a SecureChannel with a policy of `eccSecurityPolicies`, such as
    `SecurityPolicy.ECC_nistP256`, when the private key of each side is on the curve. The nonce of
    each side is the public key of an ephemeral key, and the keys of the channel come from ECDH and
    HKDF; each renewal uses new ephemeral keys. It is optional and off by default: a client uses it
    only when it is asked for that policy, a server only when its private key is on a curve, and a
    warning is made one time for each process when it starts. The client takes the answer of the
    server only when it is signed with the certificate of the server that it asked for. (#1924)
  - server, client (experimental): a session on a SecureChannel with a policy of
    `eccSecurityPolicies`, with the anonymous user token. An `OPCUAServer` and an `OPCUAClient`
    whose one certificate has a key on a curve of the policy (`certificateFile`,
    `privateKeyFile`) take `SecurityPolicy.ECC_nistP256` in `securityPolicies` and in
    `securityPolicy`. The signatures of CreateSession and ActivateSession are ECDSA signatures,
    with no algorithm name in the `SignatureData`, and the server gives the certificate of the
    SecureChannel in CreateSession. `computeSignatureAsync` takes the operations of a key on a
    curve. A server does not start when
    it has no certificate for a policy of its `securityPolicies`: "the security policy ... needs
    a certificate with an RSA key, and this endpoint has none", or "... with a key on an elliptic
    curve ...". The start-up checks of the application certificate do not ask a certificate on a
    curve for the key usages and the key length of an RSA certificate. A server whose one
    certificate has a key on a curve registers to a discovery server only with a policy of
    `eccSecurityPolicies` or with no security. (#1928)
  - secure-channel, server (experimental): an application can have a certificate for each family of
    security policies, one with an RSA key and one with a key on an elliptic curve. A parent of a
    `ServerSecureChannelLayer` gives the certificate chain and the key of a policy with the new
    optional method `getApplicationIdentity(securityPolicy, receiverCertificateThumbprint)`. The
    channel asks when it has read the policy of the OpenSecureChannel request, and it answers
    `BadSecurityPolicyRejected` when the application has no certificate for that policy. A parent
    with no such method has one certificate with an RSA key, as before. An `OPCUAServerEndPoint`
    takes more providers in the new option `additionalCertificateKeyPairProviders`: each endpoint
    description then gives the certificate of its policy, and an endpoint for a policy of
    `eccSecurityPolicies` can be added.
    (#1924, #1927)
  - server, certificate-manager (experimental): an `OPCUAServer` has a certificate for each family
    of its `securityPolicies`, in one certificate store with one trust list. When a policy needs a
    key that the certificate of the server does not have, the server adds a slot to its
    `serverCertificateManager` (`ensureSlot` of node-opcua-pki 7.3.0): a private key in
    `own/ecc-nistP256/` for `SecurityPolicy.ECC_nistP256`, and a self-signed certificate with the
    ApplicationUri, the host names and the validity of the first one. It logs `NODE-OPCUA-W41`
    when it makes that certificate, and it uses the same files when it starts again. A server
    whose own certificate is on a curve gets an RSA certificate in the same way. So a server with
    `securityPolicies: [Basic256Sha256, ECC_nistP256]` starts with no other option, and it no
    longer stops with "the security policy ... needs a certificate ...". That message stays for a
    server that has its key from `certificateKeyPairProvider`. `OPCUACertificateManager` takes the option `slots` of node-opcua-pki,
    for a slot with its own key source. (#1931)
  - **behaviour change** server (experimental): a server whose certificate cannot serve a policy
    of its `securityPolicies` makes a second certificate and starts. It stopped with "the security
    policy ... needs a certificate ...". (#1931)
  - server (experimental): rules of an `OPCUAServerEndPoint` with more than one certificate. It
    takes one certificate at most for each family of key (RSA, elliptic curve), and it refuses a
    second one when an endpoint description is added: the security policy alone says which
    certificate a SecureChannel uses, and the thumbprint of the request chooses nothing. The
    endpoint with no security has the certificate with the RSA key. On an endpoint with a
    security policy, the user token policies for a user name and for a user certificate name
    that security policy (OPC 10000-4, 7.40.5); with one certificate they name none, as
    before. (#1931)
  - server, client (experimental): a user name with a password, and a user certificate, on a
    session with a policy of `eccSecurityPolicies`. An endpoint for such a policy offers the user
    token types of the server (`userTokenTypes`, `allowAnonymous`), and its user name and user
    certificate token policies name that security policy. The password goes as an
    `EccEncryptedSecret` (OPC 10000-4, 7.40.2.5): the client asks for an ephemeral key with
    `ECDHPolicyUri` in the additional header of CreateSession, the server gives it in `ECDHKey`,
    signed with its certificate, and gives a new one in the response of each ActivateSession
    that used the earlier one (OPC 10000-6, 6.8.2). The client checks that signature, and sends
    no password when it has no such key. The server reads the secret only when it is signed
    with the certificate of the client of the SecureChannel, and is for its last ephemeral key
    and its last nonce. A user certificate signs with ECDSA, so its key is on a curve of the
    policy. When the server also has an RSA policy, the endpoint has a second user certificate
    token policy that names it, for a user certificate with an RSA key (OPC 10000-4, 7.40.5),
    and the client takes the token policy of the key of the user certificate. An issued token
    is not there for these policies. The server gives no ephemeral key when the client names a
    policy with no key agreement in `ECDHPolicyUri`, and the request goes on. (#1931)
  - **behaviour change** server (experimental): an endpoint for a policy of
    `eccSecurityPolicies` offers the user name and the user certificate token policies. It
    offered the anonymous token only. (#1931)
  - secure-channel (unstable): new functions for that secret, `makeEccEncryptedSecret`,
    `readEccEncryptedSecret`, `makeSignedEphemeralKey`, `verifySignedEphemeralKey`,
    `usesEccEncryptedSecret`, and for the two names of the additional header,
    `makeEcdhPolicyUriHeader`, `readEcdhPolicyUri`, `makeEcdhKeyHeader`, `readEcdhKey`. They are
    Unstable APIs of `EXPERIMENTAL.md`: their shape can change in any release. (#1931)
  - dependencies: node-opcua-pki 7.3.0. See its release notes. (#1931)
  - secure-channel, client (experimental): a parent of a `ClientSecureChannelLayer` gives the
    certificate chain and the key of the policy of the channel with the new optional method
    `getApplicationIdentity(securityPolicy)`. The channel does not open when the application has
    no certificate for its policy: "the client has no certificate for the security policy ...". A
    parent with no such method has one certificate, as before. (#1927)
  - client (experimental): an `OPCUAClient` has a certificate for the family of its
    `securityPolicy`. When the policy needs a key that the certificate of the client does not
    have, the client adds a slot to its `clientCertificateManager` (`ensureSlot` of
    node-opcua-pki 7.3.0) and makes a self-signed certificate there, with its ApplicationUri. It
    logs `NODE-OPCUA-W42` when it makes that certificate, and it uses the same files at the next
    connection. So a client with its default certificate connects with
    `securityPolicy: SecurityPolicy.ECC_nistP256` and no other option, and a client whose own
    certificate is on a curve connects with an RSA policy. CreateSession, the signature of
    ActivateSession and the secret of a user name token use the certificate and the key of the
    SecureChannel. A client with one certificate for its policy does not change. A client that
    has its key from `certificateKeyPairProvider` gets no second certificate: it still stops
    with "... needs a private key on an elliptic curve ...". (#1931)
  - client (experimental): on a SecureChannel with a policy of `eccSecurityPolicies`, the client
    names that policy in `ECDHPolicyUri` in the additional header of each ActivateSession, as it
    does in CreateSession. A server can give its next ephemeral key only when the client asks:
    the second ActivateSession of a session with a user name was refused by the client, "the
    server gave no ephemeral key", with a server that gives a key on request only. (#1933)
  - **behaviour change** client (experimental): a client whose certificate cannot serve its
    `securityPolicy` writes a new private key and a certificate in its certificate store when it
    connects, before it knows that the server has that policy, and then connects. It stopped
    with a message and wrote nothing. (#1931)
  - secure-channel: on an open channel, a server takes a later OpenSecureChannel request only when
    it asks to renew the token, with the security mode of the channel, and when it is signed with
    the certificate of the client that opened the channel. It answers `BadSecurityChecksFailed`
    to another request and ends the channel. This is for every policy. (#1924)
  - common: new function `getEcKeyOperationsFromProvider` gives the key of a certificate key-pair
    provider as an `IEcKeyOperations` when that key is on an elliptic curve, and null when it is not.
    It throws the error of a provider that cannot give its key. (#1924)
  - secure-channel: a server accepts a client certificate whose key is on an elliptic curve with the
    key usage `digitalSignature` and no `dataEncipherment`, as OPC 10000-6, 6.2.2 says. A
    certificate with an RSA key needs both, as before. (#1924)
  - secure-channel: a `MessageBuilder` answers `BadSecurityChecksFailed` for an OpenSecureChannel
    chunk whose header names a policy that is not known. It answered `BadTcpInternalError`. It also
    accepts the sequence number that follows the largest one, below 1024 for the five RSA policies,
    so a channel is not closed after about four billion chunks. (#1923)
  - secure-channel: a `CryptoFactory` can also give `ecdsaSignParams`, `certificateCurves` and
    `legacySequenceNumbers`, read with `usesLegacySequenceNumbers`. `SecureMessageData` has
    `signOnly`, for a message that is signed and not encrypted in every security mode, and
    `SequenceNumberGenerator` has `useLegacyRule`. No behaviour changes for the five RSA policies. (#1923)
  - secure-channel (unstable): `makeOpenSecureChannelSecurityOptions` also takes the operations of
    a key on an elliptic curve (`IEcKeyOperations`), and the public key of the receiver can be
    `null` for a policy that does not encrypt. It is an Unstable API of `EXPERIMENTAL.md`. (#1923)
  - dependencies: node-opcua-crypto 6.6.0 and node-opcua-pki 7.2.1. See their release notes for the
    changes between 6.5.0 and 6.6.0, and between 7.2.0 and 7.2.1. (#1923)
  - server: on a SecureChannel that stays open after a new server certificate is installed
    (`closeChannelsOnApplyChanges: false`), `ActivateSession` and `CreateSession` use the
    certificate that the channel was opened with, for every security policy. Before, a second
    `ActivateSession` on such a channel (for example `changeUser`) answered
    `BadApplicationSignatureInvalid`, and `CreateSession` sent the new certificate. (#1929)
  - server: a server answers with a ServiceFault `BadInternalError` when the handler of
    `CreateSession` fails after it started to wait. Before, the client got no answer and stopped on
    its transaction timeout. (#1934)

## Release 2.189.0

  - server, address-space: loading the packages reads no file. The version that the server advertises
    is a constant written at build time, and `package.json` is no longer read at load. An application
    bundled into one file needs no `package.json` copied beside the bundle. (#1917)
  - nodesets: new `setNodesetsFolder(folder)` and the environment variable `NODE_OPCUA_NODESETS_DIR`
    tell where the NodeSet2 files are. The configured folder is tried first; the three existing
    locations stay as fallbacks. The values of `nodesets` and `nodesetImages` are computed when
    they are read, so the folder can be set after the import. (#1917)
  - address-space-for-conformance-testing: new `setConformanceTestingDataFolder(folder)` tells where
    the images of the address space are. The default is the `data` folder of the package. (#1917)
  - address-space: `get_mini_nodeset_filename`, `get_empty_nodeset_filename` and
    `add_eventGeneratorObject` are in the `nodeJS` entry point. No published source imports the test
    helpers; the helpers keep the three names. (#1917)
  - server (experimental): `FrontThreadEngine` starts its front threads and its session workers from
    an application bundled into one file, or from the vendor file that holds node-opcua, with no
    `workerScript` and no `sessionWorkerScript`. The file can be an ES module or CommonJS. The
    application runs its start-up code when `isMainThread` is true only; the engine refuses to
    start in one of its own threads and says so. The engine stays optional and off by default,
    and logs one warning for each process when it is created. (#1918)

## Release 2.188.2

  - server-configuration: a TrustList change no longer closes a SecureChannel whose
    OpenSecureChannelRequest the server is refusing. The client receives the refusal
    (BadSecurityChecksFailed) instead of a socket closed before the answer.

## Release 2.188.1

  - address-space: write QualifiedName XML fields in schema order. (issue #1901)
  - server-configuration: a server restarted before it left NoConfiguration withdraws, when push
    certificate management is installed, the certificates a setup trusted automatically. New
    export `isApplicationConfigured(server)`. (#1911)
  - **behaviour change** client: a client gives back its certificate manager reference once, at
    every disconnect, also after a failed connect. A shared `InMemoryCertificateStore` whose count
    reaches zero clears its lists: a caller that keeps one for several clients should hold a
    reference of its own. (#1912)

## Release 2.188.0

This release collects the patch releases 2.187.4 to 2.187.35, and gives their work one version to
point at. It also refreshes the dependencies, with an audit update, and marks the two experimental
parts of the API.

  - the access checks of the Read service apply on every path that gives a value to a session: sampled
    monitored items, exception-based monitored items, the select clauses and the where clause of an
    event, semantic-change and attribute notifications, a value resent after TransferSubscriptions, a
    subscription whose session closed, and a subscription moved to another channel. Each path carried
    its own copy of the checks; they now take what a Read gives, from the owner of the node
    (`UAVariable.readValueStatus` for a node object, the store for a compact view, the engine for a
    session-worker stand-in).
  - **behaviour change** the Browse permission applies to the node itself in Read, Browse and
    TranslateBrowsePath (OPC 10000-3 §8.55). A role with Read or Call but no Browse no longer reads the
    attributes of a node; the Value still reads.
  - **behaviour change** AccessRestrictions apply to Write and HistoryRead, as they already did to
    Read. A Write or a HistoryRead over a `None` channel on a node that declares them is refused.
  - **behaviour change** the default user certificate store accepts only the certificates in its
    trusted folder. The default application store is secure too, and
    `NODE_OPCUA_AUTO_ACCEPT_CERTS=true` turns auto-accept on for development.
  - **api** `UAVariable` gains a required `readValueStatus`. An application that implements
    `UAVariable` itself must add it.
  - `EXPERIMENTAL.md` is new. It names the parts of the API that are not stable, in two groups: an
    Experimental feature, which is off by default and writes a warning at start (`FrontThreadEngine`,
    the `compactAddressSpace` option of `OPCUAServer`), and an Unstable API, which is on when you use
    it and whose shape can change (the `IAliasStore` interface). `SECURITY.md` keeps the policy for a
    report about one, and links to the new page. `README.md` links it too.
  - **behaviour change** the two start-up warnings of the experimental features name
    `EXPERIMENTAL.md`, so the log says where to read. The text of those two lines changed.
  - **api** the API documentation of `FrontThreadEngine` and of the `compactAddressSpace` option
    carries the `experimental` tag. `IAliasStore` carries `unstable` in place of `experimental`: it is
    an Unstable API and not an Experimental feature, because you do not turn it on. The tags reach the
    published `.d.ts`.
  - dependencies: `node-opcua-crypto` 6.2.5, `node-opcua-pki` 7.1.6, and an audit update of the
    development dependencies. The Node floor stays at 22.13.

See the sections below for each change, and the GitHub release of this version for the whole list.


## Release 2.187.35

  - certificate manager: `getDefaultCertificateManager("UserPKI")` logs `[NODE-OPCUA-W40]` once per
    process when the trusted folder of the default user certificate store is not empty. The log gives
    the folder and the number of certificates. Keep only the certificates you add on purpose: versions
    before 2.187.23 put unknown user certificates in this folder. A server that passes its own
    `userCertificateManager` logs nothing. (#1902)
  - front threads (experimental, opt-in, off by default): after TransferSubscriptions, a monitored item
    reads its values with the session context of the new session, and a resent initial value is read
    again for it, as the classic server does. Thanks to aolin118 for the report. (#1903)


## Release 2.187.34

  - address-space: `instantiate()` keeps a Mandatory base member that a subtype declares again under
    another namespace. An ObjectType that subtypes DI `DeviceType` and declares its own `SerialNumber`
    now gets both `1:SerialNumber` and `2:SerialNumber`. The filter compared the browse name only; it
    compares the whole QualifiedName, as `getChildByName` does. A real override in the same namespace
    still gives one member. (#1900)


## Release 2.187.33

  - server-configuration: `UpdateCertificate` on the application group compares the certificate's
    application URI with the server's `applicationUri` and answers `BadCertificateUriInvalid` when they
    differ. OPC 10000-12 §7.10.5 applies the OPC 10000-4 process, whose URI step (Part 4, Table 100)
    "may not be suppressed", so there is no opt-out: to change the identity of a server, change its
    `applicationUri`. `produceCertificateAndPrivateKey()` takes an optional `applicationUri`. (#1899)
  - server: `isSelfSignedCertificate()` is exported, and checks the signature against the certificate's
    own key, with SubjectKeyIdentifier equal to AuthorityKeyIdentifier as a fallback.
    `regenerateSelfSignedCertificate()` compared the CommonName and Organization of issuer and subject,
    so it replaced a CA-signed certificate whose subject repeats the names of its CA. The
    chain-completeness warning and the push certificate management check use the same function. (#1898)
  - server: `regenerateSelfSignedCertificate()` on a running server invalidates the caches of the
    endpoint descriptions, as push certificate management does after ApplyChanges. The endpoints kept
    the old certificate. (#1898)
  - client: two `OPCUAClient` options, `applicationType` (`Client` or `ClientAndServer`) and
    `productUri`, go into the CreateSession `clientDescription`. A gateway whose server and client share
    one application instance certificate can announce `ClientAndServer` and its own product URI. The
    defaults do not change. Any other `applicationType` throws when the client is created. (#1897)
  - ci: the publish job passes when every package version is on the registry. A provenance answer of
    `409 equivalent entry already exists` arrives after npm accepts the package, so the 2.187.32 job
    failed although all 117 packages reached npm. `tools/check-published.mjs` asks the registry for
    every `name@version` of the tree after a failed attempt. A registry error never counts as a pass.
    (#1896)


## Release 2.187.32

  - server: event fields that come from a Variable (the select clauses and the where clause) are read
    with the session context of the subscription, as a Read of that Variable is. A field that the Read
    refuses carries the same status code. (#1894)
  - server: a subscription that moves to another channel reads its values again for its session, as a
    Read does. (#1892)
  - front threads (experimental, opt-in, off by default): the store carries the RolePermissions and the
    AccessRestrictions of the node objects it mirrors, and follows their changes. Thanks to EZO Labs
    Security for the report. (#1887)
  - node-opcua-versions: `expand` runs `npm view` through npm's own script, and refuses a dependency
    entry that is not a package name or a version, range or tag. Thanks to Torch4084 for the report.
    (#1889)
  - nodeid, numeric-range: malformed string input is rejected instead of coerced. `coerceNodeId` read
    `ns=1;s=ns=2;i=5` back as the numeric id `ns=2;i=5`, accepted `ns=1;i=5abc`, and turned `i=abc` into
    `ns=0;i=0`; `NumericRange` reported `":5"`, `"5:"` and `","` as valid, which gave a Read
    `BadInternalError` in place of `BadIndexRangeInvalid`. The `ns=` patterns are anchored and every
    index needs at least one digit. `new NumericRange("")` is an `Empty` range, so an empty `indexRange`
    still means "no range". A nodeset file with a malformed NodeId now fails to load with a clear error
    instead of pointing at another node. (#1873, issue #1869)
  - address-space: both NodeSet2 writers write a StatusCode with its `Code` element
    (`<uax:StatusCode><uax:Code>2150891520</uax:Code></uax:StatusCode>`), for a `ListOfStatusCode` item
    and for a StatusCode field of a structure too. Types.xsd defines a complex type with one `Code`
    element, and `xmllint` refuses the previous text form. (#1885)
  - client: when a user token policy is missing, the error says which identities the endpoint offers.
    (#1893)
  - client: thanks to Dickson Wu (SEAL & CertiK) for the report behind the user token options added in
    2.187.30. (#1882)
  - docs: the security policy names the experimental features (`FrontThreadEngine`, the
    `compactAddressSpace` option). Both are experimental: opt-in, off by default, marked "Experimental"
    in their documentation, and each logs a warning once per process when it starts. (#1888)
  - tooling: `lint:ci` refuses a child process that runs through a shell (#1890). `check-pack` also
    fails when a package would ship a `dist` file that no source file produces, and the publish workflow
    runs it before `lerna publish` (#1895).


## The setter of a Variable is told the index range of a partial write [2.187.14]

  - fix: a write to part of an array (`indexRange`, e.g. `1:2`) called the setter with the elements
    written and no way to know where they go. The setter now receives the range: callback-style
    functions as a trailing argument (`set(value, callback, context, indexRange)`,
    `timestamped_set(dataValue, callback, context, indexRange)`) and `timestamped_set_ctx` in its
    options (`{ context, indexRange }`). The range is null or empty for a write of the whole value.
    Promise-style `set` and `timestamped_set` cannot receive it: use `timestamped_set_ctx`.


## Getters and setters of a Variable know the session context [2.187.14]

The getters and setters of a Variable were never told which session reads or writes it, although the
server knows it (`prepareRead`, `writeValue`). They now receive the `ISessionContext`
(`undefined` when the access does not come from a session).

  - callback-style functions take it as a trailing argument (existing code is unchanged):
    `refreshFunc(callback, context)`, `timestamped_get(callback, context)`,
    `set(value, callback, context)`, `timestamped_set(dataValue, callback, context)`. These
    functions may now declare up to two parameters more than before (2 or 3 for a getter, 2 to 4 for a
    setter); a function of the previous length is classified exactly as it was.
  - Promise-style functions cannot declare the extra parameter (their length tells them apart from the
    callback style), so there are two new bindings, with a fixed signature:
    `timestamped_get_ctx(this, { context }): Promise<DataValue>` and
    `timestamped_set_ctx(this, dataValue, { context }): Promise<StatusCode>`
    (`timestamped_set_ctx` needs `timestamped_get` or `timestamped_get_ctx`).
  - `UAVariable.asyncRefresh(oldestDate, callback, context?)` and
    `ServerEngine.refreshValues(nodes, maxAge, callback, context?)` take the context to give to the
    refresh function. A refresh shared by concurrent reads gets the context of the first one.


## An asynchronous getter is no longer run by the synchronous read [2.187.14]

  - fix: a Variable bound with an asynchronous `timestamped_get` (one that returns a Promise) had its
    getter run by `readValue()` as well as by the refresh, so every Read service call ran it twice and
    logged `NODE-OPCUA-E28` each time, since `readValue()` cannot use a Promise. `readValue()` now
    serves the value the last refresh left; the getter runs once per refresh. A Variable bound with a
    synchronous getter is unchanged: `readValue()` still evaluates it.


## A Variable write its setter rejects is no longer stored [2.187.13]

  - fix: `UAVariable.writeValue` stored the written value whenever the setter reported no error,
    whatever the status it answered. A write answered Bad (`BadOutOfRange`, ...) therefore changed
    the Value that later reads, `maxAge` reads, history and exception-based monitored items saw, and
    a Variable bound with a simple `set` was even stored with the Bad status. A write whose setter
    answers a status that is not Good now leaves the stored Value untouched and returns that status.
  - **behaviour change** a rejected write is no longer historized. To record a Bad sample in the
    history, have the setter answer Good and set the Bad status on the DataValue it receives
    (`timestamped_set`, see the "form 3" case of `test_issue_1119.ts`).


## A read that joins a read in flight is checked on its own [2.187.13]

  - fix: `UAVariable.readValueAsync` lets a read that arrives while the Variable is refreshing
    (`refreshFunc`, or a getter) wait for that refresh instead of starting another one, but it
    returned before the access checks of the joining read. A session that may not read the Variable
    (AccessRestrictions, Read permission, UserAccessLevel) therefore received the value another
    session was reading. Every read is now checked with its own session context before it joins;
    the refresh is still shared.


## TranslateBrowsePaths follows the Browse permission of the session [2.187.13]

`browse` already hid a node the caller's role cannot Browse; `translateBrowsePath` did not.

  - fix: `PseudoSession.translateBrowsePath` and the TranslateBrowsePaths service skip, at every step
    and on the target, a node the session's role cannot Browse (`ISessionContext.isBrowseAccessRestricted`),
    so the path gives `BadNoMatch`, as if the node were absent. `AddressSpace.browsePath(path, context?)`
    and `ServerEngine.translateBrowsePath(s)(paths, context?)` take the context; without one nothing
    is filtered. As in `browse`, only the Browse role permission is checked, not AccessRestrictions.
  - **behaviour change** a client that cannot Browse a Method no longer resolves its NodeId, so the
    role-set and user-management clients (`addIdentity`, `addRole`, `addUser`, ...) answer
    `BadNotSupported` for such a caller where they answered `BadUserAccessDenied`. Calling the Method
    with a NodeId obtained otherwise is still refused with `BadUserAccessDenied`.
    The push-certificate client (`CertificateGroup.getTrustList`) throws `BadNoMatch` for a session that
    cannot Browse the TrustList.
  - for client code: treat `BadNotSupported` from these helpers as "not available to this user", and
    do not cache a failed lookup across a change of the user's roles (a `ClientRole` caches the
    methods it resolved: create a new one after the roles change).


## OPC UA JSON follows Part 6 1.04 and 1.05 [2.187.10]

Every decoder change is backward compatible: the forms node-opcua wrote before still decode. The
**breaking** lines change what the encoders write.

  - the 1.05 encodings (Compact, Verbose) name the namespace of every NodeId, QualifiedName and
    ExpandedNodeId by its URI (`nsu=`) when a namespace table is given, inside structures too, so a
    payload decodes on a server whose namespace indexes differ (Part 6 5.4.2.10, 5.4.2.14).
  - **breaking** a 1.05 Structure is its fields with `UaTypeId` among them, not
    `{"UaTypeId","UaBody":{fields}}` (5.4.2.16, Table 40: `UaBody` only carries a UA Binary or UA
    XML body, which the decoder refuses with a message).
  - **breaking** a Union: 1.05 Compact `{"SwitchField",<FieldName>}`, 1.05 Verbose
    `{<FieldName>}` (5.4.8), 1.04 NonReversible the selected value, `null` when none (Annex H.10).
    1.04 Reversible keeps `{"SwitchField","Value"}`. node-opcua wrote that in all four encodings.
  - **breaking** a Structure with optional fields carries an `EncodingMask` in 1.04 Reversible and
    1.05 Compact (1.04 Table 33, 1.05 Table 46); Compact lost a field present with its default value.
  - **breaking** the DataValue status field is `Status`, not `StatusCode` (1.04 Table 31, 1.05
    Table 42). The decoder also reads `SourcePicoSeconds`/`ServerPicoSeconds`, the spelling of the
    1.04 JSON and Binary tables; the encoder keeps `SourcePicoseconds`, the 1.05 spelling.
  - **breaking** a 1.05 QualifiedName is a JSON string (`Name`, `nsu=<uri>;Name`, or `<index>:Name`
    when the URI is unknown), not the object `{"Name","Uri"}` (5.4.2.14).
  - **breaking** a 1.05 matrix carries `Dimensions`, not `UaDimensions` (5.4.2.17, Table 41). A
    consumer that validates 1.05 JSON against a schema listing only `UaDimensions` (node-wot
    binding-opcua does) needs updating.
  - **breaking** a matrix in the 1.04 NonReversible encoding is nested JSON arrays,
    `[[1,2,3],[4,5,6]]`, not `{"Type","Body","Dimensions"}` (Annex H.8, H.9). PubSub JSON messages
    that use the NonReversible field encoding change the same way (`opcuaJsonEncodeDataValueMQTT`).
  - **behaviour change** the 1.04 Reversible `TypeId` of a standard Structure is its Default JSON
    encoding Node (Range: `i=15375`, not `i=884`), as 1.04 Table 29 requires. Other namespaces keep
    the DataType Node, which 1.05 Annex H.7 allows.
  - **behaviour change** in 1.04 NonReversible, a NodeId or QualifiedName inside a Structure names a
    namespace of index 2 or more by its URI, as at the top level (1.04 Tables 23 and 27).
  - an `nsu=` URI the decoder cannot map gives what Part 6 defines (NamespaceIndex 0 with the raw
    string as String identifier or as Name; kept in `namespaceUri` for an ExpandedNodeId), no longer
    a node of namespace 0 with the original identifier.
  - fix: an ExpandedNodeId of a remote server (ServerIndex other than 0) keeps its NamespaceIndex
    (`svr=3;ns=1;…`): that index belongs to the remote server's table, not the local one.
  - fix: the NamespaceUri of an ExpandedNodeId is written as `nsu=`, not as the server URI `svu=`,
    and as a JSON string in 1.04 Reversible too (1.04 Table 24, Annex H.3).
  - fix: a QualifiedName of namespace 0 is no longer dropped by the Compact encoding.
  - the JSON-LD export of node-opcua-uanodeset-rdf writes Variable values with namespace URIs and
    1.05 Structures.
  - not done: a matrix field inside a Structure (1.05 Table 44): node-opcua structures keep such a
    field as a one-dimensional array, so its dimensions are lost before any encoder runs.


## Secure channel: one chunk writer for every message [2.187.8]

  - every message a secure channel sends (MSG, CLO and OpenSecureChannel, under None, Sign and
    SignAndEncrypt, with a local or a remote HSM/KMS key) is written by a `SecureChunkWriter`: one
    call per message, no event, the same bytes on the wire (ADR 0001). Basic256Sha256 Reads: about
    +12% on a 4-core benchmark machine (open62541 C client).
  - a message chunked while an OpenSecureChannel waits for a remote signature now leaves after it, in
    sequence number order; a remote signing failure no longer leaves part of a message on the wire.
  - fix: an OpenSecureChannel message of several chunks, encrypted for an RSA key larger than 2048
    bits, is read correctly (its ExtraPaddingSize byte was taken for the padding size).
  - `ChunkManager`, `SecureMessageChunkManager` and `MessageChunker.prepareChunk` are deprecated:
    node-opcua no longer uses them; they will be removed in the next major version.
  - **behaviour change** `MessageChunker.chunkSecureMessage` refuses an asynchronous signer
    (`signBufferAsyncFunc`) with BadInternalError instead of delivering its chunks late; use
    `chunkSecureMessageAsync`.


## Faster Read, Write and sampling, and less memory per node [2.187.0]

  - a Read or a Write whose items the server can serve at once is answered from the bytes of the
    request: no ReadRequest, WriteRequest, RequestHeader or ReadValueId is built and the service
    dispatch is skipped. The session checks, access rights, timestamps, maxAge and service counters
    are those of the normal path; anything else (another attribute, an index range, a data encoding,
    a Variable refreshed asynchronously before it is read, an unknown node, registered nodes, a
    listener of the server's `"request"` event) is decoded and served as before.
  - the Read and Write paths no longer build a promise, a PseudoSession or a NodeId string per item,
    resolve Roles and namespace defaults once per request, and find the session of a request from
    the bytes of its token. Sampling resolves permissions once per pass and samples every item of an
    interval in one pass.
  - a response that fits one chunk on a channel without security is written in place, and the chunks
    a tick produces leave in one socket write.
  - nodes take less heap: optional fields take no slot until set (100,000 Variables added to the
    standard nodeset: 2,635 to 2,469 bytes per node), references are indexed in an array, a
    defaulted display name stays a string, setters share one callback wrapper.
  - measured on a 4-core benchmark machine (server on 2 cores, open62541 C client), node-opcua
    2.186.17 against this release: pipelined Reads of one value about 3,700 to 10,000-20,000 calls/s,
    Reads of 1000 values 38 to about 440 calls/s, Writes of 1000 values 20 to about 80 calls/s. With
    front threads (below) Reads of 1000 values reach about 1,400 calls/s and Writes about 500.
  - **behaviour change** a parent stops exposing children created at runtime as JavaScript
    properties past its first thousand of them (`folder.tag12345`); every child stays reachable
    through `getChildByName()` and Browse. A parent with a hundred thousand children no longer slows
    every access to it.

## SignAndEncrypt: node-opcua-crypto 6.2.0, node-opcua-pki 7.1.0 [2.187.0]

  - node-opcua-crypto 6.2.0 signs and encrypts each chunk with KeyObjects made once per derived key,
    instead of handing node:crypto the key bytes, which Node.js checked and wrapped on every call.
    Measured with SignAndEncrypt (Basic256Sha256): Reads of one 10 KB value +47%, Reads of
    1000 x 10 KB values +29%, server CPU per small read 1.1 to 0.67 ms.

## A channel admits requests as fast as their responses leave [2.187.0]

  - **behaviour change** a channel starts a request only while the requests in progress, each counted
    at the recent response size of its service, and what its socket has not sent yet stay within
    16 MB; the others wait their turn on that channel. A client pipelining Reads of large values used
    to have every response built and held at once (10 channels x 32 Reads of 8 MB took a server past
    3 GB). PublishRequests are never held back.
  - the transport reports a malformed or unexpected handshake reply (an ACK below the Part 6 minimum
    buffer sizes, a reply to HEL that is neither ACK nor ERR) as a connection failure instead of
    asserting in the socket data handler, which ended the client process. node-opcua-assert is no
    longer a dependency of node-opcua-transport.
  - the packet assembler of a connection is kept when its limits change during the handshake.

## Compact address space and front threads (new, experimental) [2.187.0]

  - `OPCUAServerOptions.compactAddressSpace` adds a compact store next to the node objects: nodes,
    references, strings and values in typed columns (`node-opcua-address-space-store`).
    `server.engine.registerCompactNamespace(uri)` registers a namespace served from it, where the
    application adds its nodes; Read, Write, Browse, Translate, monitored items, Methods and history
    work on its nodes, and the rest of the address space is unchanged.
  - `FrontThreadEngine` (node-opcua-server) serves one server from several threads: an engine thread
    owns the address space and the record of every session, front threads hold the channels and
    answer the values of the store in place, and session workers host the subscriptions
    (TransferSubscriptions, ConditionRefresh, GetMonitoredItems, ResendData, SetSubscriptionDurable
    and the monitored item hooks included). Every front shows the same address space, sessions and
    diagnostics. Limits, build info and auditing are set on `FrontThreadEngine.create()`; the
    server's own namespace (1) derives from the `applicationUri`, and `registerNamespace()` declares
    a namespace of the model served from the store. Measured on the same machine: 44,000 Reads of one value per second with 2 fronts on 2
    cores, against about 20,000 for a single-thread server.
  - structures travel between threads as their binary encoding: `EncodedVariant`
    (`encodedVariant(bytes)`, node-opcua-variant) and `EncodedDataValue` (node-opcua-data-value)
    keep a value in the encoding it arrived in and decode it only when it is read.
  - `diagnosticsNamespaceUri` (OPCUAServerOptions, `FrontThreadEngine.create()`) puts the nodes the
    server creates while it runs (Sessions, their diagnostics, the diagnostics of their
    Subscriptions) in a namespace of their own; without it they stay in namespace 1, as before.

## Fixes [2.187.0]

  - **behaviour change** a namespace's default access restrictions are applied. The check looked up
    a `defaultAccessRestriction` child of the NamespaceMetadata object while the property is
    `DefaultAccessRestrictions`, so every node without AccessRestrictions of its own was treated as
    unrestricted. The value given to `Namespace.setDefaultAccessRestrictions()` now applies too when
    there is no metadata. A server that declared default restrictions on a namespace now enforces
    them.
  - sampling ticks stay on a fixed grid (`start + k * interval`) instead of `setInterval`, which never
    made up lateness: at 10 ms an idle server sampled 98 to 99 times per second instead of 100.
  - a cloned `OpaqueStructure` keeps its body (`Variant.clone` dropped its NodeId and bytes).
  - a Session closed while its user is being checked is not activated.
  - node-opcua-date-time no longer depends on `long` at run time.

## New nodesets [2.187.0]

  - the UAFX nodesets (FX Data, AC, CM 1.00.04): `node-opcua-nodeset-fx-data`,
    `node-opcua-nodeset-fxac` and `node-opcua-nodeset-fxcm`.

## A node keeps the `<Documentation>` link and the `<Category>` elements of its nodeset [2.186.0]

  - `BaseNode` gains two optional fields, `nodesetDocumentation?: string` and
    `nodesetCategory?: string[]`. A NodeSet2 document states, for many nodes, where the
    specification defines them (`https://reference.opcfoundation.org/...`) and which conformance
    units they belong to. The loader read both and the node forgot them, so nothing that works on
    a loaded address space could see them, and `toNodeset2XML()` wrote a document without them:
    DI lost 79 links, Machinery 17.
  - `toNodeset2XML()` and the record walk now write them back, in the order the schema requires
    (Description, Category, Documentation, References). An exported document therefore differs from
    what 2.185 wrote for any namespace that declares them; for the others it is byte-identical.
  - they are not named `documentation` and `category` because the children of a node are reachable
    as properties under their browse name: DI's `ISupportInfoType` has a `Documentation` folder and
    I4AAS has types with a `Category` property.
  - unchanged: neither is an OPC UA attribute and no service exposes them. They are set only on
    the nodes whose document declared them, and an instance does not inherit them from its type.

## Nodeset packages load fewer files at startup, and need TypeScript 5.0 to compile against [2.184.0]

  - the generated nodeset packages describe types, and all but their enum files compile to modules
    with no run-time content. Their index re-exported every file with `export *`, which keeps a
    run-time load even for an empty module: requiring `node-opcua` loaded 1606 files, 532 of them
    empty. The index now uses `export type *` for those files, so `require("node-opcua")` loads
    1074 files and `require("node-opcua-address-space")` 765 instead of 1297.
  - unchanged: every value these packages export is still exported. Only the modules that had no
    run-time content stopped being loaded.
  - **consumer requirement** `export type *` is TypeScript 5.0 syntax, and it now appears in the
    published `.d.ts` of the nodeset packages, which `node-opcua-address-space` re-exports. A
    project compiling against node-opcua needs TypeScript 5.0 or above; TypeScript 4.x cannot parse
    those declaration files.

## TransferSubscriptions: the anonymous rule is now enforced by default (OPC UA Part 4 §5.13.7) [2.183.0]

  - **behaviour change** `OPCUAServerOptions.allowAnonymousSubscriptionTransferOnUnsecuredChannel`
    now defaults to `false` (it used to default to `true`). As required by Part 4 §5.13.7, a
    Subscription created by an anonymous Session is only transferred to another Session when the
    SecureChannel MessageSecurityMode is `Sign` or `SignAndEncrypt` **and** the client certificate's
    ApplicationUri is the one of the original Session; otherwise the transfer is refused with
    `Bad_UserAccessDenied`. A stock server used to accept the transfer over a `None` endpoint and
    failed the CTT 1.05 script *Subscription Services / Subscription Transfer / Err-017*.
  - migration: an anonymous client that reconnects over a `None` endpoint and expects to keep its
    subscriptionId now rebuilds its subscription instead. Set
    `allowAnonymousSubscriptionTransferOnUnsecuredChannel: true` on the server to restore the previous
    behaviour; the option is documented as an explicit relaxation of the specification.
  - unchanged: the cross-user ownership check (a transfer is refused unless the destination Session
    operates on behalf of the same user as the Subscription owner) is always enforced.

## Local Discovery Server: registration conformance (OPC UA Part 4 §5.5.5 / §5.5.6) [2.182.0]

  - **breaking** `OPCUADiscoveryServer` no longer accepts `RegisterServer` / `RegisterServer2`
    from unauthenticated callers. As required by OPC UA Part 4 §5.5.5 / §5.5.6:
    - a registration over a `MessageSecurityMode.None` SecureChannel (no client certificate) is refused
      with `Bad_SecurityModeInsufficient`
    - a registration whose `serverUri` does not match the ApplicationUri of the certificate that opened
      the SecureChannel is refused with `Bad_ServerUriInvalid`
    - the default certificate manager of the LDS no longer trusts unknown certificates: an unknown
      registrant is refused at `OpenSecureChannel` and its certificate is placed in the `rejected` folder;
      move it to `trusted/certs` to allow the registration (the LDS logs both paths at startup).
      This is the OPC Foundation UA-LDS default and what Part 12 §5.3.5 describes as the primary
      mechanism for establishing trust between applications.
  - `FindServers`, `FindServersOnNetwork` and `GetEndpoints` are unchanged and remain available without
    message security (Part 4 §5.5.1)
  - migration: after upgrading, each server that registers with a node-opcua LDS must have its
    certificate trusted by the LDS once. `OPCUAServer` already registers over `SignAndEncrypt`, so no
    change is needed on the server side.
  - legacy opt-ins on `OPCUADiscoveryServerOptions`, both disabled by default, both relaxing the Part 4
    requirements: `allowUnsecuredRegistration: true` and `automaticallyAcceptUnknownCertificate: true`
  - new `onRegistrationRefused` event on `OPCUADiscoveryServer` (Part 4 asks Discovery Servers to audit
    failed registrations); refusals are also logged with the caller's address, security mode and
    certificate ApplicationUri
  - `RegisterServerManager` now really falls back to a `Sign`, then `None`, LDS endpoint when the LDS
    offers no `SignAndEncrypt` endpoint; the fallback filtered an already-empty list and could never
    select anything
  - `OPCUADiscoveryServer.shutdown()` no longer sleeps one second after the endpoints are closed; the
    endpoint shutdown already waits for the listening socket to be released

## Private key passphrase protection [2.178.0]

  - opt-in private-key-at-rest protection, built on `node-opcua-pki` 6.20.0 / `node-opcua-crypto` 5.6.0
    - `OPCUACertificateManagerOptions.privateKeyPassphrase` (`string | () => Promise<string>`) encrypts the
      managed private key (PKCS#8, aes-256-cbc); an existing plaintext key is re-encrypted in place on
      `initialize()`, an existing encrypted key requires the same passphrase or fails closed
    - `OPCUACertificateManagerOptions.privateKeyProvider` sources the private key from elsewhere entirely
      (HSM, KMS, ...)
    - `OPCUACertificateManager.getPrivateKey()` resolves (and caches) the decrypted key asynchronously
    - `OPCUAServer` / `OPCUAClient` resolve the key once, asynchronously, during initialization — every
      later, synchronous `getPrivateKey()` call (secure channel layer, endpoints, ...) uses the resolved
      key, so an encrypted key never needs a synchronous disk read
    - push certificate management (`UpdateCertificate`) writes a pushed private key already encrypted when
      the certificate manager is passphrase-protected — it is never written back to disk in clear, not even
      transiently
    - default behavior (no passphrase configured) is unchanged: the key is read and written as plaintext,
      exactly as before
    - see documentation/creating_a_server.md

## Reverse Connect [2.176.0]

  - implement OPC UA Reverse Connect (Part 6 §7.1.3) on client and server
    - new `ReverseHelloMessage` / `"RHE"` transport message in node-opcua-transport
    - server: `OPCUAServerOptions.reverseConnect` dials out to clients and (re)sends ReverseHello with backoff
    - client: `ClientReverseConnect` listener + `client.connectReverse(reverseConnect, expectation?)`
    - ServerUri/EndpointUrl validation and DoS guards on the client listener
    - see documentation/reverse_connect.md and the reverse_connect_{client,server}.ts samples

## version 0.41

call service:
-------------

  - #25 add Call service support on client and server
  - #25 add engine.addMethod so that new method can be added to the address space

subscription service:
---------------------

  - implement SetMonitoringMode Request/Response
  - fixes RepublishResponse behavior on server
  - make sure monitoredItem timer func is not called if timer has been shutdown
  - #25 implement GetMonitoredItems method on Server Object

session service:
----------------

  - add ability to restrict number of concurrent sessions on server.
 -  make sure running sessions are automatically discarded after the timeout period has been reached without any activity from the client. (sessionTimeout)

read service:
-------------

  - #34, #35 Add asynchronous value read/write capability on server side

data access:
------------

  - start implementation of DataAccess (Part 8)
  - add some standard units for EUInformation
  - AxisInformation
  - add addAnalogDataItem to create DA node in address space

usability:
----------

  - #48  provides a way to pass specify serverInfo and buildInfo as options to OPCUAServer
  - #50 add flexible ways to specify typeDefinition and dataType in engine.addressSpace.addVariable
  - expose transactionCount Variables on VendorServerInfo
  - expose bytesWritten and bytesRead Variables on VendorServerInfo
  - use fully qualified domain name (fqdn), whenever possible, to build default endpoint urn instead of hostname only.
  - #40, set timeoutHint to non zero value to cope with servers that wrongly assume that timeoutHint =0 is 0s ( instead of 'no timeout' as per spec)

bug fixing
----------

  - fix various issues with secure connection
  - fix issue in TranslateBrowsePath
  - #42 GUID : permit lower case letters in GUID strings
  - fix high low inversion in Int64 encoding
  - #36 handle HEL messages received by server that are received in small chunks
  - #36 handle samplingInterval === -1 in CreateMonitoredItem Request


Contributors:
-------------

* special thanks to limjunliang, longtranphu2006, paragonRobotics, Diti24, yping, anson2004, Jochen1980, MackyNacky


## version 0.40

  - #17 add support for Sign and Encrypt
  - #17 add ability for server to specify which endpoint to expose
  - #20 fix nodecrawler missing resultMask
  - #21 Add the ability to handle a specific source timestamp on variable
  - #23 clamp monitored item samplingInterval
  - #24 ServerSecureChannelLayer timeout between message was too short and is now be configurable

Contributors:
-------------

* special thanks: trongtin, ChrisJansson ,VincentGijsen, longtranphu2006



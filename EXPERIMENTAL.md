# Experimental and unstable parts of node-opcua

`node-opcua` is released continuously. Some parts of it ship before they are complete. There are two kinds, and they ask different things of you.

| Kind | Is it on? | Does it warn? | What can change |
| --- | --- | --- | --- |
| **Experimental feature** | no, you turn it on | yes, one warning for each process | the feature and its API |
| **Unstable API** | yes, when you use it | no | the shape of the API |

Read this page before you use either.

## Experimental features

A feature is Experimental when all of these are true:

- Its API documentation carries the `experimental` tag.
- It is off by default. You turn it on with an explicit option or class.
- The server writes a warning to its log one time for each process when you turn it on.

| Feature | How you turn it on |
| --- | --- |
| Compact address space | the `compactAddressSpace` option of `OPCUAServer` |
| Front-thread engine (front threads and session workers) | the `FrontThreadEngine` class |
| A SecureChannel with a SecurityPolicy for a key on an elliptic curve | load the package node-opcua-security-ecc, which defines these policies (`node-opcua` loads it; with `node-opcua-server` or `node-opcua-client` alone, import it), then give an `OPCUAServer` or an `OPCUADiscoveryServer` a policy of `eccSecurityPolicies` (`SecurityPolicy.ECC_nistP256`, `SecurityPolicy.ECC_nistP256_AesGcm`, `SecurityPolicy.ECC_nistP256_ChaChaPoly`, `SecurityPolicy.ECC_nistP384_AesGcm` or `SecurityPolicy.ECC_nistP384_ChaChaPoly`) in `securityPolicies` (it makes the certificate with a key on a curve when it has none), or give an `OPCUAClient` such a policy in `securityPolicy` (it makes the certificate with a key on a curve when it has none) (a session with the anonymous token, a user name or a user certificate on the curve); or ask a `ClientSecureChannelLayer` for such a policy; a `ServerSecureChannelLayer` accepts it when its parent gives a certificate with a key on a curve for that policy (`getApplicationIdentity`, or the option `additionalCertificateKeyPairProviders` of `OPCUAServerEndPoint`) |
| A certificate store with a private key on an elliptic curve | the `keyAlgorithm` option of `OPCUACertificateManager`, with an `EllipticCurveKeyAlgorithm`: `{ type: "ec", namedCurve }`; or the `slots` option, or `ensureSlot`, with a certificate type on a curve such as `EccNistP256` |

## Unstable APIs

An Unstable API is already on when you use it. There is no switch, and the server writes no warning. Its shape can change in any release, a patch release included.

Its API documentation carries the `unstable` tag.

| Feature | How you turn it on |
| --- | --- |
| A server's own AliasNames store | implement the `IAliasStore` interface |
| The options of an OpenSecureChannel message, for a transport of your own | call `makeOpenSecureChannelSecurityOptions` |
| The secret of a user identity token for a SecurityPolicy with a key on an elliptic curve: make it | call `makeEccEncryptedSecret` |
| The same secret: read it | call `readEccEncryptedSecret` |
| The test that a SecurityPolicy has such a secret | call `usesEccEncryptedSecret` |
| The signed ephemeral key that the receiver of such a secret gives: make it | call `makeSignedEphemeralKey` |
| The same ephemeral key: check its signature | call `verifySignedEphemeralKey` |
| The `ECDHPolicyUri` of the additional header of a session request: make it | call `makeEcdhPolicyUriHeader` |
| The same `ECDHPolicyUri`: read it | call `readEcdhPolicyUri` |
| The `ECDHKey` of the additional header of a session response: make it | call `makeEcdhKeyHeader` |
| The same `ECDHKey`: read it | call `readEcdhKey` |
| The hash of a certificate for a session bound to the channel | call `hashOfCertificate` |
| The values that the server signs in CreateSession, for a policy with SecureChannelEnhancements | use `ServerSignatureInputs` |
| The bytes that the server signs in CreateSession, for such a policy | call `makeServerSignatureData` |
| The values that the client signs in ActivateSession, for such a policy | use `ClientSignatureInputs` |
| The bytes that the client signs in ActivateSession, for such a policy | call `makeClientSignatureData` |
| The values that the user certificate signs in ActivateSession, for such a policy | use `UserTokenSignatureInputs` |
| The bytes that the user certificate signs in ActivateSession, for such a policy | call `makeUserTokenSignatureData` |
| The test that a policy binds the signatures of a session to the channel | call `usesChannelBoundSignatures` |
| The signature of a session bound to the channel: make it | call `signChannelBoundData` |
| The same signature: check it | call `verifyChannelBoundData` |
| What a policy with SecureChannelEnhancements changes in the signature of an OpenSecureChannel message | use `OpenSecureChannelSigning` in `makeOpenSecureChannelSecurityOptions` |
| The function that seals a whole chunk for a policy with authenticated encryption | use the option `sealBufferFunc` of the security options of a chunk |
| The keys of a PubSub SecurityGroup, with the key rotation of a Security Key Service | use `SecurityGroupKeyRing` |
| The keys that `SecurityGroupKeyRing` returns | read `SecurityKeys` |
| The options of `SecurityGroupKeyRing` | use `SecurityGroupKeyRingOptions` |
| The SecurityGroups of PubSub and the Method `GetSecurityKeys` of a server | call `installPubSubKeyService` |
| The service that `installPubSubKeyService` returns, to add a SecurityGroup | use `PubSubKeyService` |
| The options of `installPubSubKeyService` | use `PubSubKeyServiceOptions` |
| The options of one SecurityGroup | use `SecurityGroupOptions` |
| The keys of a SecurityGroup ring, in a form that a store can keep | call `getState` and read `SecurityGroupKeyRingState` |
| The reason why a saved ring state cannot be used | read `KeyRingStateRejection` |
| The test that a saved ring state can be used | call `checkKeyRingState` |
| A place where the keys of the SecurityGroups stay across a restart | implement `SecurityGroupKeyStore`, and give it as `keyStore` of `installPubSubKeyService` |
| How the two sides of a SecureChannel make their nonces and their shared secret | implement the `KeyEstablishment` interface, and give it as `keyEstablishment` of a `CryptoFactory` |
| The key establishment of an ECDH key agreement on a curve | call `ecdh` |
| A new SecurityPolicy, defined by an application | call `definePolicy`, and list the result in `securityPolicies` of a server or `securityPolicy` of a client |
| The result of `definePolicy` | use `SecurityPolicyDefinition` |
| The definition that `definePolicy` made for a URI | call `getDefinedPolicy` |
| The ECDSA signature of a policy for a key on an elliptic curve | use `ecdsaSign` as `asymmetricSign` of a `CryptoFactory` |
| The check of such a signature | use `ecdsaVerify` as `asymmetricVerify` of a `CryptoFactory` |
| The check of the signature of an OpenSecureChannel chunk of such a policy | use `ecdsaVerifyChunk` as `asymmetricVerifyChunk` of a `CryptoFactory` |
| A policy with no asymmetric encryption | use `noAsymmetricEncryption` as `asymmetricEncrypt` and `asymmetricDecrypt` of a `CryptoFactory` |
| The five policies of node-opcua-security-ecc, to give to a server or a client | use `EccPolicies` |
| Is a value the result of `definePolicy` | call `isSecurityPolicyDefinition` |
| The family of key ("rsa" or "ec") of a SecurityPolicy | call `getSecurityPolicyKeyType` |
| A message that says a SecurityPolicy is experimental | set `experimental` of a `CryptoFactory` |
| A check that the runtime can run a SecurityPolicy | set `isAvailable` of a `CryptoFactory` |
| An error that gives the reason when a SecurityPolicy is not available | call `assertSecurityPolicyIsAvailable` |
| The order of preference of a SecurityPolicy, for the endpoints of a server | set `securityLevel` of a `CryptoFactory` |
| The order of preference of a SecurityPolicy, read from its `CryptoFactory` | call `getSecurityPolicyLevel` |
| The hash of the thumbprint of the receiver certificate in the header of an OpenSecureChannel chunk | set `receiverThumbprintHash` of a `CryptoFactory` |
| The thumbprint of the receiver certificate of a SecurityPolicy | call `makeReceiverCertificateThumbprint` |
| The smallest chunk size that a SecurityPolicy works with | set `minimumChunkSize` of a `CryptoFactory` |
| A check of the sizes of the buffers of a connection against that minimum | call `checkMinimumChunkSize` |

## How to find these from the code

```bash
pnpm run check:experimental:list     # every entry, with its file and line
pnpm run check:experimental          # the tables, the doc blocks and the warnings agree
```

The tag in the source is the record. This page, the doc blocks and the start-up warnings agree with it, because `pnpm run check:experimental` fails when they do not, and it runs in `lint:ci`.

## What you get, and what you do not get

You get:

- the feature, with its tests;
- a fix for a defect that you report, with a regression test;
- the same support channels as any other part of `node-opcua`.

You do not get:

- a stable API. The names, the options and the shapes can change in any release, including a patch release.
- a migration guide for such a change. The release notes tell you what changed.
- a recommendation to use the feature in production. Do not use an Experimental feature in production where security matters.

## How a feature stops being Experimental

The release notes of one release say that the status changed. From that release, the full policy applies to the feature, and these four change together:

1. the table above;
2. the API documentation of the feature, which loses the `experimental` tag;
3. the start-up warning in the code, which goes away;
4. the release notes, which say that the status changed.

## A weakness in an Experimental feature

`SECURITY.md` says how we handle a report about an Experimental feature. The short form: report it in the same way as any other weakness, and we fix it with the same targets, but it does not get a security advisory or a CVE. Read the Experimental Features section of [SECURITY.md](SECURITY.md) for the full rules.

## See also

- [SECURITY.md](SECURITY.md) for how to report a weakness.
- [supported_features.md](supported_features.md) for the OPC UA features that `node-opcua` supports.
- [RELEASE_NOTES.md](RELEASE_NOTES.md) for what changed in each release.

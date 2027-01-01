# node-opcua-security-ecc

The SecurityPolicies of OPC UA for an application whose key is on the elliptic curve P-256
or P-384 (OPC 10000-7). The OpenSecureChannel message is signed with ECDSA, and the keys of the channel
come from two ephemeral keys, with ECDH and HKDF.

see http://node-opcua.github.io/

## Installation

```bash
npm install node-opcua-security-ecc
```

The package `node-opcua` already depends on this package and loads it. You install it yourself
only when your application uses `node-opcua-server` or `node-opcua-client` without `node-opcua`.

## The policies

To import this package defines the five policies: this is a side effect of the import. The
package exports them as `EccPolicies`.

| `EccPolicies` | SecurityPolicy | Symmetric encryption |
| --- | --- | --- |
| `nistP256` | `SecurityPolicy.ECC_nistP256` | AES-128-CBC, with HMAC-SHA256 |
| `nistP256AesGcm` | `SecurityPolicy.ECC_nistP256_AesGcm` | AES-128-GCM |
| `nistP256ChaChaPoly` | `SecurityPolicy.ECC_nistP256_ChaChaPoly` | ChaCha20-Poly1305 |
| `nistP384AesGcm` | `SecurityPolicy.ECC_nistP384_AesGcm` | AES-256-GCM |
| `nistP384ChaChaPoly` | `SecurityPolicy.ECC_nistP384_ChaChaPoly` | ChaCha20-Poly1305 |

A policy is defined, but it is not on. A server offers it, and a client uses it, only when the
application gives it. You can give the value of `EccPolicies` or the value of the
`SecurityPolicy` enum: when the package is loaded, the two are the same policy.

The package also exports `ecdh` and `eccSecurityPolicies` of `node-opcua-secure-channel`.

## A server

With `node-opcua`:

```ts
import { EccPolicies, OPCUAServer, SecurityPolicy } from "node-opcua";

const server = new OPCUAServer({
    securityPolicies: [SecurityPolicy.Basic256Sha256, EccPolicies.nistP256AesGcm]
});
```

With `node-opcua-server` alone:

```ts
import { EccPolicies } from "node-opcua-security-ecc";
import { OPCUAServer } from "node-opcua-server";
import { SecurityPolicy } from "node-opcua-secure-channel";

const server = new OPCUAServer({
    securityPolicies: [SecurityPolicy.Basic256Sha256, EccPolicies.nistP256AesGcm]
});
```

## A client

With `node-opcua`:

```ts
import { MessageSecurityMode, OPCUAClient, SecurityPolicy } from "node-opcua";

const client = OPCUAClient.create({
    securityMode: MessageSecurityMode.SignAndEncrypt,
    securityPolicy: SecurityPolicy.ECC_nistP256_AesGcm
});
```

With `node-opcua-client` alone:

```ts
import "node-opcua-security-ecc";
import { MessageSecurityMode, OPCUAClient } from "node-opcua-client";
import { SecurityPolicy } from "node-opcua-secure-channel";

const client = OPCUAClient.create({
    securityMode: MessageSecurityMode.SignAndEncrypt,
    securityPolicy: SecurityPolicy.ECC_nistP256_AesGcm
});
```

If the application gives one of these policies and does not load this package, the constructor
of the server or of the client throws an error that names this package.

## The certificate

Each of these policies needs an application certificate with a key on its own curve: P-256 for a
`nistP256` policy, and P-384 for a `nistP384` policy. A server and a client make such a certificate
when they have none, in a slot of their certificate store (`EccNistP256` or `EccNistP384`). A server
can offer policies with an RSA key, on P-256 and on P-384 at the same time: each endpoint has the
certificate of its policy.

An application that gives its key itself (`certificateKeyPairProvider`) gives a key on the curve of
the policy: no other certificate is made for it.

A user certificate with a key on a curve signs with the policy of the endpoint: its key is on the
curve of that policy.

## Experimental

A SecureChannel with one of these policies is an Experimental feature: do not use it in
production where security matters. A warning is logged one time for each process. `EccPolicies`
is an Unstable API: its shape can change in any release. Read
[EXPERIMENTAL.md](https://github.com/node-opcua/node-opcua/blob/master/EXPERIMENTAL.md) for what
the two words mean.

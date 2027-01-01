secure channel: the new optional field `obsolete` of a `CryptoFactory` is true for `Basic128Rsa15`, `Basic256` and
`ECC_nistP256` (experimental). Read it with `getCryptoFactory(policy)?.obsolete`. It is for information: the policies
that are accepted do not change. (#2090)

secure channel: the new optional field `obsolete` of a `CryptoFactory` is true for `Basic128Rsa15` and `Basic256`.
Read it with `getCryptoFactory(policy)?.obsolete`. It is for information: the policies that are accepted do not
change. (#2090)

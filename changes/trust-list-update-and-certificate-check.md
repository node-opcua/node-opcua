server-configuration: a certificate check, or an `Open` of the TrustList, waits for the end of a TrustList update. During
`CloseAndUpdate`, a check could give `BadCertificateRevocationUnknown`: the server closed the channel of the client, or
refused a new one. `OPCUACertificateManager` has a new method `updateTrustList`. (#2099)

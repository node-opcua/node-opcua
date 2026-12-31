**behaviour change** client: a warning (W44) shows when the server certificate does not contain the host name of the endpoint URL.
The new option `serverCertificateHostNameMismatch` selects `warn` (default), `refuse` or `ignore`. A reconnection waits 5 s after
a server certificate that the client did not accept. (#2085)

security: the policies `ECC_nistP384_AesGcm` and `ECC_nistP384_ChaChaPoly` (experimental), optional and off by default.
A server or a client that is given one makes a certificate on the curve P-384 when it has none. A server can have a
certificate for RSA, P-256 and P-384 at the same time. The first use logs a warning one time for each process. (#0000)

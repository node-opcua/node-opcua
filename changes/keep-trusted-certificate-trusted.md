certificate-manager: a certificate check never moves a trusted certificate to the rejected folder. Before, this
occurred when the certificate was trusted during the check, or when its issuer was unknown. Issue #2091. (#2092)

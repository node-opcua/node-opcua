**behaviour change** server: CreateSession on a secured channel now requires the channel certificate; an empty certificate is refused with BadCertificateInvalid, and the anonymous TransferSubscriptions identity is read from the channel certificate instead of the caller-supplied application description.
(#2004)

**behaviour change** secure-channel: a request with an undecodable body on an established channel now receives a
`ServiceFault` instead of being dropped. Malformed input returns `BadDecodingError`; limit violations return
`BadEncodingLimitsExceeded`. (#2030)

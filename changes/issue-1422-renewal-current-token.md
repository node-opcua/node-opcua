**behaviour change** secure-channel: a client no longer loses the connection when a server answers a
security token renewal with the token it already has: it keeps the current token and its keys,
retries before the token expires, and closes the channel at expiry so that it can reconnect. (#2022)

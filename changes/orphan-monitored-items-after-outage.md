client: after a connection loss, the server keeps no monitored item that the client does not know.
`monitor()` and `terminate()` called during the loss, and requests or replies lost in it, are settled
after the repair. (#2023)

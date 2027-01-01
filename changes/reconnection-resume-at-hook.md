**behaviour change** client: a session repair that fails after the new session is active starts again at the hook
`beforeSubscriptionRecreate`, and the session is restored only when the hook succeeds. While the hook fails, the client
emits `connection_reestablished`, its other sessions work, and the requests held during the outage are sent. (#2087)

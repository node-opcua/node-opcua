**behaviour change** client: a session repair that fails after the new session is active starts again at the hook
`beforeSubscriptionRecreate`: the session is restored only when the hook succeeds, and no duplicate subscription stays on
the server. A repair sends no PublishRequest before Republish ends, or for a session with no subscription. (#2087)

**behaviour change** discovery: the mDNS instance name of a server is now sanitized (dots replaced with hyphens) before it is published, so a hostname that contains a dot (typical on macOS) no longer makes every server on that host collide under one mDNS name. `FindServersOnNetwork` now returns all registered servers on such hosts.
(#1998)

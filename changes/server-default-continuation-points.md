**behaviour change** server: a server now advertises 50 browse and 50 history continuation points by default, not 0 (no limit). Each session can have 50 open browse continuation points. An explicit 0 in `serverCapabilities` now stays 0 (no limit), and is not changed to the default.
(#1997)

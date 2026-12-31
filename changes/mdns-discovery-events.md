discovery: `OPCUADiscoveryServer` raises `onServerOnNetworkUp` and `onServerOnNetworkDown` for the servers that it finds
on mDNS (issue #1479). A server with `RegisterServerMethod.MDNS` announces its real host name, port and path.
(#2080)

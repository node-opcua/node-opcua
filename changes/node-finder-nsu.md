server: the node finder of the engine accepts a `nsu=<uri>` NodeId. It resolves the NodeId with the
address space, which holds the namespace table, so the finder accepts each form that
`addressSpace.findNode` accepts. (#1978)

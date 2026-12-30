server: the lean Read and Write, and the messages between the engine and the front threads, check each item count
against the bytes that follow it before they decode the items. `decodeDebug` does the same for each array field. (#2048)

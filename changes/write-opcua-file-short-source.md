file-transfer: `writeOPCUAFile` now throws when the local file gets shorter during the write. Before, it ended without an error
and the copy on the server was not complete. (#2102)

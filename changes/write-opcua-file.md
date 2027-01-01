file-transfer: `writeOPCUAFile` no longer erases the file without an error when the chunk size is 0: 0 is now the same as no
chunk size, and a `maxMessageSize` that leaves no room for data is refused before the file is open. The file on the server
and the local file are closed after each error, and the first error is kept when the close fails too. (#2101)

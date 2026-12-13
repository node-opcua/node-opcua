**behaviour change** secure channel: an OPN (OpenSecureChannel) message must arrive as one final chunk, as OPC UA Part 6 (6.7.2) describes, and that chunk is at most 64 KiB. The message builder refuses a split or larger OPN before it decrypts it.
(#1989)

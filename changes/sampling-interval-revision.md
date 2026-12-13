**behaviour change** server: the server now revises a monitored item's requested samplingInterval that is not a usable number (NaN or a negative value) to a usable value, as OPC 10000-4 5.12.1.2 asks, instead of refusing it. A session-scoped service that fails now answers a ServiceFault.
(#1984)

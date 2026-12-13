**behaviour change** server: a requested samplingInterval that is NaN or negative is revised to the subscription's publishing interval, on CreateMonitoredItems and on ModifyMonitoredItems (OPC 10000-4 5.12.1.2).
A percent deadband that is NaN gives BadDeadbandFilterInvalid, and a refused ModifyMonitoredItems leaves the monitored item unchanged.
A session-scoped service that fails answers a ServiceFault. (#1984, #1987)

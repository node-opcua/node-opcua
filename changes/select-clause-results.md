**behaviour change** server: an EventFilter with no valid select clause (a field that an event type declares) is
answered `BadMonitoredItemFilterInvalid`, with the result of each clause. ModifyMonitoredItems gives these results
too, and the client keeps them in `filterResult`. (#2043)

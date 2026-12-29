**behaviour change** server: an event item with a filter that is not an EventFilter is answered
`BadFilterNotAllowed`, an EventFilter with no select clause `BadMonitoredItemFilterInvalid`, and a modification that
gives no filter keeps the current one. The client sends no empty EventFilter. (#2037)

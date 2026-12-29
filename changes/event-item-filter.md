**behaviour change** server: an event item with a filter that is not an EventFilter is answered
`BadEventFilterInvalid`, and a modification that gives no filter keeps the current one. A where clause
gives false for operands that it cannot compare. (#2037)

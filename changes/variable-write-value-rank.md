**behaviour change** address-space: a Write of a Value compares the shape of the value with the ValueRank of the
variable. A shape that the ValueRank does not take now gives `BadTypeMismatch`. A variable keeps taking the shape
that it already holds, so set `valueRank` in `addVariable()` for an array. (#0000)

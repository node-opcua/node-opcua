**behaviour change** address-space: `addVariable()` takes the ValueRank from the first value when the application
names no `valueRank` and no `arrayDimensions`: 1 for an array, the number of dimensions for a matrix. It was -1
(Scalar). A variable whose value comes from a function keeps -1: give it a `valueRank`. (#0000)

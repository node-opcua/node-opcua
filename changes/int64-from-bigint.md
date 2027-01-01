variant: an Int64 or UInt64 value accepts a `bigint`, in a scalar, an array (also `BigInt64Array` and `BigUint64Array`)
or a matrix. A number below -4294967296 also converts correctly. A value that you read stays a `[high, low]` pair.
Issue #1283. (#2097)

**behaviour change** service-filter: a where clause follows Part 4 for null operands (`Not` of an absent field is
not true) and for operands of two data types. It evaluates `IsNull`, `Like`, `Cast`, `BitwiseAnd` and `BitwiseOr`,
and `InList` compares any data type. (#2037)

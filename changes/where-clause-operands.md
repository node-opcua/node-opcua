**behaviour change** service-filter: a where clause follows Part 4 for null operands (`Not` of an absent
field is no longer true) and for data types: Float, Int64 and UInt64 compare by value, a String converts to a
number, and two types with no conversion give false. (#2037)

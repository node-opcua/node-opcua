**behaviour change** client: `DataTypeExtractStrategy.Lazy` reads a DataType, with its inherited fields, when it is first
used, and reads the 1.03 dictionaries only for a type that has no `DataTypeDefinition`. A Variable of type `BaseDataType`
accepts a structure, and a union with no selected member (`switchField: 0`) can be encoded. (#2015)

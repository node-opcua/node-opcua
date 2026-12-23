**behaviour change** client: `DataTypeExtractStrategy.Lazy` reads a DataType when it is first used, on all servers, and reads the 1.03 dictionaries only for a type that has no `DataTypeDefinition`. A structure keeps its inherited fields.
client, server: a Variable of type `BaseDataType` accepts a structure that a client writes, and a union with no selected
member (`switchField: 0`) can be created, cloned and encoded.

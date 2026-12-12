client: decide whether the 1.03 dictionaries are needed from the DataTypeDefinition the server really exposes; structures of servers that advertise ComplexTypes2017 but describe their types only in a 1.03 dictionary (CODESYS, ABB AC500) decode again instead of staying OpaqueStructure. DI types of such servers decode too.
data type discovery sends fewer service calls: it no longer reads the server limits before each browse.
(#1980)

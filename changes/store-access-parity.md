**behaviour change** server: the UserAccessLevel attribute answers the value derived for the
session's roles, not the stored column: each access bit shows only when the session's permissions
grant it, as the classic address space already answers. (#2028)

**behaviour change** data-model: the AccessLevelExType extended bits take their OPC 10000-3
Table 42 values (NonatomicRead is bit 8 and so on), None is 0, and the encoder writes no
reserved bit. (#2028)

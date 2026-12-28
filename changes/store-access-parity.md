**behaviour change** server: the UserAccessLevel attribute answers the value derived for the
session's roles, not the stored column: each access bit shows only when the session's permissions
grant it, as the classic address space already answers. (#2028)

**behaviour change** data-model: the AccessLevelType and AccessLevelExType bits take their
OPC 10000-3 Table 40 and Table 42 values (the AccessLevelExType extended bits were shifted
one bit down, and None was 0x800 instead of 0 in both enums), and the AccessLevelExType
encoder writes no reserved bit. (#2028)

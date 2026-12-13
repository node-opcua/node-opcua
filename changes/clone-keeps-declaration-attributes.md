**behaviour change** address-space: `instantiate()` copies the RolePermissions and AccessRestrictions of each InstanceDeclaration to the new node, as OPC 10000-3 §6.4.2 describes; the compact address space does the same (experimental). The type node's own table stays on the type. Thanks to Tyler Graves for the report.
(#1986)

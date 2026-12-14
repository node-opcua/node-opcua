**behaviour change** role-set-server: `createRoleBasedSecurity` takes each Role from the RoleSet resolver, which
sees the identity token and the session context. `createUserManager` has a new option `resolveRolesByName`; it keeps
the lookup by name unless it is `false`. (#1992)

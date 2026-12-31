address-space: the session context works on a copy of the array that `getUserRoles` returns, so an application
can return its stored array, also a frozen one. (#2082)

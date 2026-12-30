**behaviour change** address-space: a HistoryRead of a Variable with a `historyRead` function from
`bindVariable()` now answers `BadUserAccessDenied`, as the built-in historian does, when the user does not
hold ReadHistory or UserAccessLevel has no HistoryRead bit. (#2057)

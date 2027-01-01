server-configuration: the push certificate client accepts the Good statuses other than plain `Good`, except
`GoodCallAgain`. With such a status, `updateCertificate` lost `applyChangesRequired`, and `closeAndUpdate`
failed after the update. An answer without its result is now an error. (#2095)

file-transfer: `ClientFile` accepts the Good statuses of a server other than plain `Good`, except
`GoodCallAgain`. It reported a failure for an operation that the server did, so a caller could send the
same write two times. (#2093)

client: the keep-alive of a session keeps its rate when the wall clock steps back. A client that finds
its security token expired renews it at once, and reconnects when the renewal fails, in the modes Sign
and SignAndEncrypt (issue #1394). (#2073)

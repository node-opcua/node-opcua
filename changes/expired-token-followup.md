client: an idle session stays alive when its keep-alive request finds an expired security token. The client pings again
soon after the renewal. Two renewals of an expired token are at least 50 ms apart.
(#2083)

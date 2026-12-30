**behaviour change** local-discovery-server: `--tolerant` is now `false` by default, and `--tolerant false` is applied: move the
certificate of a new server from the `rejected` folder to `trusted/certs`, or start with `--tolerant`. Look also at the files that an
earlier version added to `trusted/certs`, and remove the ones that you do not know. The options take `true` or `false` only. (#2062)

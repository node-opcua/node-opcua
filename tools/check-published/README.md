# check-published

Every package version of the working tree must be on the registry.

```bash
node tools/check-published.mjs                                         # exit 0 all there, 1 missing, 2 no answer
node tools/check-published.mjs --include-private node-opcua-versions   # also a private package that a pass lifts
pnpm run check:published                                               # same, via the root script
node tools/check-published.mjs --never-published                       # exit 1 when the registry has never seen a package
```

## Why

The publish workflow runs `lerna publish from-package` with provenance. The transparency
log (Rekor) can store a provenance entry and answer too late; npm then uploads it again and
gets `409 an equivalent entry already exists` (`TLOG_CREATE_ENTRY_ERROR`). By then npm has
already accepted the package, but lerna reports it as failed and stops the whole pass. The
workflow retries, and a retry can stop on the next such answer. A release can be complete
on the registry while every attempt ends in an error.

So after a failed attempt the workflow asks the registry. When every `name@version` of the
tree is there, the step passes with a warning; otherwise the retry loop goes on as before.

## A package that was never published

The workflow publishes with provenance and has no npm token: the registry trusts it for each
package where the repository and the workflow are set as the trusted publisher. This setting is
made on the page of the package, so it cannot exist for a package that the registry has never
seen. A first release of a new package then fails, after the build and after the other packages
are published:

```
lerna ERR! EUSAGE Can't generate provenance for new or private package, you must set `access` to public.
```

So the workflow runs `--never-published` first, before the build. It asks the registry for
`<registry>/<name>`, with no version. When a publishable package is unknown, it stops and says what
a maintainer must do one time for that package: publish a first version by hand with the access set
to public, then set the trusted publisher.

## What it checks

For each publishable package (`"private"` not true), and each private package named with
`--include-private`, it asks the registry for `<registry>/<name>/<version>`: 200 is present,
404 is absent, any other answer is a failure (exit 2, never a pass). A package that the
release did not bump keeps its older version in its manifest, which is already published, so
it counts as present.

The registry call uses `fetch` and runs a few queries at a time. `--registry` changes the
registry (default `https://registry.npmjs.org`).

## Layout

The registry call is at the edge (`registryHas`), and `analyze` takes it as an argument, so the
tests hand it a fabricated registry and need no network.

```bash
node tools/check-published/test/test_rule.js
```

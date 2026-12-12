# release-notes-gate

A release has notes, and its heading says which release it is.

Each pull request writes its note in its own file under `changes/`
([rules](../../changes/README.md)), so two open pull requests do not conflict on `RELEASE_NOTES.md`.
The version is chosen when the release is cut, so the release writes the heading.

## The commands

```bash
node tools/release-notes-gate.mjs check                  # releasable: a fragment, or an Unreleased bullet
node tools/release-notes-gate.mjs check --format         # file and fragments well formed
node tools/release-notes-gate.mjs check --base <ref>     # the branch adds its note, or says why not
node tools/release-notes-gate.mjs preview                # the next section
node tools/release-notes-gate.mjs promote                # write Release X.Y.Z, delete the fragments, stage
```

## How it is wired

Into the root package's npm lifecycle scripts, which lerna runs:

| Script | Command | What it does |
| --- | --- | --- |
| `preversion` | `check` | refuses the release while there is nothing to say, before lerna writes anything |
| `version` | `… --stage && … promote` | writes the section after lerna has written `lerna.json`, and stages it with the deleted fragments |

`version` already ran `generate-release-set.mjs --stage`, so the promote is chained after it rather
than replacing it.

The version comes from `lerna.json`, because that is where lerna writes it. The root `package.json`
is not bumped.

In CI, `lint:ci` runs `check --format`, and the `lint` job runs `check --base HEAD^1` on a pull
request. The latter asks for a note when a file of `packages/` or `packages_extra/` changes, tests,
Markdown, `package.json` and settings files aside. It reads `Release note: none (<reason>)` from the
event payload (`GITHUB_EVENT_PATH`).

`src/rule.js` holds the rules of `RELEASE_NOTES.md`, `src/fragments.js` those of `changes/`.

lerna runs `version` after it writes `lerna.json` and before it stages its own files and commits, so
the stamped file lands in lerna's own release commit. The existing `version` and `postversion`
scripts are the evidence that this lifecycle fires in this repository.

## The two strictness levels

`check --format` runs on every commit, so it never asks for content. It checks that the file and each
fragment are well formed, and that the first section is `Unreleased` or `Release X.Y.Z`.

`check` runs before a release. It also requires at least one fragment, or one bullet under
`Unreleased` (the form used before the fragments, still read). A release with nothing to say is a
defect: either the change was not user-visible, or somebody forgot the note.

## Promote never changes a published section

The section lists the `Unreleased` bullets, then the fragments: `**breaking**`,
`**behaviour change**`, `**api**`, then the rest by pull request number.

Running a release twice does not give `Release Release 2.188.0`. When the first section already
names the version being released and no fragment is left, promote reports that there is nothing to do
and exits 0. When a fragment is left, it refuses.

## A prerelease leaves the notes in place

For a prerelease such as `2.189.0-rc.0` (`lerna version prepatch --preid rc`), promote changes
nothing and exits 0. The notes belong to the release the prerelease leads to. `check` still runs
before it, so a prerelease needs notes too.

## Tests

```bash
node tools/release-notes-gate/test/test_rule.js
node tools/release-notes-gate/test/test_fragments.js
```

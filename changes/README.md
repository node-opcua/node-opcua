# Release-note fragments

Written in Simplified Technical English (ASD-STE100). Keep it that way.

A pull request that changes what a consumer can see adds one file here,
`changes/<branch-or-topic>.md`. Each pull request has its own file, so two open pull requests do not
conflict on `RELEASE_NOTES.md`. The release assembles the files into the next section and deletes
them. Do not edit `RELEASE_NOTES.md` in a pull request.

A fragment is one bullet without its dash:

```
**behaviour change** server: what a consumer sees differently, and the new default.
(#1234)
```

- Write one to three lines, with no empty line and no heading.
- End with the pull request: `(#1234)`. Open the pull request first if you do not know the number.
- Pull requests that make one change together share one file. Write all their numbers:
  `(#1234, #1240)`. The last pull request of the group adds or updates the file.
- Start with a marker when it applies. The release lists these first, in this order:
  `**breaking**` (what stops to work, and what to do in its place), `**behaviour change**` (what a
  consumer sees differently), `**api**` (a public signature or a required member that changed).

The rules for public text in `AGENTS.md` apply to each fragment.

## A pull request without a note

A change that a consumer cannot see (tests, CI, refactor, documents) adds no file. Write this line in
the description of the pull request, with a reason:

```
Release note: none (<reason>)
```

CI asks for one of the two when a pull request changes a file of `packages/` or `packages_extra/`.
Tests, Markdown files, `package.json` and settings files do not count. A change of a dependency is
visible to a consumer, so add a fragment for it, although CI does not ask.

CI reads the description when the run starts. After you edit the description, push a commit: a re-run
keeps the old description.

## Commands

```bash
node tools/release-notes-gate.mjs check --base origin/master   # the CI rule, on your branch
node tools/release-notes-gate.mjs preview                      # the next section
```

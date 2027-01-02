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
- End with the pull request: `(#1234)`. You know the number only after you open the pull request:
  see "The number of the pull request" below.
- Pull requests that make one change together share one file. Write all their numbers:
  `(#1234, #1240)`. The last pull request of the group adds or updates the file.
- Start with a marker when it applies. The release lists these first, in this order:
  `**breaking**` (what stops to work, and what to do in its place), `**behaviour change**` (what a
  consumer sees differently), `**api**` (a public signature or a required member that changed).

The rules for public text in `AGENTS.md` apply to each fragment.

## The number of the pull request

Do not add a commit only to write the number. Such a commit stays in the history of `master`.

1. Write the fragment with `(#0000)`, and push the branch.
2. Open the pull request. GitHub gives the number.
3. Write the number in the fragment, and put this change into the commit that adds the fragment:
   `git commit --amend --no-edit` when it is the last commit, or `git commit --fixup <commit>` and
   `git rebase --autosquash origin/master` when it is not.
4. Push with `git push --force-with-lease`. Do not use `--force`.

Do this immediately after you open the pull request, before a review starts. A force push is
permitted only on the branch of your own pull request, and never on `master`. If a reviewer has
already commented, or if another person pushed to the branch, add a commit for the number instead.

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

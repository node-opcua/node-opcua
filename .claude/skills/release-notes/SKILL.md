---
name: release-notes
description: "Write and publish the GitHub release note for a tag of this repository, right the first time. Use when asked for release notes, a release announcement, a changelog entry for a tag, or to publish or retitle a GitHub release. Covers the four sources that drift apart, gathering facts without inventing them, the note's shape, a three-pass review, the checks before publishing, and publishing. It does not own the per-change lines that go into RELEASE_NOTES.md inside a pull request: AGENTS.md owns that rule."
---

# The GitHub release note

Two documents, two jobs. Keep them apart, or you write the wrong one.

| | `RELEASE_NOTES.md` | the GitHub release |
| --- | --- | --- |
| who reads it | a user who greps the tarball | a user who decides whether to upgrade |
| when it is written | in the pull request that changes something | one time, at the tag |
| what it holds | every change, with the names of the API | the story, and what to do next |
| which rule owns it | `AGENTS.md` | this page |

**Do not copy one into the other.** A list of the names of the API makes a release note longer, not more useful. Point to `RELEASE_NOTES.md` instead.

## 1. Find the real state first

Four sources drift apart. Look at all four. Do not take it that two of them agree.

```bash
git fetch origin --tags --quiet
git ls-remote --tags origin | grep -v '\^{}' | sed 's|.*refs/tags/||' \
  | grep -E '^v[0-9]' | sort -V | tail -5                 # what is tagged, asked of the server
gh release list --limit 5                                 # what is published
npm view node-opcua dist-tags --json                      # what a user installs
git show origin/master:RELEASE_NOTES.md | grep -n "^## " | head -5
```

**Ask the server which tags exist.** `git tag --list` answers from this clone, and it lags behind the
server even straight after `git fetch --tags`. It has twice said the newest release was not tagged when
it was. `git ls-remote --tags origin` asks the server, which is the answer you want.

Two details in that pipeline earn their place. It prints a peeled `^{}` line for each annotated tag,
which the `grep -v` drops. And it sorts by refname, not by version, so `v2.99.0` comes after `v2.196.0`
and a plain `tail` reports the wrong newest tag: strip the refname and `sort -V`. The `grep -E` drops
tags such as `wip` that are not versions.

The note covers the span from **the last published GitHub release** to the tag. That is not always the span from the release before. A gap of thirty patch releases is normal, and the note covers all of it.

If the tag is not there, stop. `gh release create` makes the tag itself, which goes around the version bump of lerna and the gate that stamps the heading. Before you conclude that a tag is missing, ask the server: a heading for the version already stamped at the top of `RELEASE_NOTES.md` means `lerna version` ran, so the tag almost certainly exists.

To work on a tag, fetch it by name: `git fetch origin refs/tags/<tag>:refs/tags/<tag>`.

## 2. Collect the facts

The section of `RELEASE_NOTES.md` at the tag is the record of what changed. Read it in full first. Then collect the counts, the span of dates, the list of pull requests, and the contributors.

A pull request does not write into `RELEASE_NOTES.md`. It adds one fragment under `changes/`, and the release assembles the fragments into the next section and deletes them. `changes/README.md` holds that format. A fragment ends with its pull request, `(#1234)`, so a section whose bullets carry no number was written before that convention: take its pull requests from git instead.

**The trap.** `RELEASE_NOTES.md` names a dependency version **at the point that the bump happened**, so it gives the version from the middle of the release. A later pull request can bump it again. Read the file at the tag:

```bash
git show <tag>:packages/<pkg>/package.json | grep -o '"<dep>": "[^"]*"'
```

Read these at the tag too: the `engines` floor, whether a package is new, and whether `EXPERIMENTAL.md` names what the code marks.

**Give no number that you cannot point to.** A figure from a dashboard outside the repository is named as such ("Coveralls reports about 94%"), not stated as a fact of its own. If you can neither point to it nor name its source, give the figures of one package, which you can.

## 3. The shape

In this order. Leave a part out rather than fill it.

1. **Title**: `vX.Y.Z: <caption>`. Three or four words, for the one main subject of the release.
2. **Compare line**: the compare link, the number of commits, the number of pull requests, the span of dates.
3. **A banner**, as a block quote: the one change that is most likely to stop something that works today. Give the symptom, the status code, and what to do. One banner, or none. Leave it out rather than make a change sound worse than it is.
4. **`## TL;DR`**: two or three paragraphs, each one starting with a sentence in bold. The new things first, the corrections last. Name the number that makes a change real, and say what it costs the reader.
5. **Behaviour changes to review before upgrading**, then `#### Smaller changes` with one line for each. **Put them in order of what they cost.** A breaking change next to a deprecated accessor reads as if the two are the same size.
6. **Sections by subject**. Start each one with why it matters, not with what it is.
7. **After you upgrade**: numbered steps. Include "if you do not want this feature, do nothing".
8. **`### 🙏 Contributors`**, when somebody outside the project helped. One `*` bullet for each, saying
   what they did: `* @handle reported ... in #1477`. Write the handle bare, with no link around it: a
   bare handle is a mention, which credits the person, and a link to the same profile does not.
   **Leave the section out when the only name would be the maintainer's.** A section that appears on
   every release teaches the reader to skip it. Name a person with no handle in bold.
9. **Pull requests** in a `<details>` block, then the link to the full changelog.

Make the length fit the release. Three pull requests are about 900 words. Forty are about 2500. A small release that is filled out to look big stops being read.

## 4. Review it in three passes

One reader misses what another one sees, and the writer sees least of all. Make three passes, and keep each one to its own question. Do not mix them: a pass that looks for everything finds little.

**Is it true?** Take each version, status code, name of an option or a method, warning code, clause of the specification and measured number, and find it in `RELEASE_NOTES.md` at the tag, then in the pull request, then in the file at the tag. For each problem, say whether it is wrong, without support, too strong, or not exact, and give the words that replace it. Look at nothing else on this pass.

**Can a user follow it?** Read the draft alone, as a developer who uses the library but does not follow its development. Write down each sentence that you cannot follow the first time, with a shorter one to replace it. Write down where the thread of the story breaks. Write down **what confused you**, and what you took the sentence to mean. That last list is the most useful result of the whole review.

**Is anything missing?** Take the list of pull requests. For each one, say whether the draft holds it, does not hold it, or leaves it out for a good reason (a test, a CI change, an internal change). Then **count the lines that `RELEASE_NOTES.md` marks `**behaviour change**`, `**breaking**` or `**api**`, and compare that count with the draft.** Counting finds what reading again does not, and a marked line that the draft does not hold is a serious gap.

### When two passes disagree

The pass for the reader and the pass for completeness ask for opposite things. **The reader wins most of the time**, because the full list is in `RELEASE_NOTES.md` already. From the completeness pass, take only what a user must act on: a pull request that the draft does not hold at all, and each marked behaviour change. Leave the names of helper functions and the extra clauses of the specification where they are.

## 5. Check before you publish

```bash
P=<the draft>
for w in attacker exploit vulnerabilit GHSA "CVE-"; do
  printf "%-14s %s\n" "$w" "$(grep -oi "$w" "$P" | wc -l)"
done
grep -c "—" "$P"      # em-dash
```

Each count is zero. Then look for a sentence of prose longer than about 35 words, and for text that belongs to a draft and not to a release: "draft", "worktree", "TODO", "left for you".

Read the exit code itself. **Do not put a check at the end of a pipe.** `check | tail` gives the exit code of `tail`, which hides a failure. `push | head` can hide the line that says the push worked.

## 6. Publish, then look at it

```bash
gh release create <tag> --title "<tag>: <caption>" --notes-file <file> --latest
gh release edit <tag> --notes-file <file>          # to revise
gh release edit <tag> --title "<tag>: <caption>"   # to retitle
gh release view <tag> --json name,isDraft,isLatest
```

Publishing replaces a public page, so ask first. Revise one time, after the review, and not three times in front of the reader.

## Rules that do not bend

**A fix with a security side.** Give no advisory number and no CVE number. Do not write "attacker", "exploit", "vulnerability", "bypass" or "leak". Describe the change as ordinary correctness work. Name no weakness that the release does not correct. A credit for somebody who reported a problem with a security side goes on the line of its own item. Keep those out of the contributors section and out of any block: a block of the names of such reporters is a section of security credits whatever its heading says. A contributors section for ordinary help is a different thing, and it is wanted.

**An experimental feature.** Mark each line about one. Say that it is optional, that it is off by default, and that it makes a warning when it starts. Do not call it stable or ready for production. `EXPERIMENTAL.md` holds the list, and `pnpm run check:experimental` keeps that page, the tags in the code and the warnings in agreement.

**A public repository.** This repository is public and MIT. Name no private repository, product or customer, not even as the source of an idea. Describe the mechanism on its own terms.

**No em-dash.** Use a comma, a colon or brackets.

**Claim only what a tool gives you.** "A check fails when these disagree" is not "this page is made from the code". The weaker sentence is the true one.

## Traps, each one found the hard way

- `git tag --list` said the newest release was not tagged, twice, when the tag was on the server. Ask the server.
- A dependency version from `RELEASE_NOTES.md` is the version from the middle of the release. Read the file at the tag.
- A figure that somebody gives you is not a figure that you can point to. Name its source, or leave it out.
- `| tail` and `| head` hide the exit code and the line with the result. Do not put a check in a pipe.
- A title over a line of `=` needs its underline made the same length again when the title changes. Write `##` instead.
- "Two of those found behaviour worth correcting", with no names, leaves the reader looking for them. Name them.
- One sentence with two subjects ("a certificate whose key is on a curve, or is an RSA key of an unusual length") is read two ways. Write two sentences.
- "Not encrypted, whatever the security mode", about one handshake, is read as "this policy encrypts nothing". Say which part is not encrypted.
- Text with `\n` in it, written through a shell and another program, comes out with real line breaks in it. Edit the file directly for anything that holds an escape.

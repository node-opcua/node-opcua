# check-release-checkout

A release is versioned only from `master`, with no change that is not committed, and in step with
`origin/master`.

```bash
node tools/check-release-checkout.mjs
```

`pnpm run version:lerna` runs it first. It fetches `master` from `origin`, so it compares with the
remote as it is now. It changes no file, no branch and no tag.

| Exit code | Meaning |
|---|---|
| 0 | the release can start |
| 1 | the checkout is not fit: the report says why, and what to do |
| 2 | `origin` did not answer |

## Why

`lerna version` writes the new version in every package, makes a commit, makes the tag and pushes
the two. It does this on the branch that is checked out. On a branch that is not `master`, the tag of
the release is then on a commit that `master` does not hold, and the publish job, which runs on
`master`, finds a tag for a version that `master` does not have.

## What it checks

- The current branch is `master`. `lerna.json` says the same to lerna (`allowBranch`), so lerna
  refuses too when it is called without this script.
- No tracked file has a change that is not committed. Files that git does not track are ignored.
- `master` is not behind `origin/master`: the release would not hold the last merged changes.
- `master` has no commit that `origin/master` has not: lerna would push it without a pull request.

It is not in the list of CI checks: on the branch of a pull request it fails, as it must. CI runs the
tests of its rule.

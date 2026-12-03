# check-c8-ignore

A coverage ignore hint that c8 does not read, so the line it was meant to exclude is counted
as uncovered.

## What c8 actually reads

Checked against a fixture in which each spelling guards a function that is never called, so an
honoured hint shows as an excluded line and an inert one shows as uncovered:

| spelling | honoured |
| --- | --- |
| `// c8 ignore next` | no |
| `// c8 ignore start` / `// c8 ignore stop` | no |
| `/* c8 ignore */` | no, there is no directive |
| `/* c8 ignore end */` | no, the terminator is spelled `stop` |
| `/* c8 ignore next */` | yes |
| `/* c8 ignore next 2 */` | yes, two lines |
| `/* c8 ignore start */` … `/* c8 ignore stop */` | yes, the region |
| `/* v8 ignore next */` | yes, the older name for the same hint |
| `/* c8 ignore next: why */`, `next -- why`, `next 1 : why` | yes, a trailing reason is fine |

So the hint has to be a **single-line block comment** carrying one of `next`, `next <n>`,
`start`, `stop`. Everything else is an ordinary comment.

This is quiet in both directions: nothing warns that a hint was not understood, and the only
symptom is a coverage figure lower than the code deserves. The repository had 235 line-comment
hints across 94 files, every one of them inert.

## A `next` must cover its whole statement

c8 reads hints line by line (v8-to-istanbul's `_parseIgnore`), not from the syntax tree as
istanbul does:

| hint | excludes |
| --- | --- |
| `/* c8 ignore next */` alone on its line | that line and exactly one more |
| `/* c8 ignore next 3 */` alone on its line | that line and three more |
| `x || /* c8 ignore next */ []` after code | that line only |
| `/* c8 ignore start */` ... `/* c8 ignore stop */` | everything between |

So a `next` before a multi-line `if (...) {` block excludes the `if` line, and the body it was
meant to hide is still counted. The checker finds every `next` alone on its line, works out its
target from the syntax tree, and reports it when the lines it excludes are not exactly that
target:

- the target is the outermost node starting on the first non-blank line below the hint: a
  statement, a class member, a `case` clause, an object property;
- a hint put at the end of a block, just above `} else {`, `} catch (...) {` or `} finally {`,
  marks that clause: the target is the clause's block;
- a `next <n>` passes when n is exactly the number of lines down to the target's last line;
- a hint followed by a comment line, or by nothing, ignores nothing and is reported, not fixed;
- a hint before an `if` that has an `else` is reported, not fixed: only the unlikely branch
  should be excluded, the one not expected to run in normal operation (a throw, an error log,
  invalid input), and that can be the `if` branch or the `else` branch. Put `start` before the
  `if` and `stop` as the last line of its block, or `start`/`stop` as the first and last lines
  inside the `else` block;
- a hint inside an existing `start` ... `stop` region is left alone.

`--fix` turns `next` into `start` (keeping any reason after it) and puts a `stop` on a new line
after the target, with the file's own line endings. It does not fix a target whose last line
continues with other code, or an else block closed by `} else {`: those are reported.

Two more spellings are converted to the c8 form, then held to the same rule: istanbul's
`ignore next` (c8 reads no istanbul hint), and a block hint spaced differently from what
v8-to-istanbul matches literally (`/*c8 ignore next*/`, `/** c8 ignore next */`, two spaces, or
`next  3`, which is read as a plain `next`).

## Usage

```sh
node tools/check-c8-ignore.mjs                    # report, exit 1 on a violation
node tools/check-c8-ignore.mjs --fix              # rewrite them
node tools/check-c8-ignore.mjs --package node-opcua-client
node tools/check-c8-ignore.mjs --scope source     # shipped source only
node tools/check-c8-ignore.mjs --scope tests      # test trees only
```

`--fix` converts a line comment to the block form, repairs `end` to `stop`, then wraps each
`next` too short for its statement, and repeats until nothing changes. It will not guess a
directive for a hint that has none: that one is reported and left alone.

## Why it uses the parser

`// c8 ignore` is distinctive enough for a regular expression, but a text substitution would
also rewrite it inside a string, inside a template literal, or in prose in a block comment -
and this repository documents the convention in its own tooling and in this file. The
TypeScript parser tells a comment from a string, which is the same reason `check-cjs-globals`
and `check-dirname` parse rather than match.

The raw scanner is not enough on its own: it cannot tell the `}` that closes a `${...}`
substitution from a brace, so the next backtick opens a template that swallows the rest of
the file. An earlier version scanned, missed every hint after the first substitution in a
file, and reported clean while 714 line-comment hints remained.

A one-off exception takes `// check-c8-ignore: ok - why` on the same line.

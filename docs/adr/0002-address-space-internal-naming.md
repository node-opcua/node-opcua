# ADR 0002: internal naming and companion modules in node-opcua-address-space

Status: accepted

## Context

`node-opcua-address-space` keeps its public surface in `api/` (published through
`dist/api/index.js`) and its implementation in `impl/`. The `*Impl` classes are exported
only under the `@internal` block of `api/index.ts`, with removal planned at 3.0.

Two conventions had drifted in `impl/`: snake_case module-level functions next to
camelCase ones, and large classes mixing several responsibilities.

## Decision

- **Identifiers are camelCase.** Module-level functions, local functions, variables.
  The snake_case stragglers were renamed (`apply_condition_refresh` ->
  `applyConditionRefresh`, ...). File names stay snake_case and follow the identifier
  (`add_dataItem_stuff.ts` -> `install_dataItem_optional_properties.ts`).
  - Names on the *public* surface keep a `@deprecated` alias under the old name
    (`encode_ArgumentList` -> `encodeArgumentList` + deprecated `encode_ArgumentList`).
  - Names on the `@internal` block (removed at 3.0) are renamed outright with no
    alias: `add_dataItem_stuff` -> `installDataItemOptionalProperties`, and the file
    with it. Verified first that no package in the monorepo and no sample imports
    them.
- **File names stay snake_case** (`ua_variable_impl.ts`, ...). That is the dominant
  convention across the monorepo; do not rename files to match identifier casing.
- **A `_`-prefixed method on an `*Impl` class is internal-by-convention.** Keep it for
  members that only the implementation uses; use TypeScript `private`/`#` for members
  that must not be reached from companion modules at all. New code uses `private`/`#`
  first.
- **Companion modules are the sanctioned way to split a class.** When a class grows a
  cohesive group of methods (browse/lookup, node creation, condition wiring,
  extension-object binding), move the group into a sibling module as `this:`-typed
  functions (`export function browseNode(this: BaseNodeImpl, ...)`) and leave one-line
  delegates in the class (`return browseNode.call(this, ...)`). Examples:
  `impl/browse_node.ts`, `impl/node_factory.ts`, `impl/condition_factory.ts`,
  `impl/base_node_private.ts`, `impl/ua_variable_impl_ext_obj.ts`.
  This avoids import cycles that a subclass-based split would create, and matches the
  existing `*_private.ts` pattern. The module header comment says what was moved and why.
- New lint rule candidates (`useNamingConvention`) are deliberately NOT enabled yet:
  the remaining `_`-prefixed methods would fail it. Enable it when the `@internal`
  block is cleaned up at 3.0.

## Consequences

- Mechanical renames only; no behavior change. Public API untouched.
- `git log -L` follows delegates, so history stays readable.

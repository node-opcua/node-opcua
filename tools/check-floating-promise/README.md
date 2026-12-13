# check-floating-promise

Reports a promise whose rejection nobody handles.

- **A**: a statement that is a `.then(...)` / `.finally(...)` chain with no `.catch(...)` and
  whose last `.then` does not take a second (rejection) argument.
- **B**: a statement that calls an `async` function, or one whose implementation (the declaration with a body) has `async` or is declared to return exactly `Promise<...>`,
  and does not await or return the result. The function is looked up in the same file only.
- **B-void**: the same as B, written with `void`. Reported under its own label; it fails the check too, because `void` does not handle a rejection.

Opt out on the line before the statement, with a reason:

```ts
// floating-promise-ok: the callback reports the error
doSomething();
```

An empty reason is an error. Run: `pnpm run check:floatingpromise`.

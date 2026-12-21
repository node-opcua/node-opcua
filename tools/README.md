# Node-OPCUA Tools

This directory contains development tools for the node-opcua monorepo.

## Available Tools

### scan-dependencies

A TypeScript tool to scan the monorepo for missing dependencies in package.json files. The tool intelligently ignores local imports (`./` and `../`), built-in Node.js modules, and `node:` protocol modules, normalizes package names (e.g., `node-opcua-crypto/web` → `node-opcua-crypto`), and automatically includes required type definitions (e.g., `@types/lodash` when `lodash` is used), focusing only on external package dependencies.

**Quick Start:**
```bash
# Build the tool
cd tools/scan-dependencies
npm install
npm run build

# Run from tools directory
cd ../..
node tools/scan-deps.mjs

# Or run directly
cd tools/scan-dependencies
npm run scan
```

**Usage:**
```bash
# Scan for missing dependencies (read-only)
node tools/scan-deps.mjs

# Scan and fix missing dependencies
node tools/scan-deps.mjs --fix

# Scan and remove extraneous dependencies
node tools/scan-deps.mjs --remove-extraneous

# Scan and fix both missing and extraneous dependencies
node tools/scan-deps.mjs --fix --remove-extraneous

# Verbose output
node tools/scan-deps.mjs --verbose
```

For more details, see [scan-dependencies/README.md](scan-dependencies/README.md).

### check-debug-log

Finds debug log calls that are not guarded by a debug flag. `make_debugLog()` tests the
flag *inside* the returned function, so arguments — template literals, chalk chains,
`.toString()` calls — are evaluated on every call even with debugging off.

```bash
# report; exits non-zero if anything is unguarded, so it works as a CI gate
node tools/check-debug-log.mjs

# list every site, or scope to one package
node tools/check-debug-log.mjs --verbose
node tools/check-debug-log.mjs --package node-opcua-server

# rewrite them into `if (doDebug) { ... }` blocks
node tools/check-debug-log.mjs --fix
```

For more details, see [check-debug-log/README.md](check-debug-log/README.md).

### check-mocharc

Keeps every package's mocha configuration on one shape that survives pnpm's layout:
spread `packages/.mocharc.js`, override only what differs, never write a relative path
into `require`.

```bash
pnpm run check:mocharc          # report, exit 1 if anything is off-pattern
pnpm run check:mocharc:fix      # rewrite to the canonical shape
```

For more details, see [check-mocharc/README.md](check-mocharc/README.md).

### Other Tools

Each has its own README with the reasoning behind the rule.

- `check-no-tla/`: module-scope `await`, which breaks `require(esm)` for CJS consumers
- `check-import-extension/`: relative specifiers must carry the extension ESM needs
- `check-import-cycles/`: circular imports that would throw under ESM
- `check-construction-cast/`: a class is published as itself, not through a constructor cast
- `check-engines/`: every published package declares the root's Node floor
- `check-dirname/`: shipped source reaches its own location through one anchor
- `check-cjs-globals/`: `require`/`module`/`exports` used as a value do not exist in an ES module
- `check-c8-ignore/`: a coverage ignore hint c8 does not read, so the line is counted anyway
- `check-floating-promise/`: a promise chain or an async call used as a statement, with no rejection handler
- `esm-convert/`: the mechanical half of converting a package to ESM (not a gate)
- `check-module-identity/`: a file must reach any one package by a single route
- `check-pack/`: declared entry points must actually be published, and every shipped dist file must have a source
- `check-published/`: every package version of the working tree is on the registry (the publish workflow's end state)
- `check-release-checkout/`: a release is versioned only from `master`, clean and in step with `origin/master`
- `check-build-graph/`: every publishable package is reachable in the build graph
- `check-package-shape/`: publint and attw on the published shape, ratcheted
- `check-test-types/`: ratchet on test-suite type-checking
- `check-test-ports/`: no hard-coded ports in tests
- `check-proto-pollution/`: a computed property key that could write `__proto__`/`constructor`/`prototype`
- `check-child-process/`: a child process run through a shell (`exec`, `execSync`, a `shell` option)
- `check-experimental/`: the experimental tag, EXPERIMENTAL.md and the start-up warnings name the same features
- `release-notes-gate/`: a release has notes, assembled from one fragment per change (changes/)
- `clean/`: Cleanup utilities
- `fix-tsconfigs/`: TypeScript configuration fixes

## Directory Structure

```
tools/
├── scan-dependencies/       # Dependency scanning tool
├── check-debug-log/         # Unguarded debug-log finder / fixer
├── check-mocharc/           # Mocha config shape checker / fixer
├── check-no-tla/            # Module-scope await finder
├── check-import-extension/  # Extension on relative specifiers
├── check-import-cycles/     # Cycles that would throw under ESM
├── check-construction-cast/ # Classes published through a constructor cast
├── check-engines/           # Published packages declare the root Node floor
├── check-dirname/           # One __dirname anchor per module
├── check-cjs-globals/       # No require/module/exports as a value in an ES module
├── check-c8-ignore/         # Coverage hints in the form c8 actually reads
├── check-floating-promise/  # Promises whose rejection nobody handles
├── esm-convert/             # CJS -> ESM, the automatable part
├── check-module-identity/   # One route per package
├── check-entry-points/      # types describes the module main loads
├── check-short-circuit-assertion/  # Assertions an optional chain can switch off
├── check-proto-pollution/   # __proto__/constructor/prototype as a computed key
├── check-pack/              # Declared entry points are published, dist files have a source
├── check-published/         # Every package version of the tree is on the registry
├── check-release-checkout/  # A release starts only from master, in step with the remote
├── check-build-graph/       # Publishable packages are actually built
├── check-package-shape/     # publint + attw on the published shape
├── check-test-types/        # Test-suite type-check ratchet
├── check-child-process/     # Child processes run through a shell
├── check-experimental/      # Experimental tag, EXPERIMENTAL.md and warnings agree
├── release-notes-gate/      # one note per change, assembled at release
├── clean/                   # Cleanup utilities
├── fix-tsconfigs/           # TypeScript config fixes
├── scan-deps.mjs            # Launcher for scan-dependencies
├── check-debug-log.mjs      # Launcher for check-debug-log
├── check-mocharc.mjs        # Launcher for check-mocharc
├── check-no-tla.mjs         # Launcher for check-no-tla
├── check-import-extension.mjs
├── check-import-cycles.mjs
├── check-construction-cast.mjs
├── check-engines.mjs
├── check-dirname.mjs
├── check-child-process.mjs
├── check-cjs-globals.mjs
├── check-c8-ignore.mjs
├── check-floating-promise.mjs
├── esm-convert.mjs
├── check-module-identity.mjs
├── check-entry-points.mjs
├── check-short-circuit-assertion.mjs
├── check-proto-pollution.mjs
├── check-build-graph.mjs
├── check-package-shape.mjs
└── README.md                # This file
``` 
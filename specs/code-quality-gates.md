# Code quality gates

The repository-wide checks that keep defects from accumulating: lint, the integration gate's test
coverage, import cycles and package side effects. Each gate is a ratchet: it records the current
state and fails when the state gets worse, so fixes stay fixed.

## Lint (`pnpm lint`, `.oxlintrc.json`)

- Every oxlint `correctness` rule is an **error**. The tree has no lint warnings; a new finding fails
  `pnpm lint` and the integration gate (`scripts/validate-integration.sh`, check `lint`).
- `no-unused-vars` is an error. A binding that is deliberately unused (a positional parameter kept for
  an interface, a rest-destructured property removed from a copy) starts with `_`.
- Two correctness rules are off, with the reason recorded in `.oxlintrc.json`:
  - `no-control-regex`: every match in the tree is deliberate control-character validation or ANSI/OSC
    terminal parsing, which is what the rule reports.
  - `unicorn/no-useless-spread`: the rule is not type-aware. It reports `for (const x of [...set])`
    snapshots taken before a loop mutates the collection, and spreads that turn a string or typed
    array into a plain array; its fix changes behaviour in both cases.
- `try … finally` blocks never `throw`/`return` from `finally` (`no-unsafe-finally`). Cleanup that can
  fail runs on both paths instead: on failure its error is dropped so the original failure is the one
  reported; on success its error is thrown after the `try`.
- `oxlint --fix` output is reviewed before commit. Its suggestion fixes are not type-aware (for
  example it rewrites `[...string.slice()]` to `string.slice()`), so only reviewed fixes land.

## Import cycles (`pnpm architecture:check`, rule `import-cycles`)

- For every workspace package source root (`packages/*/src`, `apps/orvlet-cli/packages/*/src`,
  `extensions/*/src`) the checker builds the graph of relative imports between the package's own files:
  value and type imports, re-exports, `import()` calls and `import("x").T` types. Test and declaration
  files are not counted; imports of other packages are not edges (each package is measured alone).
- It counts strongly connected groups of more than one file (or a file importing itself) and the files
  in them. These counts do not depend on traversal order, unlike counts of individual cycles.
- `scripts/architecture/import-cycle-baseline.json` records both counts per root. The check fails when a
  root has more files in cycles than recorded, or as many files in more groups. Splitting a group so
  that fewer files are in cycles passes. A new root starts at zero. After a reviewed reduction,
  `pnpm architecture:cycles:update` rewrites the baseline; it is never raised to admit a new cycle.
- Types shared by an implementation and the interface that names it live in a leaf module the
  implementation re-exports, for example `apps/orvlet-cli/packages/core/src/runtime/runtime-method-types.ts`
  (method results named by `AgentRuntimeInternal`), `bootstrap/src/orvlet-protocol-v4/commands/admission.ts`
  (admission facts read by command handlers) and `ui/src/settings/model-library/trainCall.ts`.

## Integration gate test coverage and open handles

- `scripts/validate-integration.sh` runs, besides the root, services and UI tests, every CLI package's own
  test files (`apps/orvlet-cli/packages/*/test/**/*.test.{ts,tsx,mjs}`) as the `cli-tests` check, after
  `cli-build` and `tui-build` built the package dist they import.
- A test file ends when its last test ends. A test that creates an owner with timers or handles
  (for example `BrowserGuestManager`, whose per-tab CDP idle release is a 60-second timer) releases it
  through the owner's real dispose method (`disposeAll`), not an optional call to a method that does
  not exist. Fixtures close servers, sockets, child processes and watchers they open.
- Open handles are found with a `node --test` preload that registers a root `after` hook, records the
  time, and on process exit writes how long the process lived after its last test and
  `process.getActiveResourcesInfo()` at that moment. A file that lives on for more than a few hundred
  milliseconds keeps a handle open and is fixed at its owner.

## Package side effects and subpath imports

- The workspace packages bundled into the desktop app declare `sideEffects` in their `package.json`, so
  esbuild (Main, Host, scheduler, preload) and Vite (renderer) drop a module none of whose exports is
  used. `false` for `@orvlet/shared`, `@orvlet/rpc`, `@orvlet/client`, `@orvlet/provider` and
  `@orvlet/provider-node`; the files that must run when imported are listed:
  - `@orvlet/services`: `src/terminal/terminalHost/terminalHostMain.ts` (imported only for its effect
    by the terminal host entry) and `src/extraction/hostExtractionWorker.ts` (a worker entry);
  - `@orvlet/server`: `src/entry-http.ts` and `src/entry-stdio.ts` (process entries);
  - `@orvlet/ui`: `**/*.css` (stylesheets imported for effect, such as `@orvlet/ui/styles.css`) and
    `src/**/*.worker.ts` (worker entries).
- Audit behind those lists: no package source has a bare `import "./x"` of its own modules except the
  ones listed; top-level statements that register into another module's state at import time were
  searched for (`register…(`, `install…(`, prototype patches, `globalThis`/`window` writes) and every
  one found lives in the module that owns the state it touches, so it is kept whenever that module is
  used. Source strings that look like scripts (`foreign-extension-vscode-shim*.ts`,
  `command-sandbox-spawn/guarded-writer.ts`, `node/pluginDatabase.ts`, `musicGenHelper.ts`) export
  text and have no effect of their own. A new module that must run for its effect is added to the list.
- The root `@orvlet/services` entry exposes browser-safe RPC descriptors and contracts. Its
  complete export graph must bundle for the browser without Node built-ins and initialize
  without a Node process global. Host implementations own filesystem and credential access
  and are available through `@orvlet/services/node` or existing Node-only subpaths. Registered
  service channels and persisted data keep their existing identifiers.
- The preload and scheduler sources import `@orvlet/shared` and `@orvlet/services` only through
  subpaths; the Host imports them through subpaths too, except `@orvlet/services/node`, the module
  that declares its composition entry (`createLocalServices`). `architecture-policy.yaml`
  `restrictedImports` enforces this for every file under `packages/desktop/src/{preload,scheduler,host}/**`
  (a `/**` path names every non-test source file under the folder), in value and type positions.
  Each name is imported from the subpath of the module that declares it; a module without one gets an
  explicit `exports` entry.

# First-release cleanup, measurement and optimization (ledger row 1618)

Before the first public release the packaged desktop app is measured, release-critical paths are
profiled and optimized without behavior loss, stale generated artifacts are removed, and unused
dependency declarations are dropped from the manifests. Unused **source** is removed only in the
post-ledger phase (every other ledger row terminal), in reviewed batches with reachability and
packaged-app proof; this document does not authorize bulk source deletion.

## Release metrics

A release metrics receipt records, for an app built from a named commit with the existing
packaging script (`pnpm bundle:desktop -- --os mac --arch arm64`, production identity):

- the total `.app` size and its breakdown: `Contents/Frameworks` (Electron), `app.asar` (and its
  largest groups: `out/renderer`, the Main, Host and scheduler entries with `out/shared-node`,
  `node_modules/<package>`),
  `app.asar.unpacked` (native modules), the Orvlet Engine, the bundled agent (`Resources/orvlet`),
  the opt-in SSH/Docker remote-workspace release (`Resources/remote-assets`), native helpers,
  licenses;
- the `.dmg` and `.zip` artifact sizes;
- the same breakdown for the installed `/Applications/Orvlet.app`, read only.

Startup, first-turn and memory come from `tests/fixtures/desktop-startup-metrics.row1618.mjs`,
run through the app lane. Each launch uses a disposable profile (isolated HOME, mock keychain, no
local-runtime detection; voice, computer use, Chrome browser use and the pet off) whose only model
is a scripted loopback server; no account or real model is used. Times come from the app's own
local startup timeline (`specs/standalone-desktop.md`, "Startup"), measured from process creation
(T0 = `process.getCreationTime()`): `mainStart`, `appReady`, `loadUrl`, `rendererStart`,
`firstContentfulPaint`, `servicePort`, `databaseReady`, `rootRestoreDone`, `liveShellRevealed`
(the live composer is shown). "Cold profile" is the first launch on an empty profile; "warm" is
the relaunch on the same profile. The OS file cache is not purged, so neither is a cold boot. The
first chat turn is timed from pressing send to the scripted model receiving the request (Local
Host and agent start) and to the reply being visible. Memory is read after a settle period from
`app.getAppMetrics()` (working set of Main, renderer, GPU and utility processes, the Local Host
included) plus the resident size of every other descendant process. When several builds are
compared, launches alternate between them inside each iteration so that load from other work on
the machine affects them alike; the receipt records the 1-minute load average of every launch.

CPU profiles of startup and of the first turn come from
`tests/fixtures/desktop-startup-profile.row1618.mjs`: V8's sampling profiler is attached before
the first statement of Main (`--inspect-brk`), of the main window's renderer (DevTools protocol
auto-attach that waits for the debugger) and of the window's Local Host (`ORVLET_DEBUG`). The
profiler slows every process, so these profiles rank costs; they are not startup times.

## Final Mac archive integrity

The Mac packaging hook records the SHA-256 of the final `app.asar` header in
`ElectronAsarIntegrity` after pruning, source-map cleanup and document-type registration.
It preserves the other archive entries and fails packaging on a missing or malformed header,
missing integrity metadata, or a mismatched read-back. Recheck the header and application
metadata after signing and embedding extensions. This check never edits a signed bundle.
Verify the signed app and its disk-image copy independently with `@electron/asar`.
The signing and Electron fuse policies remain unchanged.

## Packaged node_modules

Main, the Local Host, the scheduler, workers and preloads are tsup bundles that load only their
externals from `node_modules`; the renderer is a Vite bundle that resolves only relative URLs.
Electron Builder nevertheless copies the production dependency graph of every workspace package
the desktop depends on (the UI's chart, diagram, PDF, Office-preview and icon libraries among
them) into `app.asar`. After the declared runtime modules are materialized (`afterPack`), the
staged archive is pruned before it is repacked (`packages/desktop/scripts/asar-runtime-package-prune.mjs`):

- A top-level `node_modules` package is **kept** when it is in the dependency closure
  (`dependencies`, `optionalDependencies`, `peerDependencies`, resolved with Node's lookup order,
  nested copies included) of: the desktop package's own non-workspace dependencies; the declared
  runtime modules (`REQUIRED_ASAR_RUNTIME_MODULES` and the `bundle.mjs` checks); and every package
  whose name a staged `out/**` script outside `out/renderer` actually loads via module syntax
  (`require("name")`, `__require("name")`, `require.resolve("name")`, `import("name")`,
  `from "name"`, `import "name"`, or a template literal inside `require`/`require.resolve`/`import`
  such as `` import(`name-${…}`) ``), or that any staged script names after `node_modules/`.
  Ordinary quoted strings that are not module specifiers (for example `"mermaid"`, `"katex"`,
  `"motion"`, or `"ai"` as UI labels or content types) are not treated as module loads and are
  pruned.
- The shared Node ESM build keeps one copy of common code in `out/shared-node` and retains the
  existing Main, Host, scheduler and worker entry paths.
- The post-materialization pass prunes non-runtime package files while preserving package
  manifests, licenses and notices.
- The external inference SDK, remote release and optional resource packs are opt-in. The remote
  release stages a shared agent and notices at the release level and retains the supported platform
  binaries. The desktop ships the signed first-party search helper and the pinned ripgrep
  shell tool with its native notices. The retired WASM module stays out of the app.
- The native Engine release link dead-strips unused code. Staged binaries are stripped of
  non-global symbols, with exported inference SDK symbols retained when that product is staged.
- The size audit checks macOS disk images and ZIPs against a 180 MiB default ceiling.

- Every other top-level package is removed from the archive. Its code is still shipped where it is
  used, inside the renderer bundle, so third-party notices are unchanged.
- `ORVLET_KEEP_UNREFERENCED_ASAR_PACKAGES=1` keeps otherwise unused whole packages for diagnosis.
  The file-level prune still runs. Release builds leave the diagnostic option unset.
- The build log lists how many packages were removed and their size. The existing packaged-app
  checks (`bundle.mjs` runtime-module verification, the native-resource policy and the packaged
  smoke test) run on the pruned archive.
- The prune runs in `afterPack` (`injectHoistedRuntimeModulesIntoAsar` in
  `packages/desktop/electron-builder.config.js`), right after the declared runtime modules are
  materialized into the extracted archive and before it is repacked. The kept set is seeded with the
  desktop's own non-workspace dependencies and `REQUIRED_ASAR_RUNTIME_MODULES`; afterwards the step
  fails the build if any of those seeds is missing from the staging folder. Until 2026-10-24 the
  prune module existed but was not called, so `app.asar` still carried the renderer-only libraries
  Vite had already bundled (for example `echarts`, `pdfjs-dist`, `lucide-react`, `shiki` and
  `@shikijs/*`, `recharts`, `es-toolkit`, `@lexical/react`).

See [Slim macOS desktop packaging](./macos-slim-packaging.md) for the flags and release layout.

`@lmstudio/sdk` loads `zod` 3 from the copy in its own `node_modules`. `zod-to-json-schema`
loads `zod/v3` from the peer copy beside that package. The workspace root also installs `zod` 4.
The packaged app keeps each of those copies next to the package that resolves it. One top-level
`zod` is the wrong package for the SDK, and leaving the nested copy out makes the installed app
throw `ERR_MODULE_NOT_FOUND` for `zod` before it opens a window. The runtime-module closure follows
an installed `peerDependencies` entry and places that copy beside its parent when it is not the
seeded top-level package. A missing peer stays optional and does not fail packaging.

Acceptance: the pruned app starts on a clean profile, restores a workspace after a relaunch,
completes a chat turn through the bundled agent, and every bare module specifier that the runtime
bundles load resolves inside the pruned archive. The installed app opens a window without a
main-process `zod` module error.

## Dependency manifests

A dependency that knip reports as unused is removed from a manifest only when its name has no
reference in that package's source, scripts, configuration, build or packaging steps, it is not a
peer dependency or tool binary another package's scripts rely on, and (with the hoisted
`node-linker`) no undeclared import elsewhere depends on it being installed. Packaging-critical
declarations stay even when knip cannot see their use: the desktop's runtime externals and
native/platform packages (`node-pty`, `@lydell/node-pty-*`, `ssh2`, `safer-buffer`, `node-forge`,
`undici`, `yaml`, `yazl`, `@ast-grep/napi`), the co-editing bundle inputs (`yjs`, `lib0`,
`y-protocols`), the server's tsup externals and remote-build platform packages, Tree-sitter grammar
packages resolved by name, plugins and peers named only in configuration
(`@release-it/conventional-changelog`, `tailwindcss`, `@electron/rebuild`), and workspace edges that
order builds. Each removal or keep decision is recorded in the row's receipt.

## Generated artifacts

Generated output is not tracked unless a build or test reads the tracked copy. The dependency
diagram is generated on demand (`specs/architecture-governance.md`).

## Sequencing gate refresh (2026-11-10)

The post-ledger source-removal phase starts only when every other ledger
row is terminal (Have, Out of scope, or an explicit owner decision). At
this refresh the ledger still carries Partial and Blocked-on-owner rows,
so no unused-source removal batch is authorized yet; the refresh records
current knip counts, the prune/startup unit suites, and the installed
app's size, and leaves removal to the final pass.

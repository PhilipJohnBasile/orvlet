# Cross-editor executable translation (row 1611)

## Status of this slice

Row 1610 shipped declarative translation (`specs/cross-editor-compatibility.md`): VS Code/Cursor,
JetBrains `.icls` and Nova CSS themes, VS Code snippets → clips, keybindings → shortcut bindings,
manifest inspection for all three ecosystems, and the bundled starter catalog. Translation itself
still runs no foreign code: every executable piece an import finds (`main`, `browser`,
`activationEvents`, debuggers, task providers, JetBrains JVM code, Nova JavaScript) is reported,
never converted or emulated.

Row 1611 ships three things:

1. The capability matrix and pure planner (below) that classify every executable piece.
2. **Class 1**, a generated Orvlet extension skeleton: new Orvlet-format source, no foreign code.
3. **Class 2**, the owner's 2026-10-20 decision: third-party **VS Code extension JavaScript runs
   for real, inside an OS-level sandbox on macOS**, through a small named `vscode` API subset
   served over stdio JSON-RPC by the Local Host. It is installed, license-consented, enabled and
   run only by explicit user actions.

## Why running foreign code needed an owner decision

1. **Orvlet's own extension context is not a security boundary.** Orvlet's extensions run in a
   `node:vm` context that `specs/extensions.md` documents as _not_ a boundary: "an enabled
   extension is code the user chose to run, with the user's rights". Marketplace code from another
   editor's ecosystem must not run under that contract; it needs a real OS boundary.
2. **API compatibility is a product claim.** Row 1611's criterion says "Do not claim native
   VS Code, JetBrains or Nova API compatibility." Each API surface is a promise with its own
   approval, network and tool-permission semantics.
3. **Approvals must be at least as strong as for Orvlet extensions**: explicit install, license
   consent, enablement pinned to a hash, folder trust, and no silent network or file access.

## Decision (2026-10-20, owner)

The owner decided that real sandboxed execution of foreign extension code is wanted, not only
skeletons. This replaces the earlier conservative "no foreign code runs at all" answer.

- **(a) Class.** Exactly one ecosystem and one shape: **VS Code extension JavaScript** (`main`,
  CommonJS, run by Orvlet's own Node runtime) whose behavior is **commands acting on one text
  document**. The supported API subset is listed in "Class 2". JetBrains JVM code, Nova JavaScript,
  `browser`-only web extensions, debuggers, task providers, terminal profiles, language features
  and webviews stay `blocked-owner-decision`. Class 1 (skeletons) and owner bridges are unchanged.
- **(b) Boundary.** A separate process per command run, launched as
  `/usr/bin/sandbox-exec -p <deny-by-default profile> <Orvlet's Node runtime> --permission … host.cjs`.
  The Seatbelt profile is the security boundary: no network of any kind, no process creation, no
  Mach lookups, no IPC, no signals to other processes, file reads limited to the runtime, the
  installed package, the extension's private storage folder and explicitly granted paths, and
  writes limited to the private storage folder. Node's permission model (`--permission`,
  `--allow-fs-read`, `--allow-fs-write`, no child-process, worker, addon or WASI grants) is a
  second, weaker layer; it is not relied on. The `vscode` shim is a convenience API, not a
  boundary: every effect it requests is validated by the Local Host. On a system without
  `sandbox-exec` (Linux, or a macOS without it) class 2 refuses to run — it never falls back to an
  unsandboxed process.
- **(c) Wording.** The interface says "VS Code extension (sandboxed)", "runs in Orvlet's OS
  sandbox" and "supported API subset". It never says "VS Code compatible", "runs your VS Code
  extensions" or "extension host".
- **Licenses.** The registry's declared license and the package's own license file are shown
  verbatim before install; installing requires the user to accept that exact license text (or,
  when none is stated, to accept that no license is stated). Packages are stored only locally for
  the user who installed them and are never redistributed, uploaded or re-published.

## Class 1: generated Orvlet extension skeleton (shipped)

`@orvlet/shared/cross-editor-skeleton` (`generateOrvletExtensionSkeleton(kind, text)`), pure:

- Reads the manifest the user picked as data: VS Code/Cursor `contributes.commands`
  (`command`, `title`, `category`), JetBrains `<action id text>` (comments ignored; the action
  `class` is never referenced) and Nova `commands` (object-of-arrays or array form).
- One Orvlet slash command per declared id: the name is the id lowercased with every character
  outside `[a-z0-9_-]` collapsed to `-`, at most 48 characters; a collision gets `-2`, `-3`, …;
  a duplicate id or an id with no usable name is listed as not generated, never dropped. At
  most 100 commands; the rest are listed. The description is the declared title (with its
  category), else the id; a `%key%` localization placeholder is noted and replaced by the id
  (translation files are not read).
- The source registers each command with a handler that throws
  `Not implemented: write this handler (generated from <id>).`, so `/name` reports
  "/name failed: Not implemented…" until the user writes it. Every value from the manifest enters
  the source only as `JSON.stringify` string data or in one-line comments stripped of control
  and line-separator characters, so a hostile title or id cannot inject code. The file imports
  and requires nothing.
- Header: generator, source label/version/publisher/ecosystem, declared license, the statement
  that it contains no code from that extension and that nothing ran, and the command mapping.
- The extension name is the manifest `name` (VS Code), `<id>` (JetBrains) or `identifier` (Nova)
  under the same name rule, else `translated-extension`; the file is `<name>.ts`.
- **Surface.** For every manifest kind the import panel's report gains **Code and commands**:
  one row per executable piece from `planExecutableTranslation` with its disposition (existing
  owner / Orvlet extension skeleton / not run), detail and owner. When a skeleton exists, the
  panel lists the command mapping and skipped ids; **Review skeleton source** shows the exact
  file; only then **Save as…** (the platform Save dialog via `IPlatformService.saveFile`, a
  location the user chooses) and **Copy** appear. Nothing is written, enabled or run before
  that click, and saving enables nothing. The panel states where it loads: off in a project's
  `.orvlet/extensions/` until enabled, loaded by default in `~/.orvlet/extensions/` like any
  user extension.

Planner consequences: `commands` and JetBrains `actions` are `generate-orvlet-skeleton` with the
single approval `enable-extension`; JetBrains platform `extensions` (extension points) have no
owner and are `blocked-owner-decision`. Everything else in the matrix is unchanged.


## Class 2: sandboxed VS Code extension commands (shipped, macOS)

### Ownership

- **Local Host** (`packages/services/src/foreign-extensions/`) owns installed packages, the
  install records, enablement, staging of reviewed packages and every sandbox process. One
  window's Local Host owns its own runs; there is no shared daemon and no long-lived extension
  process.
- **Pure rules** (`@orvlet/shared/foreign-extension-sandbox`): manifest analysis, the Seatbelt
  profile, the Node permission flags, the JSON-RPC message schemas, text-edit application and the
  package tree hash input. **Shim source** (`@orvlet/shared/foreign-extension-vscode-shim`): the
  CommonJS program that runs inside the sandbox.
- **UI** (Settings → Extensions → **VS Code extensions (sandboxed)**) calls the plugin management
  service (`IPluginManagementService`, optional methods) and never touches files or processes.

### Storage

Under `<Orvlet data root>/foreign-extensions/v1/`:

- `installed.json` — one record per installed extension: `id` (`publisher.name`), `version`,
  `source` (`open-vsx` with namespace/name, or `file` with the file name), `packageSha256` (the
  `.vsix` bytes), `treeSha256` (the extracted `extension/` tree), the declared license and the
  license file text the user accepted, `licenseAcceptedAt`, `installedAt`, the analyzed command
  list, and `enabledTreeSha256` (absent = off). Written atomically (mode 0600).
- `packages/<id>@<version>-<sha12>/` — the package's `extension/` folder only, extracted with the
  MCP bundle ZIP reader's rules (no symlinks, no `..`, no absolute paths, size and entry limits),
  files made read-only. Nothing outside `extension/` is extracted.
- `storage/<id>/` — the extension's only writable folder (also its `HOME` and `TMPDIR`).
- `runtime/vscode-shim-<sha12>.cjs` — the shim, written by the Local Host before a run and checked
  against its expected SHA-256.

### Install (explicit, consented)

1. **Review.** Either an explicit Open VSX search (any category, one request to
   `open-vsx.org/api/-/search`) and **Review** of one listing (detail lookup, package download from
   the allowed registry hosts, bounded at 20 MiB, and the registry's published `.sha256`, which
   must match), or **Review a .vsix file…** (the platform Open dialog, a file the user picks). The
   package is parsed in memory; nothing is written. The review shows identity, version,
   publisher verification as the registry states it, the declared license, the package's license
   file text (`LICENSE`, `LICENSE.md`, `LICENSE.txt`, case-insensitive), the declared commands,
   `engines.vscode`, and the support analysis (below). Offline mode refuses the Open VSX steps.
2. **Consent and install.** **Install** is enabled only after the user ticks "I accept this
   license" for the license shown. The install call carries the staging id and the accepted
   license text; the Local Host refuses if they do not match the staged package, if the staging
   entry expired (10 minutes) or if the analysis says unsupported. The package is extracted, the
   tree hash computed and the record written **off**.
3. **Enable (pinned to hash).** **Enable** sends the tree hash the user saw; the Local Host
   recomputes it and refuses a mismatch. Before every run the tree is hashed again; if it changed,
   the extension is turned off and the run is refused ("changed since you enabled it"). Disable
   and Remove are always available; Remove deletes the package and its storage folder.

### Support analysis (fail closed)

`analyzeForeignExtensionManifest(packageJson)`: supported only when `main` is a relative path
inside the package, `contributes.commands` declares at least one command, and
`extensionDependencies` / `extensionPack` are empty (Orvlet installs nothing implicitly).
Activation events are listed but do not trigger anything: activation happens only when the user
runs a command. Other contributions (keybindings, menus, views, languages, grammars, …) are listed
as "not used". Configuration defaults come only from `contributes.configuration` properties.

### Running a command (event order)

1. The user picks an installed, enabled extension, one of its declared commands and a file in the
   active workspace (relative path), and presses **Run in sandbox**.
2. The Local Host checks, in order: the workspace folder is trusted (folder trust,
   `specs/tool-approvals.md`, using `workspaceIdentity?.trim() || workspacePath`); the file
   resolves (real path) inside the workspace, is a regular file of at most 2 MiB and valid UTF-8;
   the extension is enabled and its tree hash still matches; the command is declared; and
   `sandbox-exec` exists. Any failure refuses the run before a process starts.
3. The Local Host reads the file and launches one sandboxed process (`detached`, its own process
   group) with a minimal environment (`ELECTRON_RUN_AS_NODE=1` when the runtime is Electron,
   `HOME`/`TMPDIR` in the private storage, `PATH=/usr/bin:/bin`, `LANG`), so no Orvlet or provider
   secret is inherited. The document text travels over stdin; **the workspace is not readable by
   the sandbox** (no granted paths for this flow).
4. JSON-RPC 2.0, one JSON object per line, both directions validated with zod:
   `initialize` (extension id, package path, main, configuration snapshot) → the shim loads the
   package with `require("vscode")` mapped to the shim, calls `activate(context)` and answers
   with the commands it registered; then `executeCommand` (command, document text, language id,
   file name, selections) → the shim runs the handler, awaits it and answers with the edit
   batches (each `TextEditor.edit` / `WorkspaceEdit` on the active document), the final
   selections and the SHA-256 of the text it ended with. Notifications from the sandbox:
   `window/showMessage`, `output/append`, `statusBar/update`, `console/log`, `api/unsupported`.
5. Activation times out after 10 s and the command after 15 s; output is capped (stdout of
   512 KiB plus twice the 2 MiB document limit, 200 notifications; beyond it the run is
   stopped). Whatever happens, the process group is killed (SIGKILL) when the run ends. Each
   request has its own id; a response to an unknown or already answered id is ignored, and the
   result carries a fresh run id.
6. The Local Host applies the edit batches itself to its own copy of the original text (ranges
   validated; overlapping edits refused) and compares with the sandbox's final hash; a mismatch
   is reported as an error and no result text is offered.
7. The UI shows the messages, output channel text, status bar items, unsupported-API notes and a
   before/after preview. **Nothing is written** until the user presses **Write to file**, which
   sends the expected SHA-256 of the original text; the Local Host refuses if the file changed
   since the run (stale-run defense) and otherwise writes atomically.

The model never gets these commands as tools in this slice; runs are user-initiated only.

### Supported `vscode` API subset

- `commands.registerCommand`, `registerTextEditorCommand`, `executeCommand` (the extension's own
  commands only; built-in VS Code commands reject with "not available"), `getCommands`.
- `window.activeTextEditor`/`visibleTextEditors` (the one document of the run),
  `showInformationMessage`/`showWarningMessage`/`showErrorMessage` (resolve `undefined`; shown in
  the result), `showQuickPick`/`showInputBox` (resolve `undefined`, i.e. cancelled, with a note),
  `createOutputChannel`, `createStatusBarItem`, `setStatusBarMessage`, `withProgress`, and the
  `onDidChange…` events (never fire).
- `TextEditor`: `document`, `selection(s)` (get/set), `edit(builder)` (`replace`, `insert`,
  `delete`, `setEndOfLine` refused), `revealRange` (no-op), `options`.
- `TextDocument`: `uri`, `fileName`, `languageId`, `version`, `lineCount`, `eol`, `getText`,
  `lineAt`, `offsetAt`, `positionAt`, `getWordRangeAtPosition`, `validateRange`,
  `validatePosition`, `save` (resolves `false`).
- `workspace.getConfiguration(section)` (`get`, `has`, `inspect`; `update` rejects),
  `workspace.applyEdit` (active document only), `textDocuments`, `onDidChangeConfiguration`.
- Classes and enums: `Position`, `Range`, `Selection`, `TextEdit`, `WorkspaceEdit`, `Disposable`,
  `EventEmitter`, `Uri` (`file`, `parse`), `CancellationTokenSource`, `StatusBarAlignment`,
  `EndOfLine`, `ConfigurationTarget`, `ViewColumn`, `TextEditorRevealType`.
- `ExtensionContext`: `subscriptions`, `extensionPath`, `extensionUri`, `globalStorageUri`/
  `storageUri` (the private storage folder), in-memory `globalState`/`workspaceState`.
- Any other `vscode.*` namespace member throws "`vscode.<name>` is not available in Orvlet's
  sandboxed VS Code API subset" and is reported as `api/unsupported`.

### Boundary proof (adversarial)

`tests/foreign-extension-sandbox.row1611.test.ts` runs a canary extension through the real
launcher on macOS. In the full configuration and again with Node's permission flags removed (so
only Seatbelt stands), the canary's attempts are refused **by the OS** (`EPERM` / connection
failure): TCP to a loopback listener the test owns (which must see no connection) and to a public
address, DNS lookup, `fetch`, UDP, a Unix-domain socket; reading a planted secret outside its
folders and listing `~/.ssh`; spawning `/bin/sh` and `/usr/bin/id`; writing outside its storage and
into its own package; signalling the Local Host. Writing inside its storage folder succeeds
(positive control), and the same probe run without the sandbox succeeds at the planted-secret
read, the loopback connection, the spawn and the outside write (negative control, proving the
probe is real). The environment the canary sees carries no inherited secret.

## Planner and matrix

Pure code in `@orvlet/shared/cross-editor-executable`
(`packages/shared/src/cross-editor-executable.ts`), beside the row 1610 translators. It reads a
`CrossEditorExtensionReport` produced by the existing inspectors
(`inspectVsCodeExtensionManifest`, `inspectJetBrainsPluginXml`, `inspectNovaExtensionManifest`)
and produces an executable-translation **plan**. It executes, fetches, resolves and writes
nothing.

- `CROSS_EDITOR_EXECUTABLE_MATRIX`: one row per executable piece kind the inspectors can report,
  with its disposition, the existing Orvlet owner it would use (if any) and the approvals it
  would require. Dispositions:
  - `bridge-existing-owner` — no foreign code runs; the capability already has an Orvlet owner
    the user configures explicitly (MCP servers via the MCP Registry draft and `.mcpb` review,
    `specs/plugin-sources.md`; language servers via Orvlet's own LSP configuration). The plan
    names the owner; translation itself configures nothing.
  - `generate-orvlet-skeleton` — class 1: _new_ Orvlet-format extension source (command
    registrations with unimplemented handlers) for the user to review, fill in and enable under
    `specs/extensions.md`.
  - `blocked-owner-decision` — executable code (`main`, `browser`, `activationEvents`,
    debuggers, task providers, terminal profiles, JetBrains `pluginCode`, Nova scripts) found by
    an import. The import never runs them. For a VS Code `main`, the detail names class 2: the
    package itself (not the manifest) can be installed and run in the OS sandbox from Settings →
    Extensions → VS Code extensions (sandboxed).
  - `not-executable` — declarative pieces the row 1610 translators or reports already own; the
    planner passes them through so nothing is dropped silently.
- `planExecutableTranslation(report)`: one plan entry per inspected piece, in report order, each
  with `kind`, `disposition`, `owner` (when one exists), `requiredApprovals` (drawn only from
  `install`, `enable-extension`, `network`, `tool-calls`, `owner-security-decision`) and a
  human-readable `detail`. An inspector `error` yields an empty plan with the error preserved.
  Unrecognized piece kinds are `blocked-owner-decision`, never dropped and never defaulted to a
  runnable disposition (fail closed).
- `CROSS_EDITOR_EXECUTABLE_TRANSLATION_ENABLED = false` and
  `assertExecutableTranslationEnabled()`, which always throws: translation never converts or
  runs foreign code, and no setting, environment variable or flag changes that. Class 2 is not
  translation; its only entry point is the Local Host's sandboxed runner, guarded by
  `assertSandboxedForeignExecutionAvailable()` (macOS with `/usr/bin/sandbox-exec`, never an
  unsandboxed fallback).

## Capability matrix (summary of the code table)

| Piece (inspector `kind`)                                                  | Disposition                        | Existing owner / note                                           | Approvals a future slice would need                            |
| ------------------------------------------------------------------------- | ---------------------------------- | --------------------------------------------------------------- | -------------------------------------------------------------- |
| `main` (VS Code desktop or `browser` entry; Nova), JetBrains `pluginCode` | blocked-owner-decision             | Not run by an import; VS Code packages: class 2 OS sandbox      | owner-security-decision, install, enable-extension, tool-calls |
| `activationEvents`                                                        | blocked-owner-decision             | Meaningless without running `main`                              | owner-security-decision                                        |
| `commands`, JetBrains `actions` (handlers)                                | generate-orvlet-skeleton (class 1) | New Orvlet extension file; foreign handlers never copied or run | enable-extension                                               |
| JetBrains `extensions` (platform extension points)                        | blocked-owner-decision             | No Orvlet owner                                                 | owner-security-decision                                        |
| `debuggers`                                                               | blocked-owner-decision             | Debug adapters are separate executables                         | owner-security-decision, install, tool-calls                   |
| `taskDefinitions`                                                         | blocked-owner-decision             | Task providers are `main` code                                  | owner-security-decision, tool-calls                            |
| `terminal` profiles                                                       | blocked-owner-decision             | Would launch extension-chosen programs                          | owner-security-decision, tool-calls                            |
| `mcpServerDefinitionProviders`                                            | bridge-existing-owner              | MCP Registry draft / `.mcpb` review; user configures the server | install, network, tool-calls (existing MCP approvals)          |
| Everything else inspected                                                 | not-executable                     | Row 1610 translators/reports                                    | — (row 1610 rules)                                             |


## Acceptance

1. For theme-only and code-bearing packages of all three ecosystems, the plan lists every
   inspected piece exactly once, in order; executable pieces from an import are never assigned a
   runnable disposition, and unknown kinds fail closed to `blocked-owner-decision`.
2. `assertExecutableTranslationEnabled()` throws, and the translation constant is `false`: no
   import converts or runs foreign code. Class 2 has its own gate,
   `assertSandboxedForeignExecutionAvailable(platform, sandboxExecExists)`, which throws off macOS
   or without `sandbox-exec`.
3. Class 1: the skeleton contains no foreign code or entry-point reference, imports nothing,
   cannot be injected by hostile ids/titles, preserves or states the license honestly, lists
   every skipped id, and is shown for review before **Save as…** appears; saving goes only
   through the user's Save dialog.
4. Under the real extension loader a saved skeleton is off in an untrusted folder, still off
   in a trusted folder until enabled by hash, then registers its commands, each failing with
   "Not implemented"; editing the file turns it off again; the foreign entry point never runs.
5. Class 2: install refuses without license consent or with a mismatched staging id; a new
   install is off; enabling refuses a wrong hash; a changed package turns itself off and refuses
   to run; an untrusted folder, a file outside the workspace and an undeclared command are refused
   before any process starts; a real MIT VS Code extension's command edits a document through the
   subset; the result is written only by **Write to file** and refused when the file changed.
   The adversarial canary is contained by the OS sandbox as described above.
6. Tests: `packages/ui/test/crossEditorExecutableRow1611.test.ts`,
   `packages/ui/test/crossEditorSkeletonRow1611.test.tsx`,
   `apps/orvlet-cli/packages/bootstrap/test/cross-editor-skeleton-row1611.test.ts`,
   `tests/foreign-extension-sandbox.row1611.test.ts` (profile, protocol, edits, store, canary,
   real runs on macOS), `packages/ui/test/foreignExtensionsSectionRow1611.test.tsx` (review,
   consent, enable, run, write). Real app: `tests/fixtures/cross-editor-real-app.row1611-1612.mjs`
   and `tests/fixtures/foreign-extension-real-app.row1611.mjs`.

## Honest remainder

- Only the subset above exists. Language features, diagnostics, webviews, tree views, terminals,
  tasks, debuggers, file system and workspace search APIs, `browser` web extensions, native
  addons and extension dependencies are not available; an extension that needs them fails with a
  named "not available" error. Interactive pickers (`showQuickPick`, `showInputBox`) resolve as
  cancelled.
- Each command run is a fresh process; extension state does not persist between runs except in
  its private storage folder.
- Class 2 is macOS-only (Seatbelt). On Linux it is refused; a bubblewrap boundary would be a new
  slice.
- The agent cannot call these commands; runs are only user-initiated in Settings.
- JetBrains JVM code and Nova JavaScript stay `blocked-owner-decision`.

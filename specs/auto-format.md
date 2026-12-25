# Format after edits

## Goal

When the user turns it on for a project, the agent runs the project's own formatter on a file right
after `Edit` or `Write` changed it, so the file matches the project's style without an extra step.
Orvlet only uses a formatter the project already configured and whose program is already on this
computer. It never downloads, installs or updates a formatter.

Design ideas (a table of formatters keyed by extension and gated on their config file) follow
OpenCode's `format/formatter.ts` (MIT); no code was copied from it.

## Setting

- **Format files after the agent edits them** is off by default and set per project. It is stored
  in the user-level file `~/.orvlet/cli/auto-format.json` on the machine where the agent runs (for
  a remote workspace, the remote host):
  `{ "version": 1, "projects": { "<project identity>": { "enabled": true } } }`. The format is
  defined once, with runtime validation, in `packages/shared/src/auto-format.ts`.
- The same file carries the second per-project flag `securityGuidance` of
  `specs/live-security-guidance.md`: `{ "enabled": true, "securityGuidance": true }`, either may be
  absent, and a project with neither flag on is removed. Changing one flag keeps the other.
- The project key is the project identity `workspaceIdentity?.trim() || workspacePath`. A path
  alone never matches a remote identity; a worktree task has its own identity.
- A repository cannot turn it on: formatters and their configuration files (`prettier.config.js`,
  `biome.json` plugins) run project code, so the choice is the user's, outside the repository.
- The Host reads and writes the file through `ISystemService.getAutoFormatSettings` /
  `setAutoFormatSettings` (workspace-scoped, so a remote workspace writes the remote host's file).
  Writes are atomic (temporary file + rename). An invalid file is reported in Settings and treated
  as "off"; it is never overwritten silently.
- The agent re-reads the file asynchronously (keyed by modification time and size) before each
  formatting decision, so a change applies to the next edit without a restart.
- Interface: Settings → Command sandbox shows a **Format after edits** card for the active project
  with the switch, the sentence "Runs the project's own formatter (Prettier, Biome, Ruff, Black,
  gofmt, rustfmt, swift-format, clang-format) after the agent changes a file. Only formatters that
  are already configured in the project and installed on this computer are used." and, when the
  file is invalid, its error. With no project open the card says "Open a project to choose."

## Detection

After a successful `Edit` or `Write` of a file inside the workspace, when the setting is on, the
first matching row wins. Configuration files are looked up from the file's folder up to the
workspace root (never above it). Programs are looked up only in the listed places; nothing is
installed and no package manager is run.

| Formatter | Extensions | Needs (configuration) | Program | Command |
| --- | --- | --- | --- | --- |
| Biome | `.js .jsx .ts .tsx .mjs .cjs .mts .cts .json .jsonc .css .graphql` | `biome.json` or `biome.jsonc` | `node_modules/.bin/biome` (file folder up to the root) | `biome format --write <file>` |
| Prettier | `.js .jsx .ts .tsx .mjs .cjs .mts .cts .json .jsonc .json5 .css .scss .less .html .vue .svelte .md .mdx .yaml .yml .graphql .gql .hbs` | `.prettierrc`, `.prettierrc.{json,json5,yaml,yml,toml,js,cjs,mjs,ts,cts,mts}`, `prettier.config.{js,cjs,mjs,ts,cts,mts}`, or a `"prettier"` key in `package.json` | `node_modules/.bin/prettier` (file folder up to the root) | `prettier --write <file>` |
| Ruff | `.py .pyi` | `ruff.toml`, `.ruff.toml`, or `[tool.ruff` in `pyproject.toml` | `.venv/bin/ruff` or `venv/bin/ruff` in the root, else `ruff` on the search path | `ruff format <file>` |
| Black | `.py .pyi` | `[tool.black` in `pyproject.toml` | `.venv/bin/black` or `venv/bin/black` in the root, else `black` on the search path | `black -q <file>` |
| gofmt | `.go` | `go.mod` | `gofmt` on the search path | `gofmt -w <file>` |
| rustfmt | `.rs` | `rustfmt.toml`, `.rustfmt.toml` or `Cargo.toml` | `rustfmt` on the search path | `rustfmt [--edition <Cargo.toml edition>] <file>` |
| swift-format | `.swift` | `.swift-format` | `swift-format` on the search path | `swift-format format --in-place <file>` |
| clang-format | `.c .h .cc .cpp .cxx .hpp .hh .m .mm` | `.clang-format` or `_clang-format` | `clang-format` on the search path | `clang-format -i --style=file <file>` |

- The search path is the runtime's `PATH` plus `/opt/homebrew/bin`, `/usr/local/bin`,
  `~/.cargo/bin` and `~/go/bin` (GUI launches often have a short `PATH`), as for language servers.
- Detection only checks that files exist and that the program is an executable file. Results are
  cached per workspace for 30 seconds.
- Files outside the workspace, files larger than 2 MiB and files the edit did not change are never
  formatted.

## Running

- The formatter runs through the execution port like a Bash command, with the workspace root as
  its working folder, inside the command sandbox of the project (`specs/command-sandbox.md`) when
  one is enforced; a sandbox that denies the write is reported as a failure. It never asks for
  approval: turning the setting on is the approval, and it can only rewrite the file the agent just
  edited (in a sandboxed mode it cannot write elsewhere either).
- Timeout: 10 seconds, then the formatter's process group is stopped. Output is capped at 8 KiB.
- After a successful run the file is read again. When its content changed, the read-file state of
  the session is updated to the formatted content and revision, so the next `Edit` or `Write` is
  not refused as stale.

## Result

The edit's output object, display and approvals are unchanged; the model-visible text of the tool
result gains one line:

- changed: `Formatted with Prettier. The file changed; read it before editing the same lines again.`
- unchanged: `Prettier found nothing to change.`
- failed or timed out: `Prettier did not format the file (<reason, at most 300 characters>). The
  edit itself was saved.`

Nothing is added when the setting is off or no formatter matched. Language-server diagnostics
(`specs/lsp.md`) are collected after formatting, so they describe the formatted file.

## Verification

- `apps/orvlet-cli/packages/adapters/test/auto-format.test.ts`: settings parsing and project keys,
  detection for every row (configuration found upward, stops at the workspace root, program only in
  the listed places, precedence Biome over Prettier and Ruff over Black), Cargo edition, cache.
- `apps/orvlet-cli/packages/core/test/auto-format-post-edit.test.ts`: the Edit/Write decorator with
  a fake port and execution port: formatted text updates the read-file state (a following Edit is
  not stale), unchanged, failure and timeout lines, nothing when off, sandbox enforcement passed to
  the run.
- `packages/services/test/autoFormatSettings.test.ts`: Host read/write, invalid file.
- Real app: a temporary project with a local Prettier and `.prettierrc`, the setting on, an agent
  edit that leaves the file unformatted, then the formatted file on disk and the result line.

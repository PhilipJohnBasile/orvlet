# Share my setup (ledger row 1654)

The user exports chosen parts of their own configuration as a plugin folder a teammate installs
through Orvlet's normal plugin content review and trust prompts (`specs/plugin-content-review.md`).
Nothing is uploaded; secrets and transcripts never leave.

## What can be selected

Instructions (for example an `AGENTS.md`), skills (each with a `SKILL.md`), MCP server
definitions, hooks (`hooks.json`) and permission rules (`allow` / `ask` / `deny`). Transcripts,
task history, memory and credentials are not selectable.

## Plan, preview and write (`packages/services/src/setup-share/setupShare.ts`)

- `planSetupShareExport(selection)` builds the complete file list without writing anything, so the
  user previews every file and its content before export:
  - `.orvlet-plugin/plugin.json` (name: lowercase letters, digits, dashes; version 1.0.0),
  - `marketplace.json`, a one-plugin catalog (`<name>-setup`, the plugin with source `.`), so the
    folder can be added as a local plugin source as it is,
  - `skills/<slug>/…` (a skill without `SKILL.md` is left out; paths leaving the skill folder and
    transcript-like files — `*.jsonl`, `sessions/`, `transcripts/`, `history/` — are left out with a
    reason),
  - `.mcp.json` (`{ mcpServers }`), `hooks/hooks.json`,
  - `setup/instructions/<slug>.md`, `setup/permission-rules.json`,
  - `README.md`, a generated walkthrough: how to install, which environment variables to set,
    what is included and what was left out.
- **Secrets.** In MCP definitions every `env` and `headers` value whose name looks secret (token,
  secret, password, API key, auth, credential, session, cookie…) or whose value matches the shared
  secret shapes, every header value, `--api-key=…`-style arguments and the value after such a flag,
  URL credentials and secret-named query parameters are replaced by `${ORVLET_SETUP_<SERVER>_<NAME>}`
  placeholders (`Bearer ${…}` for bearer headers). Every other text file (skills, instructions,
  hook commands, the walkthrough) passes `redactSecretTextWithCount`, which also removes home folder
  paths. The plan reports where secrets were removed by location only, never by value.
- Limits: 256 KiB per file, 200 files; anything over is listed as left out.
- `writeSetupShareExport(plan, destination)` creates a new `<name>-setup` folder (then `-2`, `-3`…)
  under a folder the user picked and writes each file with exclusive create; nothing is overwritten
  and paths cannot leave the folder.

## Import

- The folder is an ordinary local plugin: the teammate adds it as a local plugin source and
  installs it, which runs the existing content scan and review ticket, and the existing hook and
  MCP trust prompts. Installing grants no tool or MCP permission.
- Permission rules are never applied by installing. `readSharedSetupPermissionRules(pluginRoot)`
  returns the validated proposal (strict schema, ≤ 200 rules per list) for the teammate to review
  and add explicitly.

## Host and Settings (Settings → Share my setup)

- `ISetupShareService` (channel `setupShare`, `packages/services/src/setup-share/setupShareService.ts`)
  on the Local Host, for the active local project:
  - `listItems(target)` names what can be shared, never contents: the project's `AGENTS.md` and the
    user's `~/.orvlet/AGENTS.md`, user and project skills (`ISkillsService.list`), user and project
    MCP servers (`loadMcpFromUserDirectory`), user and project hooks (the `hooks` object of the
    Orvlet config files the hooks settings read) and the project's permission rules
    (`getProjectPermissionRules`).
  - `plan(target, itemIds, name)` reads the chosen items on the Host and returns
    `planSetupShareExport`'s plan (already redacted), so the renderer previews every file without
    receiving a secret value.
  - `write(target, itemIds, name, destination)` plans again and writes into a folder the user picked
    with the native folder picker.
  - `readSharedRules(pluginRoot)` returns a shared setup's proposed permission rules.
- Settings → **Share my setup**: a checkbox per item, **Preview** (file list, each file's content,
  removed secrets by location, placeholders), **Export…** (folder picker), and **Review shared
  rules…**: pick a setup folder, see its proposed allow / ask / deny rules each with a checkbox, and
  **Add selected to this project**, which merges them into the project's permission rules through
  the existing rules editor path (nothing is added without that click).

## Verification

- `packages/services/test/setupShareService.row1654.test.ts`: items list without contents, the
  Host plan never returns a secret value, write, shared rules read back.

- `packages/services/test/setupShare.row1654.test.ts`: an MCP server with an API key in `env`,
  `args`, a bearer header and a URL query exports without any secret value and with placeholders
  listed in the walkthrough; escaping and transcript-like skill files are left out; a second
  export never overwrites; the written folder passes `scanContentForReview` with no issues; and
  the CLI plugin loader (`findManifest`, `readManifest`, `loadPlugin`,
  `enumeratePluginComponents`) reads the skill, both MCP servers and the hook back, as a second
  profile would. A second isolated Orvlet profile importing the export is covered by the isolated Electron fixture
  `tests/fixtures/memory-insights-v512-real-app.mjs`.

## Team onboarding guide (specs/app-ui-refresh-2026-10.md §11)

Settings → Share my setup also writes a reviewed ramp-up guide for a teammate from the project's
setup and local usage, saved as Markdown only after the user edits and confirms it.

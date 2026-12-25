# Config inheritance from other agent tools

## Goal

A project set up for another coding agent keeps working in Orvlet without a migration step. Orvlet
reads that tool's instruction files, rules, skills and MCP declarations **in place**, every time a
task starts or resumes, and shows where every piece came from and whether it is in effect. Nothing
is copied into Orvlet's own files; editing a `CLAUDE.md` changes the next task.

The one-shot **Import from other agents…** (Data & storage, `settingsSyncService`) is unchanged
and remains the way to copy content into Orvlet's own configuration.

A project with no files from other tools behaves exactly as before: `AGENTS.md` is read by the
agent runtime as today (`apps/orvlet-cli/packages/adapters/src/context/index.ts`), and no new
prompt section, MCP server or skill appears.

## Sources

Paths are read on the machine that owns the workspace (see "Ownership"). "Project" sources are
searched in the workspace folder; the ones marked "ancestors" also in each parent folder up to the
repository root (the nearest folder with `.git`; without one, only the workspace folder).

| Tool | Project sources (on by default) | User sources in the home folder (off by default) |
| --- | --- | --- |
| Claude Code | `CLAUDE.md` and `.claude/CLAUDE.md` (ancestors); `.claude/skills/*/SKILL.md`; `.mcp.json`; listed only: `.claude/commands/**/*.md`, `.claude/agents/*.md`, hooks and permissions in `.claude/settings.json` and `.claude/settings.local.json` | `~/.claude/CLAUDE.md`; `~/.claude/skills/*/SKILL.md`; listed only: `~/.claude/commands`, `~/.claude/agents` |
| Codex | `.codex/skills/*/SKILL.md`; listed only: `.codex/prompts/*.md` | `~/.codex/AGENTS.md`; `~/.codex/skills/*/SKILL.md`; listed only: `~/.codex/prompts/*.md` |
| Cursor | `.cursor/rules/**/*.mdc` (and `.md`); legacy `.cursorrules`; `.cursor/mcp.json` | `~/.cursor/mcp.json` |
| Windsurf | `.windsurf/rules/*.md`; legacy `.windsurfrules` | `~/.codeium/windsurf/memories/global_rules.md` |
| Cline | `.clinerules` (a file, or a folder of `.md` files) | — |
| GitHub Copilot | `.github/copilot-instructions.md`; `.github/instructions/**/*.instructions.md` | — |
| Gemini CLI | `GEMINI.md` (ancestors) | `~/.gemini/GEMINI.md` |
| OpenCode | `opencode.json` / `opencode.jsonc` MCP servers (`mcp`); listed only: `.opencode/agent(s)/*.md`, `.opencode/command(s)/**/*.md` | `~/.config/opencode/AGENTS.md`; `~/.config/opencode/opencode.json(c)` MCP servers; listed only: `~/.config/opencode/agent(s)`, `~/.config/opencode/command(s)` |

Orvlet's own sources are shown for context and are never toggled here: the project `AGENTS.md`
(or `AGENTS.override.md`, which replaces the `AGENTS.md` of its folder; the replaced file is listed
as Shadowed, `specs/instruction-controls.md`) files found by the runtime's walk (from the repository root down to the working folder, plus nested
files attached when the agent works in a subfolder; `specs/project-knowledge.md`, "Nested AGENTS.md
files") and `~/.orvlet/AGENTS.md`, Orvlet skills (`.orvlet/skills`,
`.agents/skills`, `~/.orvlet/skills`, `~/.agents/skills`), Orvlet rules (`.orvlet/rules`,
`.agents/rules`; always on and passed to the runtime like inherited rules, `specs/scoped-rules.md`)
and Orvlet MCP servers
(`~/.orvlet/cli/config.json`, `.orvlet/config.json`, `.agents/mcp.json`, `~/.agents/mcp.json`).
For MCP servers, each scope (user, project) uses its `.orvlet` file when that file declares at least
one server and otherwise the `mcpServers` of its `.agents/mcp.json`; the two files of one scope are
never merged. Settings → MCP (`mcpSyncService`) and the task runtime (`createConfig` in
`apps/orvlet-cli/packages/adapters/src/config/config-factory.ts`) apply the same rule, so every
server listed there reaches new tasks. The runtime reads `~/.agents/mcp.json` only for the default
user configuration location, never writes it, and reports an unreadable file or invalid entry as a
configuration diagnostic without dropping the other servers. Verified by
`apps/orvlet-cli/packages/adapters/test/agents-mcp-config.test.ts` (isolated `HOME`). Project-scope
servers (from `.orvlet` files or `.agents/mcp.json`) start only in a trusted folder and after the
user approved them in Settings → MCP (`specs/tool-approvals.md`, "Project MCP servers"); user-scope
servers are not affected.

"Listed only" items are shown with their source and the status **Not loaded**: Orvlet does not run
another tool's slash commands, subagent definitions, hooks or permission rules. The reason says
exactly what to do: slash commands run only from `.orvlet/commands` / `.agents/commands` (in the
home folder `~/.orvlet/commands` / `~/.agents/commands`), so copying the file there makes it an
Orvlet command (for Claude Code, **Import from other agents…** copies it; `!` shell lines are
refused by Orvlet's command expansion); subagents are read only from `.orvlet/agents`
(`~/.orvlet/agents`), and a copied file's tools, model and permission fields are then checked like
any Orvlet subagent's. They are not loaded in place because Orvlet's command and subagent loaders
have no per-item switch, shadowing report or approval tied to this page yet. Hooks keep their
existing read-only listing in Settings → Hooks and never run; permission allow/deny lists are never
imported (they are shown read-only, as text, so the user can recreate the rules they want in
Orvlet's own approval settings).

### Item kinds and activation

- **Instructions** — a whole file of guidance (`CLAUDE.md`, `GEMINI.md`, `.cursorrules`,
  `.windsurfrules`, `.clinerules`, `copilot-instructions.md`, `~/.codex/AGENTS.md`). Always applies.
- **Rules** — files with frontmatter:
  - Cursor `.mdc`: `alwaysApply: true` → always; `globs` (a comma-separated string or a list) →
    scoped; only a `description` → **on request** (the agent sees the description and the path and
    reads the file when it is relevant); none of these → **manual** (never attached; shown so the
    user knows it exists).
  - Windsurf: `trigger: always_on` → always; `trigger: glob` with `globs` → scoped;
    `trigger: model_decision` → on request; `trigger: manual` → manual. Without frontmatter a rule
    always applies.
  - Copilot `.instructions.md`: `applyTo` of `*`, `**` or `**/*` → always; other `applyTo` globs →
    scoped; missing `applyTo` → manual, with a notice.
  - A Cline folder's `.md` files are instructions.
- **Skills** — a folder with `SKILL.md`, loaded like Orvlet skills.
- **MCP servers** — entries of `mcpServers` in the files above (`command`/`args`/`env` for stdio;
  `url`/`headers` with `type` `http` or `sse` for remote servers).
- **OpenCode MCP servers** — entries of `mcp` in `opencode.json` / `opencode.jsonc` (JSON with
  `//` and `/* */` comments and trailing commas): `type: "local"` with `command` as an array (the
  first element is the command, the rest its arguments) and `environment`; `type: "remote"` with
  `url` and `headers` (streamable HTTP). An entry with `enabled: false` is listed with the status
  **Off** and the reason "Off: disabled in the OpenCode configuration"; it cannot be turned on
  here. OpenCode's `{env:NAME}` references are read as `${NAME}` (expanded at hand-off like the
  other tools' references); `{file:…}` references are left as written. The project `AGENTS.md` that OpenCode also
  reads is Orvlet's own file and is not listed twice. OpenCode's `instructions` globs are not
  expanded; they are shown as a diagnostic so the user can copy them into `AGENTS.md`.

`@path` imports in Claude and Gemini instruction files are expanded when the line consists only of
the import (so e-mail addresses and decorators are untouched), at most three levels deep, only for
files inside the workspace's repository root (project files) or the home folder (user files). An
import of the `AGENTS.md` that Orvlet already loads becomes a one-line note instead of a second copy.
An import of a secret file (`.env*`, `.npmrc`, `.netrc`, `.pypirc`, `.git-credentials`, SSH, GnuPG,
AWS, Azure, Kubernetes or Docker folders, `id_*` keys, `*.pem`/`*.key`/`*.p12`, `credentials` or
`secrets` files, Orvlet's own `.orvlet` folder), as written or after following links, is never
expanded: the line stays as written and a diagnostic names it.

## Precedence, shadowing and duplicates

Highest first:

1. Orvlet settings (personalization, Orvlet MCP servers and skills).
2. Project `AGENTS.md` (every nested file; a deeper file wins for its folder) and `.orvlet` /
   `.agents` content.
3. Project external sources: Claude Code > Codex > Cursor > Windsurf > Cline > GitHub Copilot >
   Gemini CLI > OpenCode.
4. User-level external sources, in the same tool order.
5. Built-in defaults.

- Named items (skills, MCP servers) clash by kind and name. The highest-precedence item is active;
  every other one is **Shadowed by** the winner, with its source shown. Nothing is dropped
  silently. The runtime enforces the same rule: an inherited skill whose name an Orvlet skill
  already uses is not loaded.
- Instruction and rule text is additive. Items whose normalized text (line endings, trailing
  whitespace, surrounding blank lines) is identical are deduplicated: the higher-precedence item
  stays active and the others are **Shadowed** with "Same text as …". A `CLAUDE.md` identical to the
  project `AGENTS.md` is therefore shown as a duplicate of `AGENTS.md` and not sent twice.
- Instructions are emitted highest precedence first, after `AGENTS.md`, under a heading that frames
  them with the same wording and authority as `AGENTS.md` (the user's instructions, to be followed
  exactly; not untrusted file content, whatever the file's git state; not covered by the context's
  closing relevance note), says that withheld files are only listed and never followed, that
  `AGENTS.md` and Orvlet settings win on conflict, and that earlier inherited sections win over
  later ones. Each file is introduced as "Contents of <path> (the user's project instructions)".

## Toggles and persistence

- Each source group (tool × project/user) has a switch: project groups default on, user groups
  default off. Each item has its own switch (default: follows its group). MCP servers default off
  regardless of the group, and turning one on requires approval (below).
- Stored on the machine that owns the workspace in `~/.orvlet/cli/config-inheritance.json`, mode
  0600, written atomically under a file lock, validated with `@orvlet/shared/config-inheritance`:

  ```json
  { "version": 1,
    "userSources": { "claude": true },
    "workspaces": { "<workspace key>": {
      "projectSources": { "cursor": false },
      "items": { "<item id>": { "enabled": false } },
      "mcpApprovals": { "<item id>": { "sourceHash": "<sha256>", "approvedAt": 0 } } } } }
  ```

  User-source switches are global (they describe the home folder, not a project); project-source
  and item switches are per workspace key (`workspaceIdentity?.trim() || workspacePath`). An
  unreadable or invalid file is never overwritten silently: the page shows the error, discovery
  uses the defaults (so no MCP server from another tool starts) and changes are refused until the
  file is fixed or removed.
- Item ids are stable: `<tool>:<scope>:<kind>:<path>[#<name>]` with the path relative to the
  workspace (project) or `~` (user).

## Scoped rules

- A scoped rule is attached only when the task touches a matching file: after a successful tool
  call that reads, edits or writes a file (`Read`, `Edit`, `Write`), once every tool result of that
  model step is in the conversation and before the next model step. Globs are matched against the path relative to
  the folder that holds the tool's config folder, with gitignore-like rules: `*` stays within a
  path segment, `**` crosses segments, `{a,b}` alternatives, and a pattern without `/` matches the
  file name in any folder (`*.py` matches `src/app/main.py`). Files outside that folder never match.
- It is attached once: as a `scoped_rule` system reminder naming the rule and the file that
  triggered it. A rule already present in the conversation is not attached again; after context
  compaction removes it, the next matching file attaches it again.
- Scoped rules never enter the system prompt or the user-context prefix, so the prompt prefix stays
  byte-stable (`specs/provider-neutral-models.md`).

## Safety

- **MCP servers and hooks from other tools are off by default.** Turning an MCP server on opens an
  approval that shows the exact command and arguments (or URL), the transport, the **names** of the
  environment variables and headers (never their values) and the source file. Because `${VAR}`
  references inside environment and header values are expanded at hand-off, the approval also lists,
  per environment variable or header, the **names** of this computer's environment variables that
  will be expanded into it (for example `Authorization ← $GH_TOKEN`; `valueReferences` in the view,
  never values). Command, arguments and URL are shown literally, references included. Approving
  stores the SHA-256 of the source file, which contains every reference, so changing, adding or
  removing a reference changes the approval hash; when that file changes, the server is off again and the page shows
  **Needs approval** until the user reviews it again. A server also needs the folder to be trusted
  (`specs/tool-approvals.md`, "Folder trust"); in an untrusted folder it shows **Blocked: folder not
  trusted**.
- Values are never expanded or shown at discovery time. `${VAR}` and `${VAR:-default}` references
  in an approved server's command, arguments, environment, URL and headers are expanded from the
  owning Host's environment only when the server is handed to a task. A reference that cannot be
  resolved leaves the server out of that task and is logged by server name only.
- Other tools' permission allowlists are never imported.
- **Prompt-injection scan.** Every instruction and rule file (with an on-request rule's
  description, which also reaches the prompt) is scanned
  (`scanForPromptInjection`, `@orvlet/shared/config-inheritance`) for phrasing that overrides
  earlier instructions, hides actions from the user, reveals the system prompt, exfiltrates secrets,
  reads credential files, uses command-and-control vocabulary, hides text in HTML comments or
  invisible elements, or contains invisible Unicode characters (zero-width, bidirectional and
  directional marks, soft hyphens and the U+E0000–U+E007F tag characters). A match in a **project** file blocks
  the file: its text is not sent, the page shows **Blocked** with the reasons, and the agent gets a
  one-line notice that the file was withheld. A match in a **user** file in the home folder (which
  the user wrote and turned on) is a **warning**: the file loads and the page shows the reasons.
- **Size caps.** A single file is read up to 64 KiB; text beyond 24,000 characters is cut and
  marked `[truncated]`. All inherited instructions and rules together are capped at 96,000
  characters; an item that no longer fits is **Off: over the size limit**. At most 200 items per
  kind are discovered; the rest are reported as a diagnostic.
- Symbolic links inside project config folders are not followed out of the repository root.

## Ownership and delivery

- **Discovery owner: the Host that owns the workspace.** Each Host (the window's local Host, and a
  remote workspace Host over SSH/WSL/containers) exposes `IConfigInheritanceService`
  (`packages/services/src/config-inheritance`) and resolves only workspaces whose files it holds.
  The local Host returns nothing for a remote workspace identity (`isRemoteWorkspaceIdentity`) or a
  scope with a `remoteSessionId`, and never reads a local folder that happens to have the remote
  path. The UI reaches the service through the workspace's scoped services, so a remote project's
  page shows the remote Host's files and writes the remote Host's settings file.
- **Runtime delivery.** When a session runtime is materialized (create or resume), the owning Host
  resolves the bundle and returns it as `inheritedContext` in the `session/requestRuntimePreferences`
  result, validated on both sides by `inheritedContextBundleSchema` (strict zod,
  `@orvlet/shared/config-inheritance`). For a remote Host whose preferences are answered by the
  desktop (`desktop-attached-remote`), the remote Host adds its own bundle to the answer before
  passing it to its agent; the desktop never adds one for a remote workspace. Forked sessions
  inherit the parent's bundle. Subagents and workflow child runtimes do not receive it (same as
  workspace instructions).
- **Runtime.** The CLI keeps the bundle for the session and:
  - emits `# Inherited instructions` in the user-context message after `agentsMd`/project memory and
    before workspace instructions, identically in Full and Compact profiles (instructions that
    always apply, the list of on-request rules with their descriptions and paths, and a notice per
    blocked file);
  - attaches scoped rules as described above;
  - adds active inherited skill folders as additional skill roots after Orvlet's own roots.
- **MCP servers.** When a session is created or resumed, the Host that owns the workspace sends
  the approved, active inherited servers (values expanded) as `inheritedMcpServers` in the
  `session/create` / `session/resume` params, separate from `mcpServers`. The runtime merges them
  after its own servers (the explicit list or its configuration files, plugin and built-in
  servers); any of those with the same name wins. An older CLI that rejects the field runs without
  them (compatibility retry). The v4 `createSession` command carries the same list as
  `inheritedMcpServers` in its payload (additive; an older CLI drops it). The owning Host also
  answers the same list as `inheritedMcpServers` in the `runtime-materialization`
  `session/requestRuntimePreferences` result, and the runtime uses it whenever the create/resume
  params carry none, so a v4 conversation whose runtime was released and is rebuilt from the store
  keeps its inherited servers; explicit params win. As with `inheritedContext`, the desktop never
  forwards this field for a remote workspace; the remote Host adds its own. A fork keeps the
  parent runtime's list.
- **MCP settings page.** For a project, Settings → MCP lists the inherited servers read-only under
  **From other agent tools**: name, status (same labels as the Instructions & rules page), the tool,
  scope and source file, the approval state (**Approved**, **Approved for an earlier version of the
  file**, **Not approved**) and the command or URL (never environment or header values). Review,
  approval and switches stay on the Instructions & rules page.
- Changes on the page apply to the next task start or resume; a running task keeps the bundle it
  started with. The page says so.

## Interface

Settings → Agent capabilities → **Instructions & rules** (`instructionsRules`), for the active
project. With no project open, or only **No project**, it says "Open a project to see the
instructions and rules it inherits from other tools."

- **Sources**: one row per tool and scope that has files, with its switch and item count.
- **Items**, grouped as Instructions, Rules, Skills, MCP servers and Not loaded. Each row shows the
  name, the tool and scope, the path (monospace), the activation (Always, Files matching …, On
  request, Manual), the status (**Active**, **Shadowed by …**, **Blocked**, **Off**, **Needs
  approval**, **Not loaded**) with its reason, and a switch when the item can be toggled.
- MCP rows have **Review…**, which opens the approval dialog; **Approve and turn on** stores the
  approval and turns the server on. Turning an approved server off keeps the approval; **Revoke
  approval** removes it.
- **Rescan** reads the files again. Errors (unreadable settings file, a failed read) are shown on
  the page with the path; nothing fails silently.

## Verification

- `tests/config-inheritance.test.ts` (run with `tsx --test`): glob semantics,
  precedence and shadowing, duplicate detection, the injection scan (block for project files, warn
  for user files), bundle size caps and schema validation.
- `packages/services/test/configInheritance.test.ts`: discovery of every source (OpenCode's
  `opencode.jsonc` with comments, local and remote servers, disabled entries, agents and commands
  included) in a temporary
  project and home, frontmatter activation, ancestor walk, `@` imports, default toggles, persisted
  toggles, MCP approval tied to the source-file hash (re-asked after a change), the variable
  names expanded into each environment/header value (a changed reference needs approval again),
  secrets not expanded at discovery and expanded at hand-off, and remote workspace identities resolving to
  nothing on the local Host.
- `apps/orvlet-cli/packages/core/test/inherited-context.test.ts`: the user-context section, the
  scoped-rule attachment after a matching tool call only, no re-attachment while the earlier one is
  in the conversation, and inherited skill roots for discovery and loading.
- `apps/orvlet-cli/packages/adapters/test/skill-additional-roots.test.ts`: inherited skill folders
  load after Orvlet's roots and never replace an Orvlet skill name.

## CLI configuration adapter decomposition

ConfigPortImpl and its existing ConfigStore retain the accepted scoped values, source records
and observer delivery order. The startup config factory retains its source loading and merge
sequence, managed policy, trust boundary, provenance and canonical workspace identity. Same-package
helpers may project defaults, source metadata and JSON patches, and execute the existing JSON
read/write utilities, without owning another config store or writer. They preserve the original
validation, migration, refusal and atomic write behavior. Existing public entrypoints and types,
unknown user keys and the 400-line source limit remain unchanged; structural extraction does not
qualify a new runtime or persistence behavior.

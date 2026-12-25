# Prompt templates

## Goal

The user can view and override parts of the system prompt Orvlet composes for its built-in agent,
globally or for one agent profile, see a diff against the default, and reset to the default.
Sections that carry safety or permission rules are locked: they are shown, cannot be edited or
removed, and are always sent.

## Sections

The catalog lives in `@orvlet/shared/prompt-templates` (ids, labels, prompt size, default text,
locked flag); `ContextBuilder` (`core/src/context/builder.ts`) reads the default text of the
editable sections from it, so the text the user sees as "default" is the text that is sent.

| Id | Prompt size | Editable | Content |
| --- | --- | --- | --- |
| `cli_prefix` | Full, Compact | yes | "You are Orvlet, an interactive coding agent" |
| `identity` | Full | **locked** | Role, security notice and the Harness rules (permission mode, hooks, tools) |
| `communication` | Full | yes | "Communicating with the user" and code comment guidance |
| `action_safety` | Full | **locked** | Confirming hard-to-reverse actions and reporting outcomes faithfully |
| `context_management` | Full | yes | Context management and autonomy guidance |
| `desktop_context` | Full, desktop | yes | Interactive answer cards (`specs/intelligent-answers.md`), files, URLs and inline code comment directives |
| `compact_identity` | Compact, Minimal | **locked** | The compact role, security notice and rules |
| `compact_desktop_context` | Compact, Minimal, desktop | yes | A self-sufficient interactive answer card reference (no Skill tool in these profiles), files and URLs |
| `compaction` | all (compaction requests) | yes | What a compaction request asks the summary to contain |
| `subagent_general_purpose` | all (the built-in general-purpose subagent) | yes | The system prompt of the general-purpose subagent |

Memory, environment, git status, skills, workspace instructions, agent profile instructions,
output style and the date are generated from the task and are not templates.

- **`compaction`**: the instructions of the task's compaction request (automatic or `/compact`).
  The "text only, no tools" preamble and trailer around it are not a template and are always sent;
  the user's `/compact` instructions are still appended. An empty override uses the default (the
  section cannot be removed). `buildCompactPrompt(customInstructions, template)` in
  `core/src/compact/prompt.ts`.
- **`subagent_general_purpose`**: the system prompt of the built-in `general-purpose` subagent that
  the task's Agent tool starts (`normalizeAgentProfiles({ generalPurposeSystemPrompt })`). Markdown
  agent profiles (including one named `general-purpose`, which replaces the built-in) keep their own
  text; `Explore` is not affected. An empty override uses the default.

## Overrides

`<storage root>/prompt-templates.json`:

```json
{ "version": 1,
  "global": { "communication": "…" },
  "profiles": { "reviewer": { "context_management": "" } } }
```

- Keys of `profiles` are main-agent profile ids (`default` for tasks without a profile,
  `reviewer`, `planner`, `orchestrator`, `custom:<name>`).
- A value replaces the section's text. An empty string removes the section. Values are sanitized
  (control characters other than tab and newline removed) and limited to 8,000 characters.
- For a task, a profile override wins over a global override, which wins over the default.
- Entries for locked or unknown ids are ignored by the agent and refused by the Host when saving
  ("<label> is locked: it carries safety rules and is always sent.").
- The agent reads the file when the task's runtime starts, like agent profiles. Saving in
  Settings rebuilds the prewarmed new-task drafts of local workspaces, as for stream rules.
  Workflow actors, a custom system prompt (`--system-prompt`) and other auxiliary requests (titles,
  reviews) are not affected; subagents are affected only through `subagent_general_purpose` and
  compaction only through `compaction`.
- The file belongs to the Host that runs the agent; a remote workspace uses its Host's file.

## Variables

An override may contain variables, filled in once when the task's runtime builds its context (a
task keeps the values it started with, so the prompt prefix stays byte-stable for the provider
cache). Only overrides are interpolated; default text, locked sections, AGENTS.md and other
instruction files are never changed.

| Variable | Value |
| --- | --- |
| `{{workspace}}` | The project folder's name |
| `{{workspace_path}}` | The project folder's path on the machine that runs the agent |
| `{{git_branch}}` | The current Git branch, or `(no branch)` outside a repository |
| `{{date}}` | The task's current date, as in the date context |
| `{{session_start}}` | When the task's context was built, `YYYY-MM-DD HH:MM` in local time |
| `{{os}}` | Platform and version, for example `darwin 25.0.0` |
| `{{model}}` | The task's model as `provider/model` |
| `{{profile}}` | The main-agent profile name, or `Default` |
| `{{var.<name>}}` | A project variable (below) |

- **Project variables** come from `<project>/.orvlet/prompt-variables.json`
  (`{ "version": 1, "variables": { "team": "payments" } }`; names `[a-z][a-z0-9_]{0,39}`, at most
  50, values single-line text of at most 200 characters, control characters removed). The file is
  read only when the project folder is trusted, like project stream rules: an untrusted repository
  cannot put text into the system prompt. The workspace is the task's own
  (`workspaceIdentity?.trim() || workspacePath`); a remote workspace uses its Host's copy.
- An unknown variable, a project variable that is not defined, or a malformed placeholder stays
  as written, so literal braces in a template never break it. Values are inserted as plain text;
  they are not interpolated again.
- Overrides render through a small, side-effect-free Jinja-compatible subset: `{{ expression }}`,
  `{% if %}` / `{% elif %}` / `{% else %}` / `{% endif %}`, `{% for name in variables %}` and
  `{% for name, value in variables %}` over the project-variable map (with `loop.index`,
  `loop.index0`, `loop.first`, `loop.last` and `loop.length`), `{# comments #}`, and the filters
  `default`, `upper`, `lower`, `trim`, `length`, `replace`, `join` and `string`. `var.name` and
  `variables[name]` both address project variables. Conditions support truthiness, `==`, `!=`,
  `>`, `>=`, `<`, `<=`, `in`, `not`, `and`, `or`, and `is [not] defined|none|string`.
- The renderer never evaluates JavaScript and never renders a value twice. A malformed block
  leaves the whole template unchanged; an unknown expression stays at its source text.
- Settings → Prompt templates lists the variables under the editor.

## Settings

Settings → **Agent behavior** → **Prompt templates**:

- **Scope**: **All tasks** or one profile (Default, Reviewer, Planner, Orchestrator, and Markdown
  profiles that already have an override in the file).
- Each section: label, prompt sizes, and a state: **Default**, **Overridden here**, **Overridden
  for all tasks** (when a profile scope inherits the global override) or **Locked**.
- Each editable section is collapsed to its label, state and description; **Edit** opens its text
  area and **Hide** closes it again. A section with unsaved changes stays open until it is saved or
  reset, so the full system prompt is never printed inline by default.
- Editable sections have a text area prefilled with the effective text, a unified line diff
  against the default (shown when they differ), **Save**, **Reset to default** (removes this
  scope's override) and **Remove section** (saves an empty override, with the warning "The
  model will not receive this section.").
- Locked sections show their purpose and "Locked: carries safety and permission rules and is
  always sent." with no controls.
- A banner states that changes apply to new tasks and tasks opened after saving.

## Verification

- `tests/prompt-templates.test.ts`: file validation, locked and unknown ids
  dropped, sanitizing and the length limit, the resolution order (profile, global, default), the
  empty-string removal and the line diff.
- `apps/orvlet-cli/packages/core/test/prompt-templates-context.test.ts`: the composed Full and
  Compact prompts use overrides, keep the locked sections (identity, security notice, action
  safety) whatever the file says, and produce today's prompt without overrides.
- `apps/orvlet-cli/packages/bootstrap/test/agent-customization-e2e.test.ts`: an override in the
  storage root reaches the model request; the `subagent_general_purpose` override reaches the
  subagent's request (not the main prompt) and the `compaction` override reaches the compaction
  request with the no-tools rule kept.
- `apps/orvlet-cli/packages/core/test/prompt-templates-compaction-subagent.test.ts`: both
  templates replace only their default text; empty overrides use the defaults.
- `packages/services/test/agentCustomization.test.ts`: the Host service saves editable sections,
  refuses locked ones and resets.
- `tests/prompt-templates.test.ts` also covers interpolation (built-in and project variables,
  unknown and malformed placeholders left as written, no second pass), Jinja conditionals, loops,
  filters, comments and malformed blocks across system, compaction and subagent overrides, and
  project-variable file validation; `apps/orvlet-cli/packages/bootstrap/test/agent-customization-e2e.test.ts` checks that
  an override with `{{workspace}}`, `{{git_branch}}` and `{{var.team}}` reaches the model request
  filled in, and that project variables of an untrusted folder are ignored.

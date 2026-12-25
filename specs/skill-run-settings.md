# Effort, removed tools and memory scope in skill and agent definitions

Row 1834. Extends row 717 (subagents and custom agents) and the skills of `specs/agent-profiles.md`
and `specs/skill-curator.md`. A skill or an agent definition can ask for three things while it
runs. Nothing is sent anywhere; each setting only narrows or documents what the run does.

| Key | Skill (`SKILL.md` front matter) | Agent (`agents/*.md` front matter) |
| --- | --- | --- |
| `effort` | A reasoning level (`low`, `medium`, `high`, `xhigh`, `max`, ...). | The same. |
| Tools removed | `disallowed-tools` (or `disallowedTools`): a list or space/comma separated names; a name with a pattern such as `WebFetch(domain:x.com)` removes the tool `WebFetch`. | `disallowedTools` (already supported). |
| Memory scope | `memory: user | project | local` | `memory` (already supported). |

Invalid values are ignored. A skill in a project folder cannot ask for `memory: user` (the same
rule as for a project agent profile): the repository does not decide what lands in the user-wide
memory folder.

## Skills

Skills are loaded into the running turn by the Skill tool (or a slash command), so the settings
apply from that point until **the turn ends**; the next turn starts clean.

- **Tools removed**: the listed tools are left out of every following model request of the turn and
  calls to them are refused as not offered (the same mechanism as a turn's hidden tools). The skill's
  result tells the model: "While this skill is active (until the end of this turn) these tools are
  not available: ...". Removal only narrows: a skill cannot add a tool or an approval.
- **Effort**: the following requests of the turn use the same model bound to that reasoning level,
  when the model lists the level among its reasoning levels. A level the model does not list is never
  sent, and nothing is changed or reported to the model.
- **Memory scope**: the skill gets its own persistent memory folder, named `skill-<name>`, the same
  kind of folder agents with `memory:` use (`user`: the Orvlet data folder's `agent-memory`;
  `project`: `<project>/.orvlet/agent-memory`; `local`: `<project>/.orvlet/agent-memory-local`). The
  folder is created, and the skill's result adds a `<skill_memory scope="...">` block with the
  memory instructions and the folder's `MEMORY.md` index; the agent saves into it with the Write
  tool under the usual approvals. Nothing is added when memory is off for the project or the task.
- These keys do not make a skill less safe to load: they are part of the keys a skill may have and
  still be auto-loadable.

## Agents

- `effort`: a subagent runs at that level when its model lists it, whether the model is the
  profile's own or the parent's (a parent model is bound to the level for the child only). The
  runtime logs `subagent.effort.not_applied` with the reason when it cannot apply it. See
  `specs/subagent-delegation-controls.md`, "Effort in agent definitions".
- `disallowedTools` and `memory` are unchanged (`specs/agent-profiles.md`).

## Verification

- `apps/orvlet-cli/packages/core/test/skill-run-settings-row1834.test.ts`: front matter parsing
  (levels, tool lists in several forms, the project/user memory rule), a real runtime with the real
  skill adapter: tools gone and effort applied after the skill loads and clean in the next turn, an
  effort the model lacks not applied, the skill's memory folder and block (and nothing without
  memory or for a project skill asking for user scope), the agent `effort` front matter, and a
  subagent actually running at its profile's effort (and not when the model lacks the level).

## System skills (row 1896)

`skills.includeBundled` (boolean, default `true`) in `~/.orvlet/cli/config.json`, a project
`.orvlet/config.json` or `-c skills.includeBundled=false`. When `false` the bundled system skills
(the skills of the bundled official plugins such as `orvlet-guide`) are not discovered, so only user,
project and other plugins' skills load. The filter is applied where the plugin outcome is built
(`resolveStartupPlugins` for tasks, `resolveOrvletPlugins` for CLI commands) and in the desktop skill
list (`skillsService`), so the model's skill catalog, `orvlet skills` and Settings agree. The plugins
themselves stay installed and enabled; their commands, hooks and MCP servers are unchanged.
Verification: `apps/orvlet-cli/packages/bootstrap/test/skills-settings-rows-1892-1896-1941.test.ts`.

## Inline shell (row 1941)

`skills.inlineShell` (boolean, default `true`). When `false`, `!` blocks (`` !`cmd` `` and fenced
`` ```! ``) and `pipe:` scripts in custom commands and plugin commands do not run: the command body
reaches the model as plain text (no error, nothing executed). Skills never run inline shell in Orvlet
(a skill body is text plus `${ORVLET_SKILL_DIR}` substitution), so the setting changes nothing for
them. Same test file as above.

## Skill metadata file (row 1888)

A skill may ship `agents/orvlet.json` next to its `SKILL.md`:

```json
{ "interface": { "display_name": "Deploy helper", "short_description": "Ship a release safely",
  "icon": "🚀", "brand_color": "#0a84ff", "default_prompt": "Deploy the current branch to staging" } }
```

camelCase keys and a top-level object without `interface` are also accepted. Values are bounded
display text (display name 64, short description 256, default prompt 1,000 characters); `brand_color`
must be `#rgb` or `#rrggbb`; an icon is a short symbol or a path inside the skill folder (a path that
leaves the folder is dropped). The file is at most 16 KiB; an invalid or oversized file is a warning
and the skill still loads. The CLI adapter and the desktop skill service both read it
(`packages/shared/src/skill-interface.ts`). The skill picker (the `$` / `/` menu and the mention
panel) shows the display name (the invocation name is unchanged), the short description in place of
the SKILL.md description, the symbol, a brand-colour dot and "Try: <default prompt>"; `orvlet skills`
and `/skill` list the same. The file never changes what the skill may do. Not supported: the Codex
YAML `interface:` block in `agents/openai.yaml`. Verification:
`apps/orvlet-cli/packages/adapters/test/skill-interface-row1888.test.ts`,
`packages/services/test/skillInterface.row1888.test.ts`,
`packages/ui/test/skillPickerInterface.row1888.test.ts`.

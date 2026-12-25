# SDK inline skills and subagent skill inheritance (row 1687)

Programs that drive Orvlet through the Node SDK can define skills in code and declare subagents
whose model and skills they choose, for the sessions they create. Nothing is written to disk.

## API

`OrvletAcpClient.newSession(input)`, `resumeSession(sessionId, cwd, options)` and
`loadSession(sessionId, cwd, onUpdate, options)` accept:

- `skills?: Array<{ name, description, body }>`: in-code skills. `name` follows the skill-folder
  rule (`^[a-z0-9][a-z0-9-]{0,63}$`), `description` is 1-1,024 characters, `body` is the skill text
  (at most 100,000 characters). At most 64 skills.
- `agents?: Array<{ name, description, prompt, model?, tools?, skills? }>`: subagents. `name`
  matches `^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$`; `model` is `provider/model` (it must be configured in
  Orvlet; an unknown model is rejected with the other conflicts below); `tools` is an
  optional allowlist of tool names; `skills` is `"inherit"` (default: every skill the parent sees),
  `"none"` (no skills and no Skill tool) or an explicit list of skill names. At most 32 agents.

The SDK sends them as `_meta.orvlet.skills` and `_meta.orvlet.agents` on `session/new`,
`session/resume` and `session/load`. They live only for that open session: they are not stored with
the session, so a program that resumes a session passes them again.

## Rules

- **Conflicts are rejected** with `InvalidParams` before any session starts: two in-code skills with
  the same name, an in-code skill whose name equals a skill Orvlet discovers for that folder (user,
  project, plugin and bundled skills), two agents with the same name, an agent named like a
  built-in subagent (`general-purpose`, `Explore`) or like a custom agent file of that folder, and an
  explicit skill list that names a skill neither in code nor discovered, and an agent model that is
  not configured.
- **Same permissions as file skills.** An in-code skill is loaded only through the Skill tool and
  its text is model context; it grants no tool, approval or permission. Tool approvals, the command
  sandbox and the permission mode of the session apply unchanged. An in-code skill has no base
  directory, declares no MCP dependencies and its `${ORVLET_SKILL_DIR}` is left unexpanded.
- **Subagents** declared in code behave like custom agent files (`specs/agent-profiles.md` rules for
  model, tools and skills), with `source: "sdk"`. `"none"` gives the subagent no Skill tool; an
  explicit list uses the existing per-subagent skill filter. A skill list narrows skills, not tools:
  a subagent without a `tools` allowlist keeps every tool (Skill included); only a real allowlist
  gets Skill added for its listed skills. (A real local-model run on 2026-10-20 found an explicit
  list without `tools` left the subagent with Skill alone; fixed in `resolveAllowedTools`.)

## Verification

- `apps/orvlet-cli/packages/bootstrap/test/acp-inline-skills-row1687.test.ts`: against the real
  runtime with a scripted model, an in-code skill is listed to the model and loaded by the Skill
  tool; a subagent with `skills: "none"` is offered no Skill tool; one with an explicit list can
  load it; a clash with a project skill, a duplicate in-code skill and a duplicate agent are
  rejected; nothing appears under the project's or user's skill folders.
- `sdk/node/test/inline-skills-row1687.test.ts`: the SDK sends the definitions, validates them
  before sending and a real `orvlet acp` turn loads the in-code skill.

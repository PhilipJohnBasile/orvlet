# Built-in specialist subagents (row 2374)

Four named built-in subagents are offered to the model for delegation: **Explore** (existing), **Research**, **Review** and **Debug**
(`apps/orvlet-cli/packages/core/src/subagent/builtin-specialists.ts`, added in `normalizeAgentProfiles`).

| Name | Tools | Purpose |
|---|---|---|
| Explore | Bash, Glob, Grep, Read, WebFetch, WebSearch, TodoWrite | broad read-only search |
| Research | Read, Glob, Grep, TodoWrite, WebFetch, WebSearch | answers questions from sources, with citations |
| Review | Read, Glob, Grep, TodoWrite, Bash | reviews a change and reports findings by severity |
| Debug | Read, Glob, Grep, TodoWrite, Bash | reproduces and diagnoses a failure and reports the cause |

Research, Review and Debug carry `disallowedTools` Write, Edit, MultiEdit, NotebookEdit and a prompt that forbids changing files; they
report, the parent decides. The parent session's own tool ceiling still applies (`specs/agent-profiles.md`). A user or project profile
with the same name replaces the built-in one, as for Explore.

Disabling: `disabledBuiltInAgents` in `agents-state.json` (Explore, Research, Review, Debug; general-purpose and fork cannot be turned
off) is read by `loadOrvletAgentProfiles`, carried through `AgentRuntimeConfig.subagents.disabledBuiltInAgents` and nested runtimes to
`normalizeAgentProfiles`, which drops them; they are then neither listed to the model nor launchable. The Agent/Task tool description
(the prompt listing built by `formatAgentProfilesForPrompt`) honors the same disabled list: it receives
`AgentRuntimeConfig.subagents.disabledBuiltInAgents` through tool registration, so a switched-off specialist is not named to the model.
Settings switches write the same state file as `disabledAgentIds` (`built-in:built-in:<lowercase name>`), which the bootstrap reader maps
back to specialist names. Like the main-agent profile and permission snapshots, a task reads the disabled list when it is created; flipping
a switch applies to tasks created afterwards, not to a task that is already open. The composer's user-invoked entry is the `/` suggestion
list: switching a built-in in Settings refreshes every loaded workspace's subagent directory (built-in enablement is user-global, so the
refresh is not scoped to one workspace), and a switched-off specialist immediately stops being offered there.

## Executed
`pnpm exec tsx --test` on `core/test/builtin-specialist-subagents.row2374.test.ts` (5, including the Agent/Task tool-description
listing honoring the disabled list), `bootstrap/test/disabled-builtin-subagents.row2374.test.ts` (2), `packages/ui` tests
`subagentBuiltinSettings.row2374.test.ts` (3), `subagentBuiltinSpecialists.row2575.test.ts` (2) and
`subagentStoreRefresh.row2374.test.ts` (1: a no-workspace refresh reloads loaded composer directories). `pnpm typecheck` passes.
Real app (2026-11-04): `tests/fixtures/builtin-subagents-settings-real-app.row2374.mjs` in the source Electron app on a disposable
profile with a scripted loopback model — Settings renders the four switches (general-purpose has none), a baseline turn lists all four
specialists to the model, switching Research off writes `agents-state.json`, the next new task's turn no longer lists Research (Explore,
Review, Debug remain) and the `/` suggestion list stops offering it, and switching it back on restores both. Receipt:
`docs/parity-workstreams/receipts/row2374-20261104-l12/` (`receipt.json` passed, 7 checks, 6 screenshots).
## Per-specialist models (row 2575)
`agents-state.json` `builtInModelSelectionOverrides` accepts `Research`, `Review` and `Debug` as well as `general-purpose` and
`Explore`. `normalizeAgentProfiles` passes each override to the specialist's profile as `modelSelection`, so the child run uses
the model the user chose for that specialist; with no override it inherits the session's subagent model. Test:
`apps/orvlet-cli/packages/bootstrap/test/builtin-specialist-models.row2575.test.ts`.

## Cold start (row 2575)
The composer prewarms a draft session when the window opens, and a session reads agent settings (specialist models, switches, definitions) when its runtime is built. A model choice made in Settings before the first task therefore did not reach that prewarmed draft: the first task's children ran on the session model. Changing a subagent setting (model override, switch, definition create/update/delete) now calls `invalidateAllDraftRuntimes()`, which bumps every workspace's draft invalidation version so each prewarmed draft is rebuilt with the new settings (the same path a permission-profile choice uses).

## Not run
- A real-model delegation run of each specialist (a switched-on specialist actually executing a task end to end).

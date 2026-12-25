# Skills that load on demand (row 2423)

Extends `specs/skill-run-settings.md` and `specs/skill-reattach-after-compaction.md`. Local only: nothing is sent
anywhere; the setting changes what the next model request carries.

## Product rule

A skill reaches the model in one of two ways:

- **On demand** (the default, and today's behaviour). The request names the skill and its description. The full
  instructions are returned by the Skill tool when the model asks for the skill, so they cost nothing until then.
- **Inline.** The skill's full instructions are placed in the request up front (after the skill catalog), so the
  model does not need to call the Skill tool for them.

Two settings in the CLI config (`~/.orvlet/cli/config.json`, a project `.orvlet/config.json`, or `-c`) choose:

| Key | Values | Meaning |
| --- | --- | --- |
| `skills.loadMode` | `on_demand` (default), `inline` | `inline` puts the full instructions of every skill that is not selected below into the request. |
| `skills.onDemand` | list of skill names | Skills that **always** load only when the model asks, even in `inline` mode. A bare name or the plugin-qualified name; case-insensitive; at most 200 entries. |

An unknown `loadMode` is refused by the config schema (the file is reported as invalid, nothing is inlined). With
the defaults the request is byte-for-byte what it was before this row.

## Budget

Inline instructions are bounded like the skills restored after a compaction: each skill at most 5,000 tokens (a cut
body ends with `[Skill truncated to fit the budget; full file: <path>]`) and all inline skills together 25,000
tokens, in discovery order. A skill that no longer fits stays on demand (it is still in the catalog and the model can
load it). Tokens are estimated at four characters a token.

## Saved context is shown

The Session info pane (`specs/session-info-panel.md`, "Runtime measurement") lists **On-demand skills · N · X tokens
kept out** when `skills.onDemand` selects any skill: each selected skill with the tokens its instructions would cost
in every request if they were inline. The numbers come from the instruction file sizes the runtime reads when the task
starts (`contextUsageDetail.onDemandSkills`); nothing is shown when no skill is selected. `buildSkillUsageDetails`
adds `loadMode`, `instructionTokens` and `savedTokens` per skill to the runtime's context usage snapshot.

## State ownership and limits

- The runtime owns the plan (`skillLoadingPlan`, `skillInlineText`), computed once when the task's context starts
  (`runtime/methods/skill-loading.ts`) from `skills.*` in the resolved config. Instruction files are read with the
  skill port; a file that cannot be read leaves that skill on demand and logs `skills.loading_plan_read_failed`.
- Skills added or edited later (see `specs/skill-catalog-idle-refresh.md`) are on demand until a new task starts; the
  plan is not recomputed. Subagents and workflow actors keep the plain catalog.
- The setting is a CLI config key; there is no Settings screen control for it in the desktop app (limit).
- Shared helpers and defaults: `packages/shared/src/skill-loading.ts`.

## Verification

Executed (see `docs/parity-workstreams/receipts/n3-20261031/row2423/README.md` for results):

- `packages/shared/test/skillLoading.row2423.test.ts`: config normalization, selection (case, qualified name), the
  plan and its budget, inline text with the truncation pointer.
- `apps/orvlet-cli/packages/core/test/skill-loading-row2423.test.ts`: a real runtime and the real skill adapter
  with a scripted model: default mode puts no instructions in the request and the Skill tool call brings them;
  a selected skill stays out of the request until the model asks and its saved tokens are reported; inline mode puts
  the other skill in the first request; the Session info detail lists the on-demand skills.
- `apps/orvlet-cli/packages/bootstrap/test/skill-loading-config-row2423.test.ts`: the config file keys reach a real app.
- `packages/ui/test/sessionInfoModel.test.ts`: the pane's model carries `onDemandSkills`.
- `tests/fixtures/skill-on-demand-real-app.row2423.mjs`: the source Electron app on a disposable profile.

Not covered: a real (non-scripted) model deciding when to ask for a skill; the desktop Settings screen (none).

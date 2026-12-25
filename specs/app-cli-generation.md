# Agent-native CLI generation for desktop software (row 2008)

Orvlet turns a description of a local app's commands into **a CLI wrapper plus a skill**, so the
agent drives the app through its commands instead of automating the app's window. Generation is a
plan, an approval and two writes — nothing is started, nothing is recorded from the screen and no
GUI automation is involved on either side.

The design is clean-room (the cited comparator's licence is unverified): only the idea that a
desktop app can be driven through a generated command-line wrapper is taken, no code.

## The plan

An `AppCliPlan` names the app (`appName`, optional `bundleId`) and its actions. An action has:

- `name` — the subcommand (lowercase letters, digits and dashes, at most 64 characters, unique);
- `description` — one line, shown in `--help` and in the skill (at most 500 characters);
- `command` — the command line the subcommand runs, exactly as the user wrote it: **one line**
  (at most 500 characters; a newline is refused so an action can never become two commands);
- `needsApproval` — true when the agent must ask the user before running this action.

At most 40 actions. A plan that violates any of this is refused with the problems in order, and
nothing is written.

## What is generated

- **The wrapper** (`.orvlet/app-cli/<app>-cli`): a POSIX `sh` script, `set -eu`, one subcommand per
  action. The subcommand's remaining arguments are passed to the recorded command line as ordinary
  positional arguments (`"$@"`) — the wrapper never evaluates the caller's arguments as shell code.
  An unknown subcommand prints the action list and exits 2. The wrapper is written executable
  (0755); the skill is not (0644).
- **The skill** (`.orvlet/skills/<app>-cli/SKILL.md`): frontmatter (`name`, `description`), the
  action list with their descriptions and which need approval, and the rules: run the wrapper, not
  the raw commands; ask before an action marked as needing approval; do not fall back to clicking or
  typing in the app's window.

Generation is deterministic: the same plan always produces the same bytes.

## Approvals and ownership

The UI panel collects the plan, calls `preview` to show **exactly** the files that will be written
(path and full contents) before anything is written, and calls `generate` only on the user's action —
the same "the approval shows exactly what will be written" rule as `SaveRoutine`
(`specs/routines.md`). Both files are written through the guarded write path
(`specs/tool-approvals.md`), under the project's `.orvlet/` folder. The service holds no model port
and starts nothing.

- `packages/shared/src/app-cli-generation.ts` — the plan, validation, the wrapper and skill renderers
  and the derived paths (pure).
- `packages/services/src/app-cli/appCliGeneratorService.ts` — preview, generate through a write port
  (the guarded write path in a Host), and the file write port itself.
- `packages/ui/src/app-cli/AppCliPanel.tsx` — the form, the validity gate and the preview.
- `packages/services/src/app-cli/appCliContract.ts` and `appCliService.ts` — `IAppCliService`
  (channel `app-cli`), the Host-facing service: `preview({ plan })` and
  `generate({ workspacePath, plan })`. The Host owns the project path and builds the guarded write
  port itself, so no port crosses IPC. It is registered in the Local Host's service collection
  (not on a desktop-attached remote host) and reaches the renderer as `appCliService` on the
  service accessor.
- `packages/ui/src/settings/AppCliSection.tsx` — mounts the panel and wires preview and generate to
  `appCliService` through `useOptionalBaseWorkspaceServices()`.

## Where the user finds it

**Settings > Tools > App CLI** (section id `appCli`, after Extensions). It needs a local project:
with no project, or a remote project (a workspace identity is present), the section only says to open
a local project, because the files are written under that project's `.orvlet/` folder on this Host.
The user fills the app name, optional bundle identifier and the actions, presses **Preview** to see
each file's path and full contents, and presses **Generate** to write them. Pressing Generate on a
plan that has not been previewed unchanged only previews it and asks the user to press Generate
again, so the approval always covers exactly the files shown. Nothing is started.

## Verification

`packages/services/test/appCliGeneration.row2008.test.ts` proves the preview equals the written
bytes, the wrapper's structure (`set -eu`, one case arm per action, `"$@"` pass-through, usage and
exit 2), the skill's content (approval markers, the no-GUI-automation rule), the refusals (bad names,
duplicates, empty commands, newline commands, too many actions) with nothing written, deterministic
generation, safe file names, and the real file port's paths and modes.
`packages/ui/test/appCliPanel.row2008.test.tsx` (DOM) proves the validity gate, the plan the page
receives and the verbatim preview. Not proven here: the generated wrapper driving a real installed
app (a real-app run is the missing proof).

**Executed (2026-10-30, installed app).** `tests/fixtures/appCli-real-app.row2008.mjs` against `/Applications/Orvlet.app`: the real generator service and guarded write port
wrote `calculator-cli` and its SKILL.md; the app's agent loaded the skill with the `Skill` tool, asked
permission for `./.orvlet/app-cli/calculator-cli open`, and the wrapper started a real
`/System/Applications/Calculator.app` process (PID 13460) which was closed afterwards. The model is
scripted. That run drove the service directly; the Settings entry above is proven by
`tests/fixtures/app-cli-settings-real-app.row2008.mjs` (see Verification below).

`packages/services/test/appCliService.row2008.test.ts` proves the Host-facing service: preview equals
the written bytes, files land under the given project, and a missing or relative project path writes
nothing. `packages/ui/test/appCliSection.row2008.test.tsx` proves the Settings section against a fake
service (preview, the preview-before-generate rule, written paths, the no-project and remote
states) and `packages/ui/test/settingsStructure.test.ts` proves the section is listed under Tools.
The real-app fixture opens Settings > Tools > App CLI in an isolated Orvlet profile, fills the form,
previews, generates, and checks the two files on disk.

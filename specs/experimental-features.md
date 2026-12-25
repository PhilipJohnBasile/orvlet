# Experimental features

## Goal

Settings → **Experimental** (`experimental`, Agent capabilities, after Evaluations) lists the
features that are still in beta or experimental and lets the user switch each one on or off, like
Codex's `/experimental` list. Every row switches a real feature: the list is built only from
`EXPERIMENTAL_FEATURES` in `packages/shared/src/experimental-features.ts`, and each entry names an
existing settings key that code already reads.

## Features

| Row | Settings key | Default | What reads it |
| --- | --- | --- | --- |
| Dynamic workflows (Beta) | `dynamicWorkflowsEnabled` | on | `resolveDynamicWorkflowClientConfig` in the Host (`packages/services/src/node.ts`): off hides `/workflow`, the workflow tools and the workflow skill (`specs/dynamic-workflows.md`, "Availability"). |
| Fast file search (ripgrep) (Experimental) | `nativeSearchEnhancementsEnabled` | on | The Host passes it to the agent runtime as `nativeSearchEnhancementsEnabled` when a session starts (`packages/services/src/node.ts`, `remoteWorkspaceServiceCollection.ts`): off drops the bundled ripgrep search prelude. |
| Additional workspace tools (Experimental) | `experimentalWorkspaceTools` | off | The workbench shows Agent office, Career workspaces, Rooms, Work chat, Taste profile, Whiteboard and Lessons when the user enables this switch. |

Visibility affects launchers, workspace navigation, saved tab rendering and tool-specific Settings. Turning the switch off preserves saved boards, sessions, profiles, tab ownership and project records. Turning it on shows them again. Existing conversation answers and the feature walkthrough remain readable.

**Close other tabs** and **Close all tabs** apply only to tabs visible in the
current workspace and task when the action starts. While Additional workspace
tools is off or before the first settings snapshot, the panel keeps Whiteboard,
Work chat and Agent office tabs open and out of Recently closed.
Enabling the switch reveals the original tabs with their existing owners. The
panel ignores a command from a previous workspace, remote session or task.
A delayed close can remove only the tab it originally selected. No stored data
is migrated.

## Ownership

- The settings service owns each value. Experimental and any other page that offers the same switch write one key through `useSettings().update`. Subagents → Workflows and Terminal → Search share their switches with Experimental. Additional workspace tools is configured in Experimental.
- A key that the managed settings file sets (`specs/managed-policy.md`) shows as locked with
  "Set by your administrator" and cannot be switched.
- No entry may be added without the code path that reads its key. A test asserts every entry's key is
  a boolean setting in the settings schema.

## Verification

- `packages/ui/test/hiddenSidePaneTabs.row3366.test.tsx` checks both bulk close
  actions across visibility changes, initial settings load and owner changes.
- `packages/ui/test/experimentalSection.test.ts`: renders the section in JSDOM with the real
  settings service on a temporary home folder, switches Dynamic workflows off and checks that the
  stored value is false and that `resolveDynamicWorkflowClientConfig` (the Host's gate) now reports
  the feature disabled; switches it on again; checks every registry key is a boolean settings key.
- The private desktop acceptance test for row 3366 uses a disposable project.
  Start with the shipped default, record a task for Agent office, a career goal,
  a lesson, a Rooms topic, a Work chat channel, a Taste preference and a board
  drawing. Compare the files and the task behind the office after hiding the
  tools, closing visible tabs, quitting and restarting, and turning the feature
  on again. Verify the saved data through the UI and keep unrelated settings
  unchanged. Agent office is a view of its task and has no separate data file.
  Repeat with Taste paused and active. The visibility switch never changes that
  choice. When active, the per-session journal can refresh on task load. Check
  the applied preferences and preserve the unrelated history entry in both runs.

# UI redesign, phases 0 and 1 (rows X-1, P0-1..P0-3, P1-1..P1-5)

Source plan: `docs/design/workshop-2026-10-31/` (README, `04-information-architecture.md`, `06-plan.md`). Owner approved
the plan on 2026-10-31. Rule for every step: **no stored setting is renamed, reset or dropped**; a step moves or adds a
control and keeps its key (`specs/settings-structure.md`). The classic layout stays for one release behind `uiLayout`.

## X-1 Layout switch (`uiLayout`)

`uiLayout` is an app setting: `"classic"` (the 53-section Settings and today's first run) or `"new"`. The default is
`"classic"` until phase 3 flips it. The value is read without a restart: the Settings UI and the first-run flow read it
from the same app-settings snapshot every other setting uses. The switch is a row on the Settings Advanced page
(P0-3) and the palette command "Switch to the new layout" / "Switch to the classic layout". An invalid stored value
reads as `"classic"`.

## P0-2 Retired-section redirect map

`packages/ui/src/lib/settingsRedirects.ts` holds `SETTINGS_SECTION_HOMES`: for every `SettingsSectionId` the home it has in
the new layout (one of the six Settings pages `general | appearance | privacy | keyboard | advanced | about`, or a surface:
Models, Capabilities, Studio, Schedules, Remote, or an in-context place: composer, pane, project, status bar, palette, or
"automatic"). The table is typed `Record<SettingsSectionId, SettingsHome>`, so a section id that has no home fails to compile.

`resolveSettingsDeepLink(id, layout)` answers where a saved deep link, stored last-section or command naming `id` opens:
in the classic layout the section itself; in the new layout its home, never an empty page. Unknown ids resolve to the
`general` page. Unit test: every id in `SettingsSectionId` resolves, every home is a known page or surface.

Consumer: when the Settings page opens in the new layout, a saved deep link (the stored last section or a requested section) whose home is one of the six pages lands on that page's section (`newLayoutLandingSection`: hooks, sidecars, audit log, diagnostics and the other Advanced items open Advanced; shortcuts, privacy and what's new keep their sections); a section whose home is a surface that does not exist yet stays where it is. It applies once, when the layout setting first loads. Real app: `tests/fixtures/settings-redirect-real-app.rowP02.mjs`.

## P0-1 Settings and palette search

Cmd+K lists every setting by name: each result shows its current value, changes it inline when it is a switch or a choice,
and otherwise opens its current page. The result list is built from the settings registry (every key the registry exposes),
so a new setting appears without editing the palette.

## P0-3 Advanced page

One flat, searchable Settings page, `advanced`, lists Local API server, Hooks, Sidecars, Audit log, Memory, Insights, Diagnostics, Experimental,
Share setup, Agent defaults and Keyboard shortcuts. Each row is one line with a switch or a link to the existing control; the
control keeps working as before.

The page exists as the section `advanced` (Basics group): rows are `engineApi`, `hooks`, `sidecars`, `auditLog`, `memory`, `insights`, `diagnostics`, `experimental`, `shareSetup`, `agentBehavior` and `shortcuts`, each opening the existing page. Memory (row 2958) and Insights (row 2589) were added after the first list because the new layout moved them off the sidebar; their homes in `SETTINGS_SECTION_HOMES` stay their in-context surfaces (composer Memory popover, palette Project insights), and the Advanced row opens the full section as a single section, as every surface section does when opened directly. The other rows' homes are the Advanced page itself, except Keyboard shortcuts, whose home is the Keyboard page. A search box filters rows by title and description. The `uiLayout` select that P0-3 originally placed here is gone with the classic layout (P6-3, `specs/ui-in-context-settings.md`); the Advanced page is the only settings layout. Real app: `tests/fixtures/settings-advanced-real-app.rowP03.mjs`.

## P1-1 Single-card welcome

A fresh profile shows one Welcome card with the privacy sentence ("Orvlet runs on this Mac. Your chats and files stay on it
until you add a cloud model or turn on a connection yourself. There is no telemetry.") and one primary button, **Get started**.
Escape or Skip records `settingsSyncFirstRunPromptHandled` and shows the empty workspace. Profiles that already have the flag
skip the card. The old dialog's "Choose models and providers in Settings" tip is removed in the new layout.

Implementation: `onboarding/WelcomeCard.tsx` replaces the first screen of `OnboardingDialog`; Escape calls the existing close
action that records the flag; Get started opens the Your Mac step (P1-2), whose Skip for now closes it the same way. The other
routes sit under a closed **More options** disclosure as quiet ghost rows: **Set up agents and projects** (row 3197), **Bring in
chats from other agents** (the existing import wizard), **Tailor Orvlet to how I work** (row 3023) and **Use an API key** (the
existing runtime view). The calm retune (2026-12-13) removed the setup-profile choice from the card (the Train tab's Install
profile card is its home, `specs/onboarding-setup-profiles-row-2432.md`) and the icon's drop shadow. A footnote says training
tools can be added later in Models; when local training is unavailable in the current host (`platform.trainAndExport` absent,
such as in the native `OrvletMac` WKWebView shell or plain browser) the footnote is omitted, so the card makes no claim the host
cannot keep. Real app: `tests/fixtures/welcome-card-real-app.rowP11.mjs`.

## P1-2 Automatic first model (depends on row 2760)

On a fresh profile the app reads this Mac's memory and chip locally, shows the recommended build with its size and speed
and downloads it on one click with progress and cancel. Until row 2760 lands, the recommendation uses the existing fit verdict.

Implementation: `shared/first-model-recommendation.ts` (pure; four ready builds from Qwen3 0.6B to 14B, the largest measured on this exact Mac that stays within 40 percent of memory and passes the run plan of row 2760 with a 75 percent budget, else the largest that fits, else a cloud suggestion; the recorded measurements are machine-specific and never reused on another chip or memory size). The catalog has published file sizes and no KV geometry. The run plan does not guess a cache, so unknown KV is not the "no room" sentence. A build is eligible when its published size is at most 40 percent of memory, that size plus the run plan's runtime allowance fits the 75 percent budget, and `planModelRun` does not refuse the download for disk. A Mac that cannot hold the smallest build plus that allowance, or whose memory could not be read, is offered a cloud model. A disk that cannot hold the download plus the run plan's headroom gets the free-disk sentence. `onboarding/useFirstModelSetup.ts` and `FirstModelCard.tsx` (the Your Mac step after Continue: the chip name and memory read locally on a "This Mac" line, the recommended build with its size, Get it when `providerSettingsService.getOrvletEngineState()` reports the built-in Orvlet Engine is available, progress, Cancel, Use a cloud model, Skip for now). When the built-in Orvlet Engine is unavailable in the current build or shell, `FirstModelCard` omits Get it, explains that local engine downloads are not available in this build, and promotes Use a cloud model to the primary button. Speed is never shown unless measured. After an explicit click on Get it completes the download, `useFirstModelSetup` ensures the Orvlet Engine provider and model entry are ready and `FirstModelCard` calls `requestComposerModelHandoff` so the composer switches to the downloaded model without leaving the user on an unselected draft. Real app: `tests/fixtures/first-model-card-real-app.rowP12.mjs`.

## P1-3 Queued first message

A message sent while the first model downloads is queued and runs when the model is ready; the answer appears in place.

Implementation: `v4/composer/firstMessageQueue.ts` is the pure queue (hold, send once ready, return the text to the composer on cancel or failure; unit-tested). `FirstModelCard.tsx` shows a message field and Queue button while the first download is starting or running: the text is held on the card, and when the download reaches ready the card asks the shell to open the first task with that text already submitted (`requestStartSuggestedTask`), so the answer appears in the new task. A failed or cancelled download returns the text to the field; nothing typed is lost. `packages/ui/test/firstMessageQueue.rowP13.test.tsx` covers the ready, failed and cancelled transitions with the real component, and `tests/fixtures/queued-first-message-real-app.rowP13.mjs` proves it in the app with a real Orvlet Engine download and a scripted chat provider.

## P1-4 Starter prompts and one-time tips

Starter prompts appear on an empty first task: capability starters (review uncommitted changes, the built-in browser, several models) where each applies, then generic ones, as specified in `specs/prompt-suggestions.md`. Tips appear once on the first `/`, `@` and first tool request; each is
dismissible and never returns. Which tips were shown is stored locally.

Implementation: `v4/composer/starterPrompts.ts` (capability and generic starters, tip texts, a local once-only store under `orvlet-tips-shown:v1`), `ProjectPromptSuggestions` shows the starters in the slots the specific chips leave free, `ComposerOneTimeTips` shows the `/` and `@` tips on the first keystroke in the composer and the tool tip on the first permission panel. Real app: `tests/fixtures/starter-prompts-tips-real-app.rowP14.mjs`.

Chip-row resolution (2026-11-04): the row is the one row of `specs/prompt-suggestions.md` with its single cap of four chips. Web-page, project-file and connected-app chips keep their places and balance; starter prompts fill only the slots left free, in `STARTER_PROMPTS` order, and never displace a specific chip. On an empty first task (a workspace with nothing specific beyond the README chip) three starters appear after it, which is the case this row and its real-app fixture cover; which starters depends on what is available (`specs/prompt-suggestions.md`). Evidence: the first P1-4 implementation (48db19940, 2026-11-01) showed starters only when nothing specific was suggested, which never fired because the project suggestions always include a README chip; ff529912c then put starters first under a five-chip cap without amending the row-873 contract (`specs/prompt-suggestions-connected-apps-row-873.md`, c2f97d965, 2026-10-06) or its tests, and P6-3 (c59f1b623) made that unconditional when the classic layout retired. The starters-first, five-chip wording is superseded by this paragraph; the design source (`docs/design/workshop-2026-10-31/03-first-run.md`, step 3) frames the starters as first-run prompts, not as a permanent displacement of connected-app chips.

## P1-5 First-run acceptance fixture

A real-app run on a fresh isolated profile reaches a first answer with zero Settings visits. A scripted model stands in for
the download.

## Phase 2 and 3 (rows P2-2, P3-1, P3-3; the rest follow)

**P2-2 Picker readiness.** See `specs/model-picker-visibility.md` "Readiness": ready providers first, providers with no API key
under a collapsed "Not ready (N)" submenu, and a footer that ends with "Get more models…" then "Manage models".

**P3-1 Capabilities sheet.** In the new layout (`uiLayout: "new"`), opening any capability page (Plugins, Skills, Commands, MCP
servers, MCP apps, Connectors, Extensions, Subagents, Coding agents) shows one **Capabilities** tab list instead of the
53-entry Settings nav: those pages in that order (`settings/capabilitiesSheetModel.ts`, `CAPABILITY_SECTION_IDS`),
each rendering its existing section component, so every control works as before and no stored setting changes. A page the
platform does not offer is left out. In the classic layout, or on any other page, the nav is unchanged. Merging Agent
profiles, subagents, external agents and the user's bot into one list (P3-2) is not part of this step.

**P3-3 Manage links.** In the new layout the composer's `+` menu ends with **Manage capabilities…**, which opens the
Capabilities sheet on Plugins. The `/` list ends with the same link as the app command `/capabilities` ("Manage capabilities…"; it opens the sheet and inserts no text). Real app: `tests/fixtures/slash-manage-capabilities-real-app.rowP33.mjs`. Type-ahead **Add** of catalog items from the `/` list is not built.

Tests: `packages/ui/test/capabilitiesSheet.rowP31.test.ts`, `packages/ui/test/modelReadiness.rowP22.test.ts`; real app:
`tests/fixtures/capabilities-sheet-real-app.rowP31.mjs`, `tests/fixtures/model-picker-readiness-real-app.rowP22.mjs`.

**P2-3 Compare from the picker.** The model picker's footer has **Compare with…** (after Get more models…). It opens Settings on
Compare models with the current model already checked in the New comparison form: the model id (`providerId/modelId`) is
handed over once through session storage (`lib/comparePreselect.ts`) and applied when the model is among the configured
choices. Nothing is created or called until the user checks a second model and starts the comparison. Tests:
`packages/ui/test/comparePreselect.rowP23.test.ts`; real app: `tests/fixtures/compare-from-picker-real-app.rowP23.mjs`.

**P2-1 Models sheet.** In the new layout, opening any model page (Local models, Model library, Model settings, Compare models,
Evaluations) shows one **Models** tab list instead of the 53-entry nav: On this Mac (Local models), Get models (Model library),
Connections (Model settings), Compare (Compare models) and Evaluate (Evaluations), in that order
(`settings/capabilitiesSheetModel.ts`, `MODEL_SECTION_IDS`). Each tab is its existing page, so every control works as before
and no stored setting changes; the pages keep their current titles. The model picker's **Manage models** already opens Model
settings, so it lands in this sheet. Engine API and the other pages stay where they are until a later phase. The classic layout
is unchanged. Test: `packages/ui/test/capabilitiesSheet.rowP31.test.ts`; real app: `tests/fixtures/models-sheet-real-app.rowP21.mjs`.

**P3-2 One Agents tab.** The Capabilities sheet lists **Agents** as one tab (its section is `subagents`; the nav calls it Agents)
instead of separate Subagents and Coding agents entries. The tab opens with **one list** (`AgentsOverviewSection`): the user's bot,
every agent profile and subagent, and every external coding agent, each row with its kind. Every editable row opens the **same edit
form** (`AgentEditDialog`) with the same fields in the same order: Name, Description, Instructions, Enabled. The instructions field
holds the kind's own text (a profile's system prompt, the bot's goals, an external agent's command line), and the form's save calls
the same service the kind's page calls (the subagents service, `IDotService.saveProfile`, the external-agent service), so nothing is
renamed, reset or dropped. Below the list the unchanged agent pages stay as the full editors: Subagents (agent profiles and
subagents), Coding agents (external agents) and Bot (section `dot`). A saved link to Coding agents or Bot opens the same tab; the
built-in profiles and built-in external agents are listed but read-only, as before. Test:
`packages/ui/test/capabilitiesSheet.rowP31.test.ts`; real app: `tests/fixtures/agents-tab-real-app.rowP32.mjs` (one list with the
bot and a user profile, the same four form fields on both, and each save written to that kind's own file).

# In-context settings

## P4-1 Terminal header menu

The terminal panel toolbar has a "Terminal settings" button (`TerminalHeaderSettingsMenu`) opening a popover with the terminal font
family and "Keep terminals running after quit". It reads and writes the same keys as Settings → Terminal (`terminalFontFamily`,
`terminalKeepRunningAfterQuit`) through `settingService`; no key is renamed, reset or dropped. Turning keep-running off while
background shells exist asks first and then ends them, as the Settings control does. Font values are trimmed; empty means default.
Row 2942 redirect: with `uiLayout` "new", opening Settings > Terminal (rule `redirectsToTerminalMenu`) writes the last-section memory as General,
leaves Settings and raises a one-shot request (`terminalSettingsRequest.ts`). `App` opens the terminal panel through the existing toggle
when it is closed; the header menu consumes the request on mount or at once and opens its popover. The Settings section component stays
for unredirected deep links. Fixture `tests/fixtures/terminal-settings-redirect-real-app.row2942b.mjs` (written, not run).

Status: PARTIAL. Unit tests cover the pure rules; the real-app fixture `tests/fixtures/terminal-header-menu-real-app.rowP41.mjs`
is written but not run.

## P4-4 Usage chip

The status-bar cost chip (`data-status-bar-usage`, still the `cost` item, so the stored item
list is unchanged) is a popover trigger that renders the existing `AppUsagePanel` (the same
component as Settings > Usage, session explorer included) above the bar. It shows the recorded
cost, or "Usage" when the task has none, so the view is always reachable while the item is on.
The Settings Usage page stays in the classic layout; no setting key changes. PARTIAL until a real-app run.

Row 2945 redirect: with `uiLayout` "new", opening Settings > Usage (any deep link that `resolveSettingsDeepLink` maps to the `statusBar`
surface, rule `redirectsToUsageChip`) writes the last-section memory as General, leaves Settings (`onBack`) and raises a one-shot request
(`usageChipRequest.ts`) that opens the usage chip popover; the chip consumes it on mount or at once. It opens only while the cost item is
on in the status bar. Classic is unchanged. Only the usage section is redirected; no generic surface bus exists, so other surfaces still show
their section with a note. Fixture `tests/fixtures/usage-redirect-real-app.row2945b.mjs` (written, not run).

## P4-3 Composer tool popovers

A "Tool settings" button (`V4ComposerToolSettings`) next to the Computer Use entry opens a popover with switches for Web search
(`webSearch.useProviderSearch`), Computer Use (`computerUseEnabled`, hidden for remote workspaces), Browser (the bundled Browser Use
plugin, `browser-use@orvlet-plugins-official`, the same plugin store Settings > Browser uses), Browser memory
(`browserMemoryEnabled`) and Memory (`memoryEnabled`), each with a "More in Settings" link. Same keys, defaults and plugin as the
Settings pages; no key is renamed or dropped. Toggling only enables a tool: permission is still asked at first use by the existing
approval flow, and the panel says so. Turning Computer Use on while Accessibility is not confirmed shows
"needs permission" under its row at once with an **Open settings** link (specs/computer-use.md, "Composer entry"). The Browser row is `ComposerBrowserUseRow` in the same popover. Real app:
`tests/fixtures/composer-tool-popover-real-app.rowP43.mjs`.

## P4-2 Project menu settings

The sidebar project menu (local projects only) lists "Git & worktrees", "Project folders", "Environment" and "Instructions & rules"
(`ProjectSettingsMenuItems`, rules in `projectSettingsEntries`). Each opens `ProjectSettingsDialog` on that tab, with the four
existing Settings sections (`git`, `projectFolders`, `environments`, `instructionsRules`) mounted for the project whose menu was
used: the dialog gets that project's `workspacePath`, identity, purpose and label, not the active workspace. Every control and every
stored value stays what it was and stays scoped to that project (a folder added in the dialog is written to that project's folder
file). No key is renamed or dropped and the Settings pages stay. Remote projects show no entries. "Instructions & knowledge…"
keeps its existing dialog. The classic layout is unchanged. Real app:
`tests/fixtures/project-menu-settings-real-app.rowP42.mjs`.

## P5-1 Schedules in the sidebar

The sidebar's calendar-clock shortcut (`data-testid="automations-open"`, pinned shortcut id `automations`) is now named
"Schedules" (tooltip and accessible label, message `workspace.openSchedules`; rule in `schedulesSidebarEntryState`). It opens the
existing Automations main view (`AutomationsSection`), so the list, create/edit, run and status actions and their data are the same
as before; nothing is copied. The shortcut id, stored sidebar customization and the Settings > Automations section are unchanged
(no redirect map yet).

Status: PARTIAL. The view is the existing main-area Automations view, not a sheet; unit test covers the entry rule; the real-app
fixture `tests/fixtures/schedules-sidebar-real-app.rowP51.mjs` is written but not run.
## P5-2 Remote sheet

The sidebar footer app menu (the "Orvlet" button next to the settings gear) has a "Remote & channels" item that opens one sheet
(`RemoteSheet`, `packages/ui/src/v4/remote/`) with two tabs: Remote control and Messaging channels. The tabs mount the existing
`RemoteControlSection` and `MessagingChannelsSection` unchanged, so data, actions and stored keys are the same and the Settings pages stay.
Tab rules live in `remoteSheetModel.ts`.

Status: PARTIAL. Unit tests cover the tab rules; the real-app fixture `tests/fixtures/remote-sheet-real-app.rowP52.mjs` is written but not run.

## P6-2 Migration banner

The one-time "Settings have moved" notice is retired. `WorkspaceSidebarFooter` does not mount it, on a fresh profile or an existing one.
`settingsMigrationBannerDismissed` stays in `AppSettings` and is not cleared. The show rule remains for the stored flag; nothing in the
workspace calls it.

Status: the notice is not shown. Fixture `tests/fixtures/migration-banner-real-app.rowP62.mjs` checks that the banner is absent.

## X-1 Layout switch

`uiLayout: "classic" | "new"` already exists (`specs/ui-redesign.md` X-1: `AppSettings`, validated, `normalizeUiLayout`; unset or invalid reads as
`classic`, default `classic` until phase 3). X-1 here adds the user-facing switch and makes the in-context components honour it. Settings > General has a
"Navigation layout" row (`UiLayoutRow`, `data-testid="ui-layout-select"`); the choice persists through the settings service and applies live via
the shared settings store, no restart. No stored key changes.

`new` shows the in-context entries (terminal header settings menu, project menu settings items, composer tool settings popover, "Remote & channels"
in the footer app menu). The migration banner is retired and is not shown in either layout. `classic` hides the in-context entries, so the Settings page stays their only home.
Rule: `showsInContextEntries` (`packages/ui/src/v4/uiLayoutModel.ts`). Not switched in either layout: the status-bar usage chip and the "Schedules"
label (they replace existing UI rather than add an entry).

Persistence (row 2957): `tests/fixtures/ui-layout-persist-real-app.row2957b.mjs` sets Classic, quits and relaunches the same profile and checks it
still reads Classic with the in-context entries hidden, then back to New (written, not run).

Note: the default is `classic` (existing contract), so a profile sees the in-context entries only after choosing New until phase 3 flips the default.

Status: PARTIAL. Unit tests cover the rule; `tests/fixtures/ui-layout-switch-real-app.rowX1.mjs` is written but not run. Removing the switch is P6-3.

## P6-1: six-page Settings (new layout)

When `uiLayout` is `"new"`, the Settings nav lists exactly six pages: General, Appearance, Privacy & data, Keyboard, Advanced, About. The classic layout keeps its 53-section nav unchanged.

- A page stacks the existing section components whose home (`SETTINGS_SECTION_HOMES`) is that page, in one scrollable page with a heading per section when it holds more than one (`sectionsForNewPage` in `settingsRedirects.ts`; entry sections in `NEW_PAGE_ENTRY_SECTIONS`). No stored setting changes.
- Sections whose home is a surface are not in the nav. Opening one (palette, project menu, deep link, last-section memory) still shows that section as a single section with a note naming its new home, so nothing is a dead end. Capability sections keep the P3-1 Capabilities tab list while open.
- A retired id that is stacked on a page (for example `hooks`) opens that page and scrolls to the section.
- Proof: unit test "P6-1: every previous section id is reachable" in `packages/ui/test/settingsRedirects.rowP02.test.ts`; real-app fixture `tests/fixtures/settings-six-pages-real-app.rowP61.mjs` (written, not run).

Status: PARTIAL pending a real-app run. The nav does not yet navigate to surfaces themselves (it shows the section with a note); the "Personalization" and other composer-surface sections are therefore still reached through the single-section view.

## P6-3 retirement (Classic layout)

The `uiLayout` switch is retired. Everyone gets the new layout.

Removed:
- The Classic option and its switch rows: Settings > General "Navigation layout" (`UiLayoutRow`) and the Settings > Advanced "Layout" row.
- The classic 53-section Settings nav branch is no longer reachable: `normalizeUiLayout` always returns `"new"`, so the six pages, the Capabilities/Models tab lists and the retired-id redirects are unconditional.
- The `uiLayout` gating in the in-context components (`useIsNewLayout`, `showsInContextEntries`, composer tool settings popover, "+"/"/" capability links, terminal header menu, project menu items, footer "Remote & channels", migration banner, one-time tips, starter prompts, onboarding welcome card). They render unconditionally.
- Classic-only tests (the "classic keeps the section" redirect test, the `showsInContextEntries` classic cases, the classic assertions in `settingsSearch`) and the `ui-layout-switch` fixture and `UiLayoutRow` (row X-1).

Stays:
- Every section component (they are the page content) and `resolveSettingsDeepLink` with `"classic"` as a pure function.
- The stored `uiLayout` key stays in `AppSettings` and in validation as a tolerated legacy value (`"classic" | "new"`); it is never deleted or rewritten. It is ignored at read time: a stored `"classic"` reads as `"new"`, as does a missing or invalid value.

Status: PARTIAL pending a real-app run; `tests/fixtures/classic-retired-real-app.row2950.mjs` is written, not run.

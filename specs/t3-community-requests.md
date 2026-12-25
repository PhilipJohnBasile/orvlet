# T3 Code community requests: four small reading and density settings

Status: implemented. Source requests: [T3 Code](https://github.com/pingdotgg/t3code) discussions
[#10769](https://github.com/pingdotgg/t3code/discussions/10769) (assistant reply size),
[#10925](https://github.com/pingdotgg/t3code/discussions/10925) (full-width composer),
[#7546](https://github.com/pingdotgg/t3code/discussions/7546) (ignored files) and
[#17319](https://github.com/pingdotgg/t3code/discussions/17319) (compact sidebar rows). All four are
small, local preferences with no network or model work.

The preferences live in `appearancePreferences` (`packages/shared/src/appearance-preferences.ts`),
so they survive restarts with the other appearance choices and are applied immediately by
`applyAppearancePreferences` as root attributes:

| Preference | Default | Root attribute / variable |
| --- | --- | --- |
| `assistantFontSize` (px, 12-20) | absent (interface size) | `data-assistant-font-size`, `--assistant-font-size` |
| `fullWidthComposer` | off | `data-full-width-composer="on"` |
| `compactSidebarRows` | off | `data-compact-sidebar-rows="on"` |
| `showIgnoredFiles` | off | `data-show-ignored-files="on"` |

## 1. Assistant reply size

Settings → Appearance → **Chat and sidebar** → **Assistant reply size** is a 12-20 px control with
**Reset**. The wrapper of each assistant reply (`data-assistant-reply` in
`packages/ui/src/v4/ConversationRowView.tsx`) receives the `--text-ui-*` and `--ui-font-size` tokens
for the chosen size, so only assistant prose, headings and inline links change. User messages, tool
call cards, code-block fonts, the interface size and the transcript width stay as they were.
Applying the value updates open transcripts live; Reset removes the stored value and returns the
reply to the interface size.

## 2. Full-width composer

Settings → Appearance → **Full width composer** makes the composer dock
(`data-v4-composer-dock-content`) use `width: 100%` with no maximum. The message column keeps the
**Transcript width** preference, and the status-panel offset still applies, so the composer uses the
available conversation pane rather than the centered message column. Turning it off returns the
previous responsive width.

## 3. Show ignored files

The Files panel drops rows reported ignored by Git (and Git's internal `.git` directory) unless **Show ignored files** is on. The toggle
lives in the Files panel's `…` menu and in Settings → Appearance; both write the same preference.
When on, ignored files and directories appear with the existing **Ignored** Git status label, and
the Files search and `@` picker include ignore-matched entries. Git status data and the All/Changed
switch are unchanged: the toggle only decides which rows are drawn.

For file search (`.orvletignore` / `.gitignore` candidates), the include mode uses a separate index
key, so switching the toggle cannot reuse an index from the other mode. The existing VCS,
dependency/cache directory exclusions and the secret-file guard (`.env`, `.env.*`, binary
suffixes) still apply; revealing ignored files never widens what an agent may read. Opening a file
still goes through the normal read/permission path.

## 4. Compact sidebar rows

Settings → Appearance → **Compact sidebar rows** shortens task rows in every sidebar section from
the 28 px card row to a 24 px single-line row (`data-grouped-task-key`/`data-task-item-key`).
Titles, the status dot, the project badge, the relative time, the hover card and the task header
keep their information. The virtualized lists measure the painted row again, so scrolling and
keyboard navigation stay aligned.

## Verification

- Unit: `pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/t3-requests.w170.test.ts`
  and `pnpm exec tsx --test packages/services/test/fileSearchIncludeIgnored.w170.test.ts`.
- Real Electron: `tests/fixtures/t3-community-requests-real-app.w170.mjs` on a disposable profile,
  a scripted loopback model and a Git fixture with an ignored file and directory. It measures two
  reply sizes, the composer/message widths, the sidebar row height and the ignored tree, then
  relaunches on the same home to prove all four choices persist.
- Not run: no packaged/release build; the source desktop package is used, as in the other fixtures.

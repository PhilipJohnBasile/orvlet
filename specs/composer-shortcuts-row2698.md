# Composer location shortcuts (row 2698)

What: three registered, rebindable, composer-scoped shortcuts, listed in Settings > Shortcuts (group Tasks):
`composerOpenWorktreePicker` (Ctrl+Shift+W), `composerOpenBaseBranchPicker` (Ctrl+Shift+B), `composerToggleShellMode` (Ctrl+Shift+S).
They answer only while the cursor is in the composer input, so no global key changes.

- Worktree (Ctrl+Shift+W) opens the existing "Continue in a new worktree" dialog for the open task
  (toast when there is no task).
- Base branch (Ctrl+Shift+B) opens the same dialog with the new **Base branch** picker focused. The
  picker lists the project's local branches and "Current HEAD"; the chosen branch is passed to
  `createWorktree` as `baseRef`, so the new worktree starts there. Uncommitted changes can only be
  brought when the base is HEAD, so that checkbox is disabled for another branch.
- Shell mode (Ctrl+Shift+S) toggles a composer mode (`v4-composer-shell-mode`, `aria-pressed`,
  `data-shell-mode=on|off`). While it is on, the next message is sent as `!<text>`; the existing
  composer rule then runs it as a shell command, asks for approval and joins the output to the
  conversation. A slash command or an already `!`-prefixed message keeps its own meaning.

## Ownership

- `packages/ui/src/v4/composer/composerLocationShortcuts.ts`: key resolution and the three actions.
  Worktree and base branch go through `requestContinueInWorktree`; shell mode dispatches
  `orvlet:toggle-composer-shell-mode`, which the owning composer answers.
- `packages/ui/src/v4/composer/V4ComposerShellModeButton.tsx`: the toggle.
- `packages/ui/src/v4/ConversationComposer.tsx`: shell-mode state, the event listener and the `!`
  prefix at send time.
- `packages/ui/src/v4/ContinueInWorktreeDialog.tsx`: branch list (`getLocalBranches`) and the
  `baseRef` passed into `runContinueInWorktree`.

## Executed

- `pnpm exec tsx --test test/composerLocationShortcuts.row2698.test.tsx` (packages/ui): 3 pass
  (registration and no default clash; key resolution and rebinding; worktree and base-branch dialog
  requests and the shell-mode event).
- Real Electron fixture `tests/fixtures/composer-location-shortcuts-real-app.row2698.mjs`: Ctrl+Shift+W
  opened the worktree dialog; Ctrl+Shift+B opened it with the Base branch picker focused, listed the
  local branches and created a worktree at the chosen branch's commit; Ctrl+Shift+S toggled shell mode
  and its message ran as a shell command with the output in the conversation; the keys did nothing
  outside the composer.
- `pnpm lint`, `pnpm check:english`, `pnpm architecture:check`: clean.

## Not run

- A base branch that exists only on a remote (local branches are listed; remote branches are not).

# Route restore that canonicalizes only on authoritative absence (row 2087)

Opening a saved location or deep link to a task (`packages/shared/src/route-restore.ts`):

- `found`: open it.
- `unavailable` (timeout, disconnect, other transport error): keep the link, do not rewrite the
  location, retry when the host reconnects (`createPendingRestore().onReconnect`).
- `absent`, only when the host answered with its not-found code (`classifyRestoreError`): fall
  back to the workspace (or the project when the workspace is unknown), dropping the task but never
  the workspace identity (`workspaceIdentity?.trim() || workspacePath`; remote identities are
  never merged by path).
- A newer navigation or `cancel()` supersedes a pending restore.

## In the app
`SessionSubscriptionErrorPanel` (shown when a task cannot be subscribed) classifies the error with
`classifyRestoreError`: only `sessionNotFound` is reported as "the host confirmed this task no longer exists";
a timeout or disconnect says the link is kept and offers Reconnect. The tab and link are never rewritten by
this path.

## Executed
- `pnpm exec tsx --tsconfig packages/shared/tsconfig.json --test packages/shared/test/route-restore.row2087.test.ts` (4 pass)
- `cd packages/ui && pnpm exec tsx --test test/sessionRestoreNote.row2087.test.tsx` (1 pass)

## Not run
- The desktop app keeps workspace tabs, not task URLs; no automatic retry on host reconnect or fallback to the workspace is wired (a reconnect event does not exist and hidden retries are not allowed).

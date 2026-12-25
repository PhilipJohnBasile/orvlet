# Resume a task when a usage limit resets (row 3181)

## Status of this change

Built: the pure rules (`packages/shared/src/resume-at-reset.ts`) and their wiring in the window:

- A turn that stops on a usage or rate limit is recognised by `isUsageLimitFailure`; the reset time comes
  only from what the provider reported (`readProviderRateLimits`, Retry-After else the soonest empty
  window). The task view shows **Resume at reset** with the time, or a manual **Resume** when none was
  reported (`packages/ui/src/v4/ResumeAtReset.tsx`).
- The setting **Settings → General → Resume tasks when a usage limit resets** is on by default; with it on
  the continuation is scheduled without a click, and the banner still offers Cancel.
- A continuation is stored per task keyed by `workspaceIdentity?.trim() || workspacePath` and task id in
  the window profile's local storage (`packages/ui/src/sidebar-tasks/resumeAtResetStore.ts`), so it
  survives relaunch. `ResumeAtResetClock` (mounted once in the app window) sends one ordinary follow-up
  when it is due, including an overdue one after a restart; a send failure is retried up to three times.
- Stop, a new message/run, archiving, settling and the banner's Cancel remove the continuation.
  **Snooze until the usage limit resets** remains the separate snooze action of `specs/settle-snooze.md`.

Proven in a real-app run with a scripted provider (`tests/fixtures/resume-at-reset-real-app.row3181.mjs`):
a limit stop with no reset time offered manual Resume, one with a reported reset was scheduled
automatically and sent nothing early, an overdue stored continuation was sent on relaunch, and Cancel
removed a scheduled continuation. The pre-resume usage-limit warning of row 2478 is unchanged.

## Intended behavior

- A run that stops on a usage or rate limit shows **Resume at reset** when the provider reported a reset
  time, **Resume** otherwise. Resume continues the task with one normal follow-up message; it never replays a
  tool call. A setting makes Resume at reset the default (then it is scheduled without a click).
- Offer a continuation only on an idle, writable task with an empty composer, no queued input
  and no interruption to resolve. Disable manual Resume while its command is pending and ignore
  duplicate activations. Keep any existing schedule visible and cancellable.
- The continuation is stored locally, survives a restart (overdue ones run at launch), shows a Cancel
  control, and is dropped if the user stops, sends, archives or settles the task.
- Local scheduling only: no extra network request and nothing is asked of the provider before the reset.

Verification: `packages/shared/test/resume-at-reset.row3181.test.ts` and
`packages/ui/test/resumeAtReset.row3181.test.ts`.

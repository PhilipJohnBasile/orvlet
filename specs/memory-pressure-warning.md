# Critical-memory warning

Ledger row 2773 (Claude Code 2.1.274 behaviour, clean-room). When the Mac's memory becomes critical Orvlet shows one
visible notification that names the biggest Orvlet processes and what to do, instead of letting tasks slow down or die
silently.

## Rule (`packages/shared/src/memoryPressure.ts`, pure)
- Critical = less than 8% of memory free, or less than 1 GiB free (system reading from Electron
  `process.getSystemMemoryInfo()`, kilobytes).
- One warning per squeeze: after a warning, no repeat for 30 minutes while it stays critical; once free memory is back
  above 15% the squeeze is over and the next critical reading warns at once.
- The text: "Memory is running low", the free memory, the three biggest consumers by working set (Orvlet host or agent,
  Orvlet window, Graphics, Orvlet main), and the steps: close tasks you are not using, unload a model on the Local
  models page, or quit and reopen Orvlet (tasks resume).

## Main (`packages/desktop/src/main/desktopMemoryWarning.ts`)
A one-minute timer started with the other bootstrap services reads memory counters and `app.getAppMetrics()`; a local
silent notification is shown when the rule says so. It reads counters only: no process is touched, nothing is sent or
logged beyond "shown". Disposed at quit.

## Verification
- `packages/shared/test/memoryPressure.row2773.test.ts`: thresholds, text, episode and cooldown behaviour.
- Not run before 2780: a real Electron run with a forced low-memory reading, and the Orvlet+ part (unload a named engine model from
  the warning, row 2780).

## Engine ledger (row 2780, Orvlet+)
When the on-device engine has a model loaded, the warning reads the engine's own status (`orvletEngine.state().status`:
model, weights bytes, key/value cache bytes, context tokens) and adds to the text what the engine holds. The notification
then carries up to two buttons, from `MemoryWarning.actions`:
- **Unload model** — `orvletEngine.unload()`.
- **Shrink context** — reload the same model with half the context (rounded down to 1024), offered only when the result
  is at least 2048 tokens (`shrunkContextTokens`).
After either action Main waits 1.5 s, re-reads free memory and shows a follow-up notification with the free memory
measured on this Mac before and after (`describeMemoryAction`), and logs `[memory-warning] action` with both figures.
Nothing is sent anywhere; the engine is only asked what it already reports. Without a loaded model the warning is the
2773 text with no buttons.
Acceptance only: `ORVLET_TEST_MEMORY_AUTO_ACTION` takes the first offered action (a native button cannot be clicked by a
test) and `ORVLET_TEST_MEMORY_FORCE_FILE` delays the forced reading until that file exists.
Verification: `packages/shared/test/memoryPressure.row2773.test.ts` (offers, text, shrink bounds, follow-up);
`tests/fixtures/engine-memory-warning-real-app.row2780.mjs` (real app + real engine + Qwen3.5-0.8B).

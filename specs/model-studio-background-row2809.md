# Background training that yields to interactive use (row 2809)

Train → New fine-tune → **Run training only while I am away** (default off) with an idle threshold (default 120 s, 2–3600).
Main reads `powerMonitor.getSystemIdleTime()` once a second (`sampleIdleSeconds` option, undefined when unreadable) while
`idleOnly` is on and a training job is active or held under a pause lease; when idle (or while `idleOnly` is off), no 1 s
timer runs. On-demand reads (`getBackgroundTraining`, `setBackgroundTraining`, job admission `assertAllowed()`, and
`powerMonitor` `resume`) sample `sampleIdleSeconds` directly so activity gating stays accurate with zero idle timers. While the
setting is on and idle time is below the threshold the user counts as active (`userIsActive`), and the training power policy
(`trainingPowerPolicy.ts`) unions that with the engine's battery/thermal/low-power/quiet policy: a running fine-tune is paused
through the runner (checkpoint + exact state), the job shows "Paused while you use the Mac…", `startTraining` is refused with the
reason, and when the user has been idle for the threshold the same job is resumed from its exact-state checkpoint
(`runTraining(... userResumed)`). The engine's own pause still holds a job after the user goes idle. A user Pause/Stop wins over
the automatic resume (existing lease rules). Settings persist in `<training>/studio/background.json`.

Not covered: pausing when the Mac is hot or on battery is the engine policy's existing job (Balanced and Quiet modes, row 1217);
this row adds the user-presence input and its UI.

## Verification
`tests/studio-background-row2809.test.ts` (pause, resume, refusal, union with the engine policy). Real run: receipt
`docs/parity-workstreams/receipts/n12-20261031/row2809/` (real app, real fine-tune, `caffeinate -u` to simulate input).

## Not run

- Battery and thermal pauses were not exercised on this Mac (AC power, nominal thermals); user-activity pause and exact resume were.

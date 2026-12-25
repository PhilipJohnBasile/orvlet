# Background training that yields to interactive use (row 2809)

Extends `specs/train-and-export.md` (Supervision, Exact resume) and
`specs/orvlet-engine-power-and-diagnostics.md` (the Engine's power policy). A fine-tune started as
**background** runs only while the Mac is idle and pauses when the user is active, the machine is hot or
it is on battery, then resumes from its exact-state checkpoint.

## Behavior

- **Opt in**: `startTraining` takes `background: true`; the job record carries `background`. Ordinary jobs
  are unchanged: only the Engine's `backgroundPaused` policy (row 1217) can pause them, exactly as before.
- **Idle source**: Main passes the system idle time (`powerMonitor.getSystemIdleTime()`, seconds since the
  last input) to the supervisor as `sampleUserIdleSeconds`. The power poll (500 ms) reads it with hysteresis
  (`nextUserActive`): input within 5 s means the user is active; 120 s without input means idle; in between
  the previous answer stands. A missing source, a thrown read or a non-finite value means "active": a
  background job never runs on a guess.
- **Idle timer gating**: the 500 ms power poll timer is armed only while a local fine-tuning job is active or
  waiting to resume under a pause lease (`powerPaused`), and is cleared immediately once idle so macOS App Nap
  is not inhibited. Starting, deferring, or resuming a job, receiving a power/activity update while work exists,
  or receiving a `powerMonitor` `resume` event reconciles and re-arms the timer automatically so paused jobs
  never miss a resume transition.
- **Start**: a background job whose conditions do not allow running starts as a **paused** job with the
  reason on it ("Paused: you are using the Mac. It resumes from its checkpoint when the Mac is idle, cool and
  plugged in."). No worker process is launched and no model is loaded until the conditions clear.
- **Pause**: while a background job runs, the poll pauses it through the normal `pause` command, so the
  worker writes a checkpoint and exits. Reasons: `user-active`, the Engine's own reasons when
  `backgroundPaused` is set, and, even in Performance mode where the Engine does not set that flag,
  `powerSource === "battery"`, `thermalState >= 2` (serious) and Low Power Mode from the policy's `conditions`.
- **Resume**: when no reason remains, the poll resumes only jobs it paused itself (a lease), through the
  existing resume path: the worker starts at the last checkpoint and verifies the full-state manifest, so
  resume is exact (optimizer, scheduler, RNG and data cursor) or reports an optimizer restart; it is never
  claimed exact silently. A pause checkpoint is written at the paused iteration, so no step is lost or repeated.
- **User wins**: an explicit **Pause** or **Stop** drops the lease and is never undone by the idle gate. An
  explicit **Resume** on a background job means "run now": the job's `background` flag is cleared and it
  stops yielding to the user (it still obeys the Engine's policy as any job does).
- **No new network, telemetry or hidden retries.** Idle time is read in-process; nothing leaves the Mac.

## Code

- Rules: `packages/shared/src/train-and-export/backgroundTrainingRow2809.ts`.
- Lease and gate: `packages/desktop/src/main/training/trainingPowerPolicy.ts`; wiring in
  `trainingSupervisor.ts` and `packages/desktop/src/main/index.ts` (`sampleUserIdleSeconds`).
- Test fixtures: fake trainer modes `exactState` and `stepLog` in `tests/fixtures/fake-train-python.mjs`.

## Executed

See the receipt `docs/parity-workstreams/receipts/p6-arch-20261030/row2809/README.md`.

## Not run

- No real macOS idle, thermal or battery observation: idle time, heat and power are injected fakes; the
  Engine's native thermal and battery sampling has its own evidence (`orvlet-engine-power-and-diagnostics.md`).
- The trainer is a fake process. Real MLX exact resume is covered by the existing row 1556 test, not re-run here.
- No Train page control for the background option and no real Electron run.

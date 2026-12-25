# Engine power policy for Local Host background workers

This is the row-scoped implementation specification for power-policy propagation to the Local Host. The existing power policy remains owned by Main's Orvlet Engine supervisor (`specs/orvlet-engine-power-and-diagnostics.md`). The Host owns its own indexing jobs and evaluation child processes.

## Policy delivery and ownership

- Main sends the latest runtime-validated `OrvletEnginePower` observation to every live Local Host over the existing private Main-to-Host process channel. A newly attached Host receives the current snapshot when one exists.
- A policy with `backgroundPaused: true` carries the Engine's reason codes. A clear event is sent when the observed Engine stops or fails. Absence of an observation means no power pause; a saved setting alone is not treated as a native observation.
- The Host Engine bridge owns no second policy calculation. It exposes the validated observation to Local Host services. A Host restart reconstructs policy only from a current Main observation.
- The message contains no credentials, model data, or workspace identity. It changes only Local Host background-job admission/pausing and does not reroute a workspace or session.

## Knowledge indexing

- Automatic knowledge watch refresh is background work. While `backgroundPaused` is true, new watch refreshes remain pending in the one existing knowledge job queue and do not enter the index runner.
- If a watch refresh is active when power pause begins, it is aborted before its complete index snapshot is published and retained for one catch-up run after resume. Existing generation/stale-result checks and per-collection index locks remain authoritative.
- A manual Reindex and other direct user requests remain foreground work and can run while background jobs are paused. The power gate does not alter filesystem permission, secret filtering, watch consent, workspace scope, or index publication rules.
- Resume releases the pending watch refresh. If the Host closes while paused, existing restart catch-up semantics remain in force.

## Evaluation runs

- A new evaluation Run request while the policy pauses background work fails before persisting or spawning a run and explains that Performance mode can allow the work to start.
- If a run was already active when the pause arrives, the Local Host evaluation owner suspends that run's process group on macOS. A later clear/resume event continues only a process this service suspended for power.
- Cancel and Host disposal first continue a power-stopped process group, then use the existing graceful SIGTERM and bounded SIGKILL lifecycle. This prevents a stopped child from becoming unresponsive to cancellation.
- Evaluation result rows and run identity remain owned by `EvaluationResultsRepo`; a pause does not fabricate a result, finish time, cancellation, or error. The run remains active until the CLI resumes and reports its existing JSON protocol.

## Verification boundaries

The existing knowledge queue remains the sole owner of pending, running and deferred work;
`whenIdle()` includes watch refreshes deferred for power. A manual-index test must observe its
published snapshot while paused, then clear the policy before waiting for all work to settle.
Evaluation lifecycle state stays in the existing service. Its Git worktree cleanup lives in a
cohesive helper with unchanged guarded Git and temporary-directory boundaries. The PDF module
owns discovery and construction of the default knowledge extractor; dependency injection remains
available for tests and custom Host behavior.

Focused behavior tests must prove policy snapshot delivery/clear, paused watch non-admission plus resume catch-up, foreground manual indexing during pause, evaluation start refusal, active child suspend/resume, and cancel while suspended. Existing native thermal sampling and decode pacing evidence stays separate. Packaged Electron acceptance is not claimed by service tests.

# Engine monitor acceptance

Row 676 covers the developer view of server logs and the loaded model. Qualification uses the
production `EngineMonitorTab` and `EngineLogTail` with the real Main supervisor and native Engine
in a disposable Electron profile. Main remains the process owner; no new state owner is added.

Required cases: stopped monitoring does not launch the Engine; a real model load, successful
generation, refused API request and unload appear in the live view; logs contain metadata but
not a unique prompt marker or token; text/level filtering and request-stats presentation work;
Follow changes read cadence; inactive tabs stop reads; one injected transport failure stops
polling until explicit Retry. The failure is fixture-owned; successful snapshots are never fabricated.

The isolated renderer supplies the same PlatformProvider boundary as the shipped interface.
Its settings read uses the fixture Main process's existing private setting service, which also
configures the real supervisor. This fixture does not qualify settings writes or live memory/power
reconfiguration; these controls retain their separate acceptance cases.

The fixture records the native binary hash, snapshots, rendered assertions and screenshot. It
does not claim installed-app navigation, actual Finder reveal, LAN sharing, CPU/GPU utilization,
or several simultaneously resident chat models. No status promotion until the fixture passes.

## Request-stats clock repair

Actual rendered acceptance exposed a UTC/local mismatch: the Recent requests table and ordinary
log lines used local time, but enabling Request stats restored the CLI formatter's UTC clock.
The UI must use its existing local-time formatter in both modes, including non-request entries
while stats is enabled. Only the shared request metadata body is reused; CLI formatting remains
unchanged. A fixed New York timezone regression covers request and non-request lines in both modes.

## Executed receipt

The final isolated Electron run passed on 26 Sep 2026 with binary SHA256
`ea6f7d5bb96a6dafe1f0ca7ed9d4db8f2e639dd8620be0d1f8447bb78a18abf9`.
Receipt and visually inspected screenshot:
`$TMPDIR/orvlet-engine-monitor-eKSpTL/{receipt.json,monitor.png}`.
The real model produced eight tokens; a separate invalid request returned 400. Both appeared in
recent requests and metadata logs. The loaded-model label cleared after unload. Text and level
filters, Request stats with local time, Follow cadence, inactive-tab suspension, injected read
failure and explicit Retry passed. Reveal dispatch captured the actual log path; Finder was not
opened. No prompt marker or API token appeared in monitor data or rendered text.

`tests/orvlet-engine-monitor.test.ts`: 14 passed, including the extended fixed-timezone regression.
Root typecheck and architecture passed. Scoped lint returned zero warnings/errors. Root lint had
86 baseline warnings plus one unused import in an unrelated in-progress worker fixture, later
reported fixed by its owner; a fresh aggregate gate is recorded in the ledger receipt.


## Committed read ownership

The monitor page and HUD each use one committed UI polling owner over the existing
`IProviderSettingsService.getOrvletEngineMonitor` contract. A read belongs to that owner's service,
visibility, log-follow configuration and lifetime. Unmounting, hiding the document or page, replacing
the service, and changing the log-follow configuration retire the old lifetime before another read
can publish. A delayed success or failure from a retired lifetime cannot change visible measurements,
clear a newer error or change cadence. No request is sent from an abandoned render.

Reads are serialized even across retired lifetimes: a new lifetime waits for the outstanding
transport promise to settle, then reads from its own service. Refresh during an active read is
coalesced into one subsequent read. A failure stops polling until the user presses Retry; a queued
refresh cannot retry a failed read. The service has no cancellation method for this read, so retiring
a lifetime discards its eventual result instead of claiming the underlying transport was cancelled.

HUD Open and Retry create a fresh lifetime; Close invalidates it immediately in the existing
transient HUD state owner. Even a close/reopen batched into one React commit cannot admit an earlier
read into the new HUD. This fence does not change Engine process, cache, model, memory or request
ownership. There is no storage migration, inference request, privilege request or network retry.
Mounted deferred-response controls qualify only these renderer ownership rules; actual native
measurements, Electron, model, offline and remaining full-row criteria retain their own gates.

# Prompt-cache-aware idle compaction and the resume warning

Ledger row 1646 (design ideas from Claude Code 2.1.299, idle compaction before the cache expires,
and 2.1.304, a warning before resuming an inactive conversation; no code copied). Both work only
from local facts: the size and time of the task's last model request and the cache controls Orvlet
actually sent with it (`specs/provider-cache-controls.md`). Nothing is fetched, no price is guessed.

## Cache lifetime (`@orvlet/shared/prompt-cache-idle`, pure)

From the last request's `cacheControls`:

| Surface | Lifetime |
| --- | --- |
| `anthropic` with cache marks sent | 1 hour when a mark carries `ttl: 1h`, else 5 minutes |
| `anthropic` without marks | none |
| `openai` | 24 hours with `prompt_cache_retention: 24h` sent, else 5 minutes (in-memory retention, documented as 5 to 10 minutes) |
| `orvlet-engine` | local engine: no provider cache to lose |
| `other` (local servers, gateways, unknown endpoints) | unknown: nothing is planned or estimated |

A loopback provider double can declare the `anthropic` or `orvlet-engine` surface in an isolated
test environment only (`ORVLET_TEST_PROMPT_CACHE_SURFACES`, `specs/provider-cache-controls.md`,
"Test-only cache surface doubles"); its lifetime then follows the marks it actually received, like
the real surface. A shipped host is never treated as Anthropic by it.

## Idle compaction

- Setting: Settings → Agent behavior → Automatic compaction → **Compact idle tasks before the
  prompt cache expires** (off by default) and **Only tasks with at least (tokens)** (default
  50,000; 1,000 to 10,000,000). Stored as `idleCacheCompaction: { enabled, minTokens }` in the app
  settings and sent to running agents with `workspace/updateCompactionPreferences`
  (`preferences.idleCacheCompaction`; an older agent rejects the field and simply never does it).
- When a task becomes idle (its turn ended and its queue is empty), the agent plans from the last
  main-turn request (`getLastMainRequestUsage()`: when it was answered and its whole input size):
  enabled, not a local engine, a known lifetime of at least 2 minutes, at least `minTokens`, and the
  cache not yet expired. It is then scheduled 45 seconds before the expected expiry.
- When it fires it checks again: the task must still be idle (no turn, no foreground execution, no
  pending approval, which only exists inside a turn), have no queued input, and the plan must still
  be due. Then it sends an ordinary `compact` command through the task's command executor
  (`clientId: "idle-cache-compaction"`), so command admission order, the compaction lock, the
  `PreCompact` hooks, the configured compaction model and the visible compaction row with its size
  before and after are exactly those of a typed `/compact`. A rejected command (one already running,
  a restore warning) is logged and leaves the task as it is. A turn in between reschedules from the
  new request. Turning the setting off cancels pending timers.
- A completed compaction (typed, automatic or idle; summarize, truncate or clear) forgets the last
  main-turn request fact: the compacted context has never been sent, so no prompt cache protects
  it. Until the next main-turn request nothing is planned (an idle compaction therefore runs at
  most once per request) and the resume estimate answers `unknown`.
- Timers do not keep the agent process alive; nothing runs for closed tasks.
- Local diagnostics (agent log, times and ids only): `compact.idle_cache.scheduled` (due and
  expiry time; logged again only when the due time changes, so a turn in between shows a later
  entry), `compact.idle_cache.cancelled` (the setting was turned off while one was pending),
  `compact.idle_cache.started` and `compact.idle_cache.rejected`.

## Resume warning

- `session/estimateResume { sessionId, inputPerMillionUsd? }` → `{ sessionId, estimate }`:
  `cached` (with `expiresAt`), `expired` (`uncachedTokens`, `idleMs`, `costUsd` when a price was
  given), `local` (a local engine; `prefillSeconds` when a prefill speed is known) or `unknown`.
  It reads only the running agent's memory (`existing-only` client); a closed task answers
  `unknown`. The agent logs each answer's kind and numbers (`session.estimate_resume`, no text).
- Prefill speed: when a main-turn request's server timings (llama.cpp `timings`, reported by the
  Orvlet Engine) show at least 256 prompt tokens processed in a measured time, the runtime keeps
  that speed for the task (the latest such measurement; a cached request that processed fewer
  tokens keeps the earlier one). A `local` estimate then carries `prefillSeconds` = context tokens
  ÷ that speed; without a measurement it is absent, never guessed.
- Before the desktop composer sends an ordinary message in an existing, idle task, it asks for the
  estimate with the user's own input price for the selected model (Settings → Models, when set).
  When the cache has likely expired and at least 50,000 input tokens would be resent, it shows
  **Resume this long task?** with the idle time, the tokens and the cost: **Resume anyway** sends
  the message; **Start fresh** opens a new task in the same workspace whose draft starts with
  `Continuing from an earlier task: <task link>` and the message (nothing is sent); closing the
  dialog (its close button, Esc or a click outside) sends nothing. The dialog shows a close button
  and no keyboard hints, because Esc closes it rather than choosing Start fresh. The message stays
  in the composer when it is not sent. A failed estimate never blocks sending. Send now and queued
  or guided messages are not asked.
- Local engines: no cost dialog. Their cost is local time: a `local` estimate carries `idleMs`
  (time since the task's last request, when known) and `prefillSeconds` where a speed was measured.
  When the task has been idle at least 5 minutes and the estimated prefill is at least 10 s, the
  composer shows a notice (it does not ask; the message is sent): "Resuming a long local task: if
  the engine no longer holds this task's prompt, it re-reads about N tokens first, an estimated
  X s of prefill before the reply starts." Without a measured speed there is no notice; the time is
  never guessed.

## Verification

- `apps/orvlet-cli/packages/bootstrap/test/idle-cache-compaction-row1646.test.ts`: lifetimes from
  sent controls; a 200K-token task with a 1-hour cache planned 45 s before expiry under a simulated
  clock (off, below minimum, local, unknown, expired); the resume estimate (cached, expired with the
  user's price and the dialog text, local prefill time); the scheduler sends exactly one ordinary
  `compact` command when due and none while a turn runs, with queued input, for a local engine, below
  the minimum or with the setting off, and a compaction that cleared the facts is not repeated;
  through the real protocol agent the preference is accepted and `session/estimateResume` answers
  `unknown` for a loopback provider with the reported size.
- `apps/orvlet-cli/packages/bootstrap/test/prompt-cache-double-row1646.test.ts`: through the real
  protocol agent and loopback doubles: an Anthropic Messages double declared by the test-only
  variable answers `cached` (5-minute lifetime from the default marks, double-reported cache use,
  `testDouble: true`), a `/compact` then makes the estimate `unknown`; an engine double with
  `timings` answers `local` with `prefillSeconds`; the same doubles without the variable, or under
  the account's own home, answer `unknown`.
- `apps/orvlet-cli/packages/adapters/test/prompt-cache-surface-double-row1646.test.ts`: the
  declaration parser and gate (loopback `http:` origins with a port, two surfaces, path rules,
  isolated home only, at most 8 entries) and that real hosts keep their surfaces.
- Desktop, local resume: `tests/fixtures/prompt-cache-idle-real-app.row1646.mjs --local-resume`
  seeds an engine-double task past 50,000 tokens, waits 5 min 15 s, sends, and asserts the notice
  shows the agent's estimate (tokens and prefill time) and that no cost dialog appeared.
- Desktop: `tests/fixtures/prompt-cache-idle-real-app.row1646.mjs` runs the real Electron app
  (isolated home, mock keychain, voice off) against the doubles in real time: the idle compaction
  fires about 4 min 15 s after the last request, once, rescheduled by a turn in between and
  cancelled by turning the setting off; the resume dialog's close, Start fresh and Resume anyway;
  Send now and queued messages are not asked; engine and plain loopback tasks show neither.
- Not run: a real Anthropic or OpenAI request with the user's own key (owner-gated); a 1-hour or
  24-hour lifetime in real time (the doubles only receive Orvlet's default 5-minute marks).

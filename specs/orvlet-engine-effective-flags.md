# Engine effective-flags line (row 2659)

On start the engine logs one `engine.effective_flags` line listing every `ORVLET_ENGINE_*` environment
setting in effect (sorted, or `none`). For each setting that cannot do what it says, the report produces
either a notice or a refusal, and the engine acts on the difference:

**Notices** — the engine starts, writes the notice on standard error and as an `engine.flag_notice` log
entry, and applies its documented fallback. A name the engine does not read (spelling) is a notice, as is
a value the engine would ignore (`BATCH_ROW_KERNEL_TILE` shape, `EXPERT_TOPP` range): no other setting is
involved, and the notice says what happens instead.

**Refusals** — a setting that another setting silently disables is refused: the engine writes each refusal
on standard error and as an `engine.flag_refused` log entry, then exits with status 2 before it is ready,
so the combination cannot run half-configured. The refused combinations are:

- `ORVLET_ENGINE_EXPERT_PREFETCH_DEPTH` set while `ORVLET_ENGINE_EXPERT_PREFETCH=0`.
- `ORVLET_ENGINE_BATCH_ROW_KERNEL_TILE` set while `ORVLET_ENGINE_BATCH_ROW_KERNEL=0`.
- `ORVLET_ENGINE_EXPERT_TOPP_MIN` set while `ORVLET_ENGINE_EXPERT_TOPP` is absent or not a number between 0 and 1.
- `ORVLET_ENGINE_RESIDENCY_HEARTBEAT_SECONDS` set while the heartbeat is off from every source:
  `ORVLET_ENGINE_RESIDENCY_HEARTBEAT` is not `1` and the `residencyHeartbeat` hello option is off.

The two kernel/prefetch switches are on unless set to `0`, so an absent switch never refuses a dependent
setting. The report runs after the supervisor's `hello` is parsed, so the heartbeat rule sees the hello
option as well as the environment. Values are shown as set; these settings carry no credentials.
Code: `EngineEffectiveFlags.swift`, called from `EngineMain.swift`. Origin: an earlier
engine project's `effective_flags.py` (MIT notice kept in NOTICE.md).
A test keeps the known list in step with every `ORVLET_ENGINE_*` string in the sources.

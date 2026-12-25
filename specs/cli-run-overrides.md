# Per-run CLI configuration overrides

## Interface and scope

The interactive CLI, `-p` / `--target`, `exec`, and `review` accept repeatable
`--config <dotted-key>=<JSON>` assignments. Strings must be JSON strings; arrays
and objects use JSON syntax. A key containing a literal dot (for example a plugin
ID) can be supplied within its enclosing JSON object. `-c` remains `--continue`.
`--enable <feature>` and `--disable <feature>` are boolean shorthand for
`features.<feature>` for `mcp`, `subagent`, `memory`, `skill`, `compact` and `rewind`.

These inputs affect the existing CLI runtime configuration domain for this
process. Provider registry configuration, provider credentials, desktop settings,
and the separate TUI preference file are not part of that domain. Existing
`--model`, `--agent-profile`, `--mode`, and `--locale` retain their own owners and
supported invocation rules. Model selection still uses the configured registry;
an override does not invent a provider or authentication. Utility commands and
protocol servers refuse these flags instead of silently ignoring them.

`features.compact` and `features.rewind` (below, "Compaction and rewind switches") reach their
runtime owners like every other declared key. The interface covers the CLI runtime configuration
domain, which is what Codex's `-c key=value` covers (its `config.toml`); the provider registry, the
TUI preference file and desktop settings are separate owners with their own commands (`--model`,
`--agent-profile`, `orvlet providers`, Settings) and are deliberately not reachable through
`--config` (see "Separate domains").

## Single owner and precedence

```text
argv → bounded JSON/schema validation → ConfigFactory CLI layer → existing runtime owners
```

The adapter's existing config schema validates and converts the patch. CLI
validation rejects unknown keys rather than using file compatibility behavior
that silently drops them. It never loads another configuration file or owns a
second effective settings store. The existing ConfigFactory remains the only
merge owner and `/debug-config` derives provenance from that actual merge.

Repeated assignments to exactly the same path use the last value. Parent/child
path collisions refuse. Contradictory feature shorthand, or shorthand that
contradicts a generic assignment, refuses. Dedicated flags win for their exact
field while preserving other fields in the same CLI patch. The whole combined
patch then follows existing layer semantics: feature booleans are merged by exact
key, so enabling `compact` retains a saved `mcp=false` and every other untouched
feature choice. An explicit assignment of the same feature key still wins by
layer priority. Other ordinary nested objects merge per key: a CLI key replaces
only that key and keeps the lower layers' sibling keys (for example
`network.timeout=20` keeps the user's `network.noProxy`, and the CLI layer's
`permission.mode` keeps the user's `permission.allowedTools`). Before 2026-10-17
the merge read the layer it had just assigned, so a CLI key reset its lower-layer
siblings to defaults (`specs/headless-cli.md`, "Configured tool approvals").
Arrays retain their existing replacement/additive rules, and MCP retains its
existing named-source resolution.

An explicit generic `permission.mode` uses the same accepted modes and Full
access notice as `--mode`; unsupported `auto` refuses. Headless default remains
`build` unless a mode is explicitly chosen. `review` remains plan-only and refuses
a generic mode other than `plan`; its deny broker/read-only executor remain in
charge. Approval allowlists and the separate provider-visible tool denylist are
not conflated. Configuration cannot bypass project MCP or hook review/trust.

## Bounds and failure behavior

At most 64 assignments/toggles and 64 KiB of input are admitted. Paths contain
at most 12 nonempty segments and 256 characters. JSON traversal is limited to
12 levels and 5,000 values. Prototype-mutating keys are rejected at every depth.
Malformed JSON, wrong types, unknown fields, reserved switches, collisions and
unsupported invocations fail before creating an app or dispatching a model turn.
Errors identify the category, never raw values, credentials, or JSON excerpts.
For a protocol invocation, stdin EOF may already have begun graceful shutdown
before argument admission returns. A subsequent command refusal upgrades a zero
exit status to failure without extending the cleanup deadline or replacing an
earlier nonzero signal/error exit. Repeated completion remains idempotent.

## Lifetime and persistence

No config file is written by this feature. The patch applies to each app created
within that CLI invocation, including a TUI task switch. A later invocation
without flags loads the original files. Existing session facts and accepted
session choices still persist through their established owner; this is not an
ephemeral-history mode. Resuming a task retains existing model/profile admission
rules and applies an explicitly chosen mode through the existing runtime route.
MCP/process commands supplied explicitly still use existing runtime enablement,
trust and approval boundaries; no installation or forced connection is added.

## App-owned logging level

`logging.level` controls the minimum severity of the logger factory created by
the app after ConfigFactory has resolved the effective configuration. The values
`debug`, `info`, `warn`, and `error` map to the existing logger levels; messages
below that threshold are not emitted by that factory. Its existing child loggers
share the same threshold. The declared configuration default is `info`, including
development app instances; this replaces the app factory's previous fallback to
`debug` in development. Standalone factories and early CLI/provider/config-loader
diagnostics have separate owners and are unaffected.

An injected `options.loggerFactory` is returned unchanged. The app never invokes
its `setLevel`, wraps it, or changes a shared Host's logging policy. This is an
intentional ownership boundary, not a claim that a per-run setting can rewrite
every process-wide log source. A subsequent app/invocation resolves its own saved
configuration; no global level or config-file mutation is introduced.

The existing log sink, redaction, retention and JSONL file format remain under
the logging adapter. No console sink is enabled, no new diagnostic is emitted,
and protocol stdout remains reserved for protocol messages. Console formatting
has the separate, explicitly enabled sink boundary below.

## App-owned console log format

`logging.format` controls the display format of the app-owned logger's existing
optional console sink. `text` is the unchanged default readable line;
`json` emits one existing serialized, redacted record per line. Selecting either
format does not enable a console sink. The CLI's existing `ORVLET_LOG_CONSOLE=1`
opt-in enables stderr logging; adapter callers may use their existing explicit
console option/stream. With no console sink, this setting has no rendered effect.
CLI help states this limited scope instead of implying every log sink changes.

Durable log files always remain JSONL under their existing names and retention
policy, regardless of the display format. JSON console records reuse the same
serialized record as those files, including existing structured-context/error
redaction, stack policy and escaping. The text formatter retains its existing
shape. This adds no log messages, filesystem operations, console opt-in, telemetry,
stdout writes or new sink. Callers remain responsible for keeping secrets out of
free-form log messages; this does not introduce a message-content scrubber.

Bootstrap passes the merged format only to a factory it owns. An injected/shared
factory is unchanged, including its children and its format. Earlier independent
CLI/provider/config-loader loggers retain their own format; consequently opting
into app JSON output does not promise that every stderr line is JSON. Protocol
stdout and command-result formatting keep their own owners. The adapter's optional
`consoleFormat` setting defaults to text and its child loggers inherit it.

The setting follows ConfigFactory precedence and lasts for this invocation. A
fresh invocation resolves saved settings again. Malformed or unsupported values
refuse via the existing schema without printing raw input. Qualification must
separately prove adapter redaction/child behavior and actual provider-free CLI
stderr output, saved-format restoration, silent console-off behavior, unchanged
result stdout and JSONL files. No desktop or packaged-release claim is implied.

## Automatic skill instructions

`skills.includeInstructions` defaults to `true`. Setting it to `false` suppresses
new automatic skill catalog (`skills_listing`) attachments and the main prompt's
skill-invocation session guidance. It does not disable discovery, the local skills
list/inspection commands, or the explicitly invoked `Skill` tool. The tool's own
schema and usage description remain available; existing permission policy still
allows, asks, or denies the call. A user can explicitly name a known skill and
receive its instructions through that tool even when the automatic catalog is off.
`features.skill` / `skills.enabled` remain the separate discovery gates.

ConfigFactory owns the effective value. Bootstrap maps it to the core's optional
`skillInstructionsEnabled` setting; an explicitly supplied API runtime setting
wins, and omission keeps the existing enabled behavior. The main and subagent
context builders both apply the gate at projection time. Newly spawned subagents
inherit it from their parent, and existing workflow child creation spreads the
same accepted runtime configuration. No second configuration store, disk write,
new discovery cache, connection, or tool approval path is introduced.

The flag affects automatic context prepared for new requests. It does not remove
previously accepted conversation history, explicit skill tool results, user
instructions, custom sections, or caller-supplied prompts. A resumed transcript
therefore retains previously loaded skill content while rebuilding its automatic
context under the current setting. Existing compact/minimal, custom prompt,
workflow, and tool availability boundaries continue to apply: enabling the flag
does not force a catalog into a prompt profile that already excludes it.

Per-run overrides last for that invocation; another invocation resolves the saved
configuration again. These changes do not add a desktop preference or a new
protocol field. Direct core context/runtime APIs use the same optional setting.

Qualification must cover direct context/runtime API projection and bootstrap
precedence separately from built CLI provider payloads. The actual fixture uses
only a disposable skill, profile, and scripted loopback provider; it must show
false/true/fresh restoration, discovery, explicit Skill content, unchanged deny
behavior, resumed history, and newly spawned child requests. This is not a
claim about a production model's autonomous skill selection.

## Declared-key coverage audit

This is a source-owner map, not a claim of real-runtime coverage for every value.

| Keys                                                      | Existing consumer / boundary                                                                                                                                                                       |
| --------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `modelStream.idleTimeoutMs`                               | App model adapter stream-idle timeout.                                                                                                                                                             |
| `permission.*`                                            | Existing runtime mode and permission policy; mode admits the CLI subset, with dedicated flags winning.                                                                                             |
| `storage.dir`, `storage.sessionDbPath`                    | App storage adapters and startup session-store resolver; separate provider-registry paths are unaffected.                                                                                          |
| `network.*`                                               | Existing model/execution/MCP/HTTP adapters; no new connection or proxy owner.                                                                                                                      |
| `features.mcp/subagent/memory/skill`, `memory.use`        | Existing runtime feature fields or skill discovery gate. MCP has actual child/tool qualification below; the others have source routing/validation coverage in this slice.                          |
| `mcp.servers`                                             | Existing server resolution and trust/connection owner. Entries use the current explicit transport schema; a replacement server must be complete, rather than relying on lower-layer field merging. |
| `plugins.*`                                               | Existing plugin startup/facade configuration; supplying a source does not install it. No per-option runtime qualification is claimed here.                                                         |
| `skills.enabled/metadataBudget/roots`, `skill`, `command` | Existing discovery, metadata budget and path filtering. Dynamic keys with literal dots use enclosing JSON objects.                                                                                 |
| `toolConcurrency.maxConcurrency`, `modelAnomalyGuard.*`   | Existing runtime executor and model-warning configuration.                                                                                                                                         |
| `skills.includeInstructions`                              | Automatic main/subagent skill catalog and guidance projection; explicit Skill access and approvals are unchanged.                                                                                  |
| `logging.format`                                          | Display of the explicitly enabled app-owned console sink only; durable files remain JSONL, injected/early owners unchanged.                                                                        |
| `logging.level`                                           | Minimum severity of the app-owned logger factory; injected factories and earlier startup sources keep their own policy.                                                                            |
| `history.persistence`                                     | Prompt history recording in the input facade (`specs/history-persistence.md`); `none` records no accepted prompt.                                                                                     |
| `hooks.*`                                                 | Existing hooks configuration and runner. Explicit CLI declarations are internal user input; existing project trust still governs project hooks.                                                    |
| `ui.locale/theme`                                         | Existing locale normalization and session theme query; later TUI preferences keep their own owner.                                                                                                 |
| `features.compact`                                        | Bootstrap maps it to the runtime's `compact.enabled` (an explicit API `compact.enabled` wins): false turns off proactive, reactive and micro compaction; an explicit `/compact` still runs.        |
| `features.rewind`                                         | Bootstrap maps it to the runtime's `rewindEnabled`: false answers `/rewind` (except `status`) and file-rewind applies with "Rewind is turned off for this run (features.rewind = false). Checkpoints are still recorded." Checkpoints are still recorded; editing or retrying a message is unaffected. |

`--model` currently selects an existing registered provider/model for new `-p`,
`exec`, `review`, or ACP sessions; resume rejects a conflicting new model/profile
choice. `--agent-profile` is supported for `-p` and `exec`. There is no generic
provider-option argv override in this slice. TUI model/effort selection and the
preferences file are separate existing session/preferences operations, not
silently included in `--config` (see "Separate domains").

## Qualified acceptance (2026-09-27)

- Focused source tests: 13/13, covering strict parsing/bounds, real config files,
  exact dedicated-field precedence, router admission and the read-only review
  factory, plus four protocol EOF/completion regressions. The related run with
  provenance, MCP discovery and core slash-command tests passed 34/34.
- Shared-types, adapters, bootstrap and CLI builds passed; CLI no-emit passed.
  The changed architecture check reports zero violations. Source tests and
  real CLI acceptance remain separate gates.
- `node --import tsx scripts/verify-cli-run-overrides.mjs` passed 6/6 groups with
  receipt `orvlet-cli-test-VZmT28/receipt.json` under the host temporary directory.
  It includes a separate provider-free home, a configured scripted loopback
  provider, a real stdio MCP child and a POSIX PTY parsed with xterm.js.
- Headless generic overrides and dedicated precedence show the actual CLI
  provenance; generic `yolo` prints the existing Full-access notice. Invalid,
  reserved, unsupported and review-widening inputs refuse without a provider
  turn or MCP spawn. Protocol refusal after stdin EOF exits nonzero.
- Enabling MCP starts the disposable declared child and advertises its tool to
  the actual agent request. Disabling it produces no child/tool; a fresh process
  restores the saved false value. Three scripted provider turns are recorded,
  and the task-owned child is gone after the enabled run.
- Cold resume receives an explicit override; `-c` still continues and a later
  invocation without flags loads the saved value. Actual TUI output shows
  `network.timeout = 313` with `CLI/runtime override` provenance. User/project
  config bytes remain identical, and the PTY child exits.

### Compaction and rewind switches (2026-09-29)

`features.compact` and `features.rewind` were the last declared keys that refused. Both now reach
their owners (table above). With automatic compaction off, a conversation that outgrows the model's
context fails with the provider's context error instead of being summarized; nothing is retried.
Verification: `apps/orvlet-cli/packages/bootstrap/test/feature-switches.test.ts` (a real app, a
real SQLite store and a scripted loopback model that reports prompt sizes): the default compacts a
full small context and `--disable compact` produces no compact boundary; `--disable rewind` answers
`/rewind latest` with the sentence above while `/rewind status` still works and the default runs
the rewind. `adapters/test/cli-config-overrides.test.ts` parses both switches.

### Separate domains

The provider registry (providers, keys, model options), the TUI preference file and desktop
settings are not CLI runtime configuration keys, so `--config` refuses them rather than writing a
second store. Their per-run choices are `--model` and `--agent-profile`; persistent changes go
through `orvlet providers` and Settings. This matches Codex, whose `-c` overrides only its own
configuration file. No desktop emulator, hosted provider, or packaged release qualification is
implied by a PTY receipt.

The logging qualification also checks that an explicit `features.compact=false` invocation is
accepted through the normal CLI and leaves saved configuration byte-identical. The compaction
owner's real effect remains covered by the separate run-overrides acceptance. A logging test must
not expect this supported feature toggle to be rejected.

### Logging-level follow-up qualification

`logging.level` is additionally qualified by
`scripts/verify-cli-logging-level.mjs`: 5/5 groups passed with receipt
`orvlet-cli-test-bpF6Q7/receipt.json` under the host temporary directory. The
fixture uses the built provider-free CLI and real JSONL log files, filtered by
the actual app session ID so earlier independent log owners are not conflated.

- `debug` retains real app DEBUG and INFO events. `error` removes lower-severity
  app records. A later invocation restores a nondefault saved `debug` level,
  while an explicit `info` override suppresses its debug records again.
- A deliberately invalid database path inside the disposable profile causes a
  real SQLite startup failure; its ERROR record is retained at the error level
  while that app's lower-severity startup records are absent.
- A separate home without a config file uses the declared `info` default,
  including a development invocation. Configuration files remain byte-identical;
  stdout remains a single CLI JSON result with no logger messages, no console
  sink is enabled. At that qualification checkpoint, `logging.format` still refused;
  its later implementation is qualified separately below.
- Three new focused tests use actual logger files for all four thresholds and
  child loggers, prove that an injected factory retains identity without any
  method/property access, and check defaults/factory independence. Together with
  parser tests, 7/7 passed; the related override/provenance/MCP/slash-command run
  passed 37/37. Adapters/bootstrap/CLI builds, bootstrap no-emit, scoped lint
  (zero warnings/errors), changed architecture and diff checks passed.

The injected-factory boundary has focused source coverage; this receipt does not
claim a live desktop Host with injected logging, console-format qualification,
or a packaged release. At that checkpoint the broader row remained Partial.

### Skill-instructions follow-up qualification

`scripts/verify-cli-skill-instructions.mjs` passed 6/6 groups against the built
CLI, with receipt `orvlet-cli-test-H93lbE/receipt.json` and captured provider
requests beside it under the host temporary directory. The fixture uses a real
on-disk skill and the existing explicit Full agent profile so the pre-existing
Compact tool gate cannot conceal the capability being checked.

- Saved false omits the automatic catalog and skill guidance while the actual
  provider still receives the Skill schema. Explicit true restores the catalog;
  a fresh invocation restores saved false. Explicit false also suppresses the
  catalog against the declared true default.
- Actual `skills list` and `skills inspect` still find/read the fixture. An
  explicit Skill call returns its on-disk instruction sentinel in the next
  provider request. A configured Skill denial returns the permission failure
  without exposing that content.
- Cold resume with false retains a previously accepted Skill tool result and
  assistant reply from a true-enabled task while rebuilding automatic context
  without the catalog. Newly spawned actual Agent child requests inherit false
  and default true, with their real child context observed separately.
- The CLI leaves both skill and config bytes unchanged. All CLI children exit;
  the loopback fixture server is closed. The receipt qualifies request construction
  and tool execution, not a production model's autonomous choice of a skill.
- Ten focused source tests passed (four parser, two bootstrap API mapping and
  precedence, four direct main/subagent/runtime context tests). The related
  context, inherited instructions, reload, permission, subagent ceiling and agent
  profile suite passed 34/34. Core/adapters/bootstrap/CLI builds and core/bootstrap
  no-emit checks passed. Scoped lint has zero errors and the same two pre-existing
  bootstrap runtime-config warnings as HEAD; changed architecture and diff checks
  passed. No desktop, native model or packaged-release acceptance is claimed.

Every declared key now has a runtime owner; the separate domains are described above.

## Supported compaction flag regression

The full `verify-cli-run-overrides.mjs` fixture treats `--enable compact` as a supported per-run input. Invalid values, restricted startup inputs and review-mode widening still refuse before any provider turn or MCP child. The formerly refused `exec NEVER-SENT --enable compact` case now runs after the three existing MCP cases against an additional scripted response. It must complete the ordinary turn, expose the CLI origin for `features.compact`, leave saved user and project configuration byte-identical, and keep saved MCP-off behavior.

These flag-admission checks preserve the existing MCP lifecycle, cold resume, TUI provenance and final configuration-restoration assertions. They do not qualify a compaction boundary by themselves. The unchanged compaction/rewind effect fixture remains the owner of actual compaction and rewind assertions.

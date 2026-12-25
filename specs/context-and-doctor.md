# /context and /doctor

Two local slash commands, in the desktop composer and in the CLI. Neither sends anything to the
model, and nothing is uploaded; there is no telemetry. The report logic is shared
(`packages/shared/src/session-diagnostics.ts`); each surface only gathers its facts.

## /context

Shows how the task's last main-session request filled the model's context window.

- **Total.** Used tokens are the prompt tokens of the last main-session request as the provider
  reported them (the same number as the composer's context meter). The window is the serving
  context window of the model that handled that request. Free is window minus used.
- **Parts.** The runtime measures each part of every main-session request in characters
  (`contextUsageBreakdown` on `model_complete`). `/context` groups them as **System prompt**
  (system sections, date and environment), **Tools** (tool prompt, built-in and MCP tool schemas),
  **Instructions** (`AGENTS.md`, nested `AGENTS.md` reminders of subfolders, workspace and
  inherited instructions, agent profile),
  **Memory** (the memory section and the memory index), **Skills** and **Conversation**, then
  splits the used tokens in proportion to their size. The split always adds up to the measured
  total and is labelled an estimate; the total is not.
- The combined instructions block (`AGENTS.md` plus the memory index) reports its two parts
  (`ContextSection.parts`); the prompt text is unchanged.
- Each main-session `model_complete` also carries `contextUsageDetail`: the auto-compact threshold
  the runtime would use (null when auto-compaction is off), the offered MCP tools, the deferred
  (ToolSearch) tools and the instruction/memory files with their estimated tokens. Tools declared
  with `deferLoading` count as deferred, not as tool schemas. The Session info pane reads it
  (`specs/session-info-panel.md`).
- Before the first reply of a task, or when a request reported no breakdown, the report says so
  instead of inventing numbers. Compaction clears the stored breakdown.
- Desktop: typing `/context` or its `/status` alias opens the **Context usage** dialog,
  read from the task's own usage state. Pending attachments are retained; unsupported arguments
  leave the draft unchanged. Interactive and headless CLI print the same report. Local admission
  and draft preservation are specified in `specs/core-slash-commands.md`.

## /doctor

Checks this setup and names a fix for every problem. Each check reports `ok`, `warn`, `fail` or
`info`; a check that cannot run reports `fail` with the error instead of disappearing.

| Check | Desktop (Host) | CLI |
|---|---|---|
| Model providers | Each enabled provider: the Settings → Models **Fetch models** request, with the saved key used for that request only in the Host | Each configured provider: `GET {base}/models` without a credential; any HTTP answer is reachable, 401/403 is reported as reachable with the key unchecked |
| Default model | The stored chat default, and whether its provider and model are set up and on | The session's model and whether the registry accepts it |
| Command sandbox | The effective policy and whether the platform can enforce it (Seatbelt, bubblewrap) | The same, from the agent's sandbox settings store |
| Git, GitHub CLI | `git` and `gh` on `PATH` plus `/opt/homebrew/bin`, `/usr/local/bin`, `/usr/bin`, `~/.cargo/bin`, `~/go/bin` | The agent's executable lookup |
| Language servers | The built-in server binaries of `specs/lsp.md` (a test keeps the list equal to the agent's table) | The same |
| MCP servers | Status-only listing for the workspace (does not connect servers) | The session's MCP statuses |
| Disk space | Free space of the Orvlet data folder's volume: under 1 GB fails, under 5 GB warns | Free space of the CLI storage folder's volume |
| Local runtimes | For each enabled provider on this Mac or the local network: which runtime answers, its version and health, and compatibility hints (below) | The same, for each configured local provider |
| This Mac | Hardware preflight for local models (below) | The same |

- **Local runtimes** (decided 2026-09-29; the analogue of `mtplx doctor`/`inspect` and
  `rapid-mlx doctor`, `@orvlet/shared/local-runtime-inspection`). Only for a provider whose base URL
  is on this Mac or the local network, with GET requests only, each with a 2 s timeout, `redirect: "error"`,
  no credential, and a 256 KiB UTF-8 byte cap enforced incrementally while reading `response.body`
  (cancelling the stream immediately when exceeded, with or without `Content-Length`, plus a UTF-8
  byte-length check when no stream body is exposed): `/api/version` (Ollama, or mlx-serve when `/v1/models` names it in `owned_by`),
  `/api/v1/models` and `/api/v0/models` (LM Studio), `/props` (llama.cpp: build and slots),
  `/v1/mtplx/app/capabilities` (MTPLX: its feature list), `/status` (Inco Splash, also named by
  `owned_by: "splash"`), `/version` (vLLM and servers of its lineage such as Rapid-MLX), `/health`,
  `/cluster` and `/v1/lora/status`. Any echoed model identifier that is an absolute POSIX or Windows
  filesystem path (for example in `health.model` or `cluster.model`) is redacted to its basename,
  while HuggingFace-style `org/repo` IDs are preserved unchanged. The check names the runtime and version it found
  ("unknown OpenAI-compatible server" when nothing identifies it) and reports:
  - `/health` 200 as healthy; 503 as still loading or unhealthy (warn, with the server's message);
    no `/health` route as not reported (info); a server that does not answer is left to the
    provider check above.
  - LM Studio that answers `/api/v0` but not `/api/v1`: older than 0.4, so Local models shows its
    models read-only (warn, fix: update LM Studio).
  - llama.cpp's parallel slots and MTPLX's advertised features, as information.
  - Inco Splash's draft/target pair and status, as information: the target model it loaded
    (`instance.model` in Splash 1.3, `target_model` in early builds), the draft model by name when
    the engine reports one or else by its weights' size (Splash 1.3 reports only
    `memory_plan.model.memory.draft_weights_bytes`), its draft acceptance once tokens were drafted,
    and ready or loading (`ready: false` reports loading).
  Orvlet never starts, stops or reconfigures these runtimes; the fixes name what the user can do.
- **This Mac** (`@orvlet/shared/doctor-hardware`, read locally with `os`, `sw_vers`, `sysctl` and
  `pmset`; nothing runs as root and nothing is sent): the chip, unified memory, macOS version, the
  memory the Orvlet Engine may use (physical memory less the larger of 4 GB and one eighth, its
  governor's budget), swap in use, memory pressure (`kern.memorystatus_level`) and Low Power Mode.
  It warns under 16 GB of memory (only small local models fit), with swap in use while less than
  20 % of memory is free (models will page), and when Low Power Mode is on (slower generation).
  Apple silicon has no separate GPU memory to carve out, so there is no GPU split to tune; on Linux
  (a remote workspace host) it reports the CPU and memory only.
- Desktop: typing `/doctor` opens the **Doctor** dialog, which runs the checks on the Host that
  runs the workspace's agent (`ISystemService.runDoctorChecks`) and offers **Run again**. A Host
  without the method shows that the checks are not available. CLI: `/doctor` prints the report.
- Both commands are in the shared slash command help (`BUILTIN_ORVLET_SLASH_COMMAND_HELP_ENTRIES`),
  so `/help` lists them, and custom commands cannot take their names.

## Verification

`tests/session-diagnostics.test.ts` (split, formatting, every check with fakes, LSP list parity),
`tests/doctor-runtime-hardware.test.ts` (runtime identification, health and LM Studio hints against
scripted local servers; hardware facts parsing and warnings),
`packages/services/test/doctorChecks.test.ts` (Host facts),
`apps/orvlet-cli/packages/bootstrap/test/cli-doctor.test.ts` (CLI facts, credential-free probe),
`apps/orvlet-cli/packages/core/test/context-report.test.ts` (runtime parts and projection),
`apps/orvlet-cli/packages/cli/test/diagnostics-commands.test.ts` (command center) and
`packages/ui/test/diagnosticsSlashCommands.test.ts` (composer parsing).

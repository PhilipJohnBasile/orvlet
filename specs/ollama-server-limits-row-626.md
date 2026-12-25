# Ollama server limits (row 626)

## Goal

Ollama reads `OLLAMA_NUM_PARALLEL`, `OLLAMA_MAX_LOADED_MODELS` and `OLLAMA_MAX_QUEUE` only from its
environment when `ollama serve` starts, and its API reports none of them. Orvlet therefore cannot
read or change the limits of an Ollama server someone else started. Instead, Settings → Local
models can start `ollama serve` itself, on the user's click, with the limits the user chooses, and
show the values Ollama reported at startup. Providers that use that server can then copy its
parallel limit into their **Parallel requests** field, so the subagents, workflow actors and
attempts of one agent process that would exceed it wait in Orvlet instead of in Ollama's queue
(see "Concurrency cap for provider requests" for what this does not cover).

This is a convenience for a runtime the user installed. Orvlet never starts Ollama at launch, on a
timer or after a crash, never restarts it on its own, never stops a server it did not start, and
never changes the Ollama app's settings, `launchctl` variables or shell files.

## Owner

- Electron Main owns the one Ollama server Orvlet started (`packages/desktop/src/main/ollamaManagedServer.ts`),
  for the whole app rather than per window: port 11434 is shared by every window, and closing a
  window must not stop a server another window's providers use.
- Main serializes Start and Stop, so two windows cannot start two servers. Main broadcasts every
  status change to all windows (`orvlet:ollama-server-status-changed`).
- The renderer reaches it only through `IPlatformService.ollamaServer` (`getStatus`, `start`,
  `stop`, `onStatusChanged`); requests are validated in Main with
  `ollamaServerStatusRequestSchema` (only `refreshEnvironment`) and
  `ollamaServerStartRequestSchema` (`@orvlet/shared/ollama-managed-server`). The renderer never
  names an executable path, an address or an environment variable name.
- The process lifecycle row is in `specs/process-lifecycle.md`.

## Address

The server always listens on `127.0.0.1:11434`, Ollama's default, so the Ollama template and
providers using the default base URL reach it unchanged. Orvlet sets `OLLAMA_HOST=127.0.0.1:11434`
explicitly, so an inherited `OLLAMA_HOST` can never expose it on the network.

## Limits

| Field | Variable | Accepted | Empty |
| --- | --- | --- | --- |
| Parallel requests per model | `OLLAMA_NUM_PARALLEL` | 1–64 | Ollama's own default |
| Loaded models | `OLLAMA_MAX_LOADED_MODELS` | 1–32 | Ollama's own default |
| Queued requests | `OLLAMA_MAX_QUEUE` | 1–100000 | Ollama's own default |

- An empty field removes that variable from the server's environment, so Ollama's built-in default
  applies; Orvlet does not claim what that default is.
- The dialog is pre-filled with the limits of the last server Orvlet started in this session, else
  with the values of these variables in the user's environment (the login shell, as `ollama serve`
  in Terminal would see them, or `launchctl setenv`), and says which.
- The login-shell environment is captured on first use (it spawns the user's login shell) and kept
  for plain status reads. Start and the page's **Refresh** (`getStatus({ refreshEnvironment: true })`)
  capture it again, so edits to shell files reach the executable lookup and the pre-fill without
  restarting Orvlet; a capture from the last 5 seconds counts as fresh, and reads at the same time
  share one capture. A failed capture falls back to Main's own environment and is not kept, so the
  next read tries again (`createLoginShellEnvironmentReader`).
- Ollama reads the variables only at startup. **Change limits** on a running server Orvlet started
  stops it (in-flight requests end) and starts it again with the new values.

## Executable

Main uses the first executable `ollama` found in: the `PATH` of the user's login shell (falling
back to Main's own `PATH`), `/opt/homebrew/bin`, `/usr/local/bin`, then the command inside
`/Applications/Ollama.app` and `~/Applications/Ollama.app` (`Contents/Resources/ollama`). The path
is shown in the dialog. Without one, **Start with limits** is not offered and the hint keeps its
install guidance.

## Environment

The server gets an allowlisted environment, never Electron's or Orvlet's internal variables:
`HOME`, `USER`, `LOGNAME`, `SHELL`, `PATH`, `TMPDIR`, `LANG`, `LC_ALL`, `LC_CTYPE`, the standard
proxy variables, and every other `OLLAMA_*` variable from the user's environment (for example
`OLLAMA_MODELS`, `OLLAMA_CONTEXT_LENGTH`, `OLLAMA_KEEP_ALIVE`). `OLLAMA_HOST` and the three limit
variables are always replaced by Orvlet's values (or removed when empty). Nothing else is added.

## Start

Start runs only from **Start with limits** (or **Change limits**) and confirms nothing on its own:

1. Validate the request. Refuse when Orvlet's server is already starting or running, unless the
   request is **Change limits** (`replaceRunning`), which stops it first. A restart is reported as
   `stopping` → `starting` → `running` (or `failed`): the old server's exit is part of the restart
   and is not broadcast as `stopped`. When a restart cannot start the new server after the old one
   stopped (for example another program took the port), the status is `failed` with that reason,
   never a silent `stopped`. A first start refused before anything ran (port taken, no `ollama`)
   leaves the status unchanged and only answers the request.
2. Ask `GET http://127.0.0.1:11434/api/version` once (1.5 s). An answer means another server holds
   the port: Start fails with "An Ollama server is already running at http://127.0.0.1:11434 …
   Quit it first …" (or "Another program is using port 11434" when the answer is not Ollama's).
   Only a refused connection counts as free.
3. Spawn `<ollama> serve` in its own process group behind the parent-death watchdog, with the
   environment above. Status: `starting`.
4. Poll `GET /api/version` on the loopback address every 300 ms until it answers (status
   `running`, with Ollama's version), the process exits (status `failed`: "Ollama exited before it
   was ready (exit code N)" with the last lines Ollama wrote), or 30 s pass (the process is stopped;
   status `failed`: "Ollama did not answer within 30 seconds"). Nothing is retried.
5. While it runs, Main reads Ollama's own startup line `msg="server config" env="map[…]"` and keeps
   the three values Ollama reports (`reported`). The UI shows "Ollama reports …" next to the values
   Orvlet passed, and flags a mismatch. A value of 0 is shown as "chosen by Ollama". When no such
   line appears, the UI says Ollama did not report its configuration.

Ollama's output is kept in memory only (the last 40 lines, each cut at 500 characters) and is shown
only for a failed start or an unexpected exit; it is never written to Orvlet's logs. Ollama's
`server config` line is never kept: it lists `HTTPS_PROXY`, `HTTP_PROXY`, `NO_PROXY` and
`OLLAMA_MODELS`, so only its three limit values are read and the line is replaced by
"(Ollama's configuration line is not shown)". In every other kept line, the user name and password
inside a URL are replaced by `***` (`redactUrlCredentials`), because the kept lines are broadcast to
every window after a failure. Main logs only the start, the limits, the pid and the exit code.

## Stop, exit and quit

- **Stop** sends SIGTERM to the server (Ollama unloads its runners and exits), waits up to 10 s,
  then sends SIGKILL to the process group. Status: `stopped`.
- An exit that Orvlet did not request sets `failed` with "Ollama stopped unexpectedly (exit code N)"
  and its last lines. It is not restarted.
- Quitting Orvlet stops the server in the quit barrier, like the other Main-owned helpers. A start
  in progress when quit begins re-checks quit after every wait (stopping the old server, reading
  the environment, checking the port, each readiness poll): nothing is spawned once quit began, a
  server that is still starting is stopped before it is reported running, and the quit barrier
  waits for that start to end. Quit reports `stopped`, not a failure. If Main is killed, the
  parent-death watchdog ends the process group.
- After Stop or quit, the watchdog shell (`orvlet-parent-watchdog … ollama serve` in `ps`) stays up
  to its 3 s grace period and then exits; `pgrep -fl ollama` can list it during that time.
- Nothing is started again at the next launch.

## Concurrency cap for provider requests

- A provider whose base URL is `127.0.0.1:11434` or `localhost:11434` gets **Read from server**
  answered from Main's status while Orvlet's server is running: the value Ollama reported for
  `OLLAMA_NUM_PARALLEL` (else the value Orvlet passed), with the message "Ollama reports
  OLLAMA_NUM_PARALLEL=N (requests each loaded model serves at once)." (or "Orvlet started this
  Ollama server with OLLAMA_NUM_PARALLEL=N …" when Ollama printed no configuration). The user saves
  it as before. When neither is known (empty field and no report, or a reported 0) the field is not
  filled and the message says so. This needs the desktop bridge and a provider of this Mac's Host;
  a remote Host's provider is asked through that Host.
- The saved **Parallel requests** value is enforced by the existing per-provider slot gate
  (`specs/local-model-agent-aids.md`, "Parallel request slots"): subagents, workflow actors and
  attempts beyond the limit wait in Orvlet with **Waiting for a free slot**.
- **What the cap does not cover.** The slot gate is per process and excludes the main session's
  own turns (so a conversation can always continue and a turn waiting on its own subagents cannot
  deadlock). The agent runtime of each window's Host and the Host's attempt scheduler count
  separately. So with a main turn running next to subagents, with several windows, or with an
  attempt next to an agent run, more requests than `OLLAMA_NUM_PARALLEL` can reach Ollama at once;
  those wait in Ollama's own queue (up to `OLLAMA_MAX_QUEUE`). Orvlet does not claim an app-wide
  cap. An app-wide gate would need a lease shared across Host processes and windows and a rule for
  main turns that cannot deadlock; it is not part of this row.
- When Ollama's own queue (`OLLAMA_MAX_QUEUE`) is full it answers 503; the model layer already
  treats a 5xx as a retryable server error, so the request backs off and retries under the
  existing policy rather than failing the turn at once.
- **Stale caps are flagged, never rewritten.** Orvlet never changes a saved provider setting on its
  own. While Orvlet's server runs, a provider on its address whose saved Parallel requests is higher
  than the server's parallel limit (`staleOllamaParallelCap`, for example after Change limits
  lowered `OLLAMA_NUM_PARALLEL`) is flagged on the provider's field ("Higher than
  OLLAMA_NUM_PARALLEL=N of the Ollama server Orvlet started: requests beyond N wait in Ollama's
  queue instead of in Orvlet. Use Read from server to update it.") and on the server's runtime card
  next to the provider's name. A lower saved value is the user's choice and is not flagged.
- For any other Ollama server the existing Host answer stands: its API does not report these
  values, so the field is not filled. The Host marks that answer as Ollama's (`runtime: "ollama"`)
  but does not mention Start with limits, because it also answers remote workspaces and platforms
  without the bridge. The desktop field appends "To let Orvlet know these limits, quit this Ollama
  server and use Start with limits in Settings → Local models." only when the bridge exists, the
  provider belongs to this Mac's Host, its address is Orvlet's, and an `ollama` executable was found.

## UI

- **Not running → Ollama** (`LocalModelsStartHints`): **Start with limits…** when an `ollama`
  executable was found; the dialog (`OllamaServerLimitsDialog`) has the three fields, their
  variables, the executable path and the pre-fill source. A failed start shows its message and
  Ollama's last lines.
- The page owns one limits dialog (`OllamaServerLimitsDialogHost`, opened through the controller of
  `useOllamaManagedServer`), not the card or entry that opened it: a Change limits that fails removes
  the runtime card (nothing answers any more), but the dialog stays open with Main's message and
  Ollama's last lines until the user closes it.
- The page scans its loopback ports again whenever Main's server settles in another state
  (`running`, `stopped` or `failed`, counted per broadcast by `useOllamaServerSettledChange`), from
  this window, another window or an unexpected exit. So the card of a server that stopped or
  failed is replaced by the Not running entry with the failure and Ollama's last lines, without
  pressing Refresh, and a server another window started gets its card. Status reads never
  broadcast, so the scan cannot loop.
- Opening the page is one scan, one plain status read and one environment re-read; opening or
  closing the limits dialog and Main's answers to status reads start no scan. The controller's
  functions (`refresh`, `start`, `stop`, `closeLimitsDialog`) keep their identity while the status
  changes, because the page's scan effect depends on `refresh`: a new `refresh` for every status
  answer would make each answer (a fresh copy over IPC) start another scan and another read, an
  endless loop of port probes and login-shell captures.
- **Ollama runtime card** for the server Orvlet started: "Started by Orvlet" with each passed value
  and Ollama's reported value, **Change limits…** and **Stop**. For an Ollama server Orvlet did
  not start, the card keeps the existing note that Ollama does not report its limits and adds that
  limits can be chosen by quitting it and using **Start with limits** on this page.
- Web and other platforms without `ollamaServer` show nothing new.

## Tests

- `tests/ollama-managed-server-row626.test.ts`: a scripted `ollama` executable on a free port —
  limits reach the server's environment and Ollama's reported values are parsed; empty fields
  remove inherited limit variables while other `OLLAMA_*` variables pass through and `OLLAMA_HOST`
  is replaced; an occupied port refuses to start; early exit, unexpected exit, stop and
  **Change limits**; validation; executable lookup order; status broadcasts. Quit while a start is
  still checking, during Change limits and while Ollama is starting leaves no server; Change limits
  broadcasts `stopping` → `starting` → `running`/`failed`; a restart that cannot start again is
  `failed` with the reason; the kept output has no configuration line and no URL credentials;
  Start and Refresh re-read the environment; the login-shell reader caches, refreshes, shares and
  does not keep failures.
- `tests/ollama-managed-server-real-ollama-row626.test.ts` (opt-in, `ORVLET_TEST_OLLAMA_CLI`): the
  real `ollama serve` on a free port with a temporary `HOME` and models folder and
  `OLLAMA_NO_CLOUD=1` reports the limits Orvlet passed and is stopped with no process left.
- `packages/shared/test/ollamaManagedServer.row626.test.ts`: the request schemas, Ollama's startup
  line, inherited values, **Read from server** from the managed status, URL credential redaction
  and the stale-cap rule.
- `packages/ui/test/ollamaServerLimits-row-626.test.tsx`, against a fake bridge that replays
  Main's broadcast sequences and a page composed as `LocalModelsSection` wires it: Start with
  limits and its validation, a refused start, Change limits and Stop on the card with a rescan
  after each, a failed Change limits keeping its error in the dialog and on the Not running entry
  (with and without a `stopped` in between), an unexpected exit shown without Refresh, stale caps
  on the card and the provider field, the Start with limits hint only where it applies, Refresh
  re-reading the environment, and **Read from server** for a provider on Orvlet's server, on
  another server and in a remote Host's settings. The fake answers every read and broadcast with a
  fresh copy, as Electron's IPC does, and one test mounts the real `LocalModelsSection`: opening it
  scans once, the dialog and status answers scan never, Refresh and a started server once each.
- `packages/services/test/providerOllamaConcurrencySettings-v153-row-626.test.ts`: the Host's
  Ollama answer is marked `runtime: "ollama"` and does not mention a desktop-only action.
- `apps/orvlet-cli/packages/cli/test/provider-parallel-limit-row626.test.ts`: through the built
  `orvlet exec`, a provider with Parallel requests 2 never has more than two subagent requests open
  at its (scripted) server while four background agents finish; without the limit more are open.

## Acceptance

1. With Ollama installed and nothing on port 11434, **Start with limits** with 4 / 2 / 16 starts
   Ollama; the card shows "Started by Orvlet" and Ollama reports `OLLAMA_NUM_PARALLEL=4`,
   `OLLAMA_MAX_LOADED_MODELS=2`, `OLLAMA_MAX_QUEUE=16`.
2. A provider on `http://127.0.0.1:11434/v1` → **Read from server** fills 4; after saving, five
   parallel subagents on that provider run four at a time and the fifth shows **Waiting for a free
   slot**.
3. With the Ollama app already serving, Start is refused with the "already running" message and
   nothing is spawned.
4. Quitting Orvlet leaves no `ollama` process that Orvlet started: 5 seconds after Stop or quit
   (past the watchdog's 3 s grace), `pgrep -fl ollama` lists nothing Orvlet started.
5. With a small model already pulled, the limits take effect in Ollama itself, not only in its
   startup line: with `OLLAMA_NUM_PARALLEL=2`, three concurrent streaming `/api/generate` requests
   to one model stream two at a time (the third's first token follows the end of one of the
   first two), and with `OLLAMA_MAX_LOADED_MODELS=1` a request to a second model leaves only that
   model in `/api/ps`. `OLLAMA_MAX_QUEUE` overflow (503) is Ollama's documented behavior and is
   not separately provoked.
6. Change limits from 4 to 2 on the card: a provider saved with Parallel requests 4 is flagged on
   the card and its field until Read from server fills 2.

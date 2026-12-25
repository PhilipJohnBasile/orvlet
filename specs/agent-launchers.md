# Agent launchers: other coding agents on a local model

## Goal

A user who runs a model on this Mac or the local network (Ollama, LM Studio, llama.cpp, MLX
servers such as mlx-serve, MTPLX, oMLX or Rapid-MLX, or any OpenAI-compatible or Anthropic-compatible
server) can start another coding agent installed on the machine (Claude Code, Codex, OpenCode, Pi,
Hermes, Goose, Aider) or Open WebUI **pointed at that model**, in one step, from Orvlet. This is the
same job as `ollama launch`, `unsloth start`, `rapid-mlx agents <name> --setup` and the one-click
integrations of oMLX, MTPLX, mlx-serve and Atomic Chat. No code was copied from those projects.

Two actions, both explicit:

- **Launch** starts the agent's own terminal interface in an Orvlet terminal tab with the endpoint
  and model passed through command-line flags and environment variables for that process only.
  Nothing in the user's home folder changes.
- **Set up** writes the agent's own configuration file so that the agent can use the model outside
  Orvlet too. It shows the exact change first, keeps a backup, and **Restore** puts the file back.

This complements `specs/external-agents.md` (ACP agents that carry out an Orvlet task in the task
timeline). A launched agent is not an Orvlet task: it runs its own interface, its own permission
rules and its own session storage in a terminal tab.

## Rules

- Orvlet never installs an agent. Detection is the PATH lookup of `specs/external-agents.md`
  (`findExecutableOnPath`: absolute `PATH` entries only, nothing executed). A missing agent shows
  **Not installed** with its install hint as copyable text and cannot be launched, set up or
  checked.
- Only endpoints on this Mac or the local network are accepted: `http`/`https` URLs whose host is
  loopback, a private, CGNAT/Tailscale or link-local address, IPv6 unique-local or an mDNS `.local`
  name (`isLocalNetworkProviderBaseUrl`, the rule of `specs/standalone-desktop.md` acceptance
  criterion 4). A public endpoint is refused with "Agent launchers only use a model on this Mac or
  the local network." No API key Orvlet holds is ever given to another program, and Orvlet never
  reads another tool's credentials.
- Some agents refuse to start without a key even for a keyless server. For those, and only for a
  local endpoint, the launch or the written configuration uses the literal placeholder
  `orvlet-local-no-key`. It is not a credential, grants nothing, is shown in the preview and is
  ignored by keyless servers. It is never used for an endpoint that needs a key (Orvlet does not
  support keyed endpoints here).
- The endpoint's URL must not contain user information (`user:pass@`), a query or a fragment.
- The model id is the id the server lists; 1–200 characters without control characters, not
  starting with `-` (it is passed as a flag value).
- Nothing runs in the background: every launch, set-up, restore and check is one user action.
- Orvlet adds only privacy switches the agent documents (telemetry and update checks off, see the
  table); it never adds a flag that loosens the agent's own approvals or sandbox.

## The Orvlet Engine (agent keys)

The built-in Orvlet Engine is a launcher source through **agent keys**: one target-scoped key per
agent, usable only for inference and model listing, revocable at any time. It uses the Engine's
existing loopback key gateway (`specs/orvlet-engine-api-keys.md`), not the internal per-process
endpoint. The engine's internal token is never given to another program.

- **Key**: `orvlet-agent-` followed by 64 lowercase hexadecimal characters (256 random bits), minted
  by Main for one launcher target when the user launches or applies Set up for that target against
  the Engine. Launch and Set up reuse that target's key. Main stores it sealed with OS-backed
  credential encryption (Keychain key through Electron `safeStorage`, like the LAN sharing key) in
  `{home}/.orvlet/v2/engine-agent-keys.json`
  (`{ version: 1, keys: [{ id, targetId, label, createdAt, sealedKey, sha256 }] }`, mode 0600, at
  most 32 keys; written to a temporary file in the same folder and renamed, and the temporary file
  is removed when the write or the rename fails). Without OS encryption no key is minted (fail
  closed). The plain key goes only into
  the launched process's environment or the target's own configuration file written by **Set up**.
  It never reaches the renderer except through an explicit **Copy key** action. The command preview,
  prepared-launch result, check record, status, and logs redact it.
- **Revocation**: Settings → Coding agents lists the agent keys (target, label, created) with
  **Copy key** and **Revoke**; revoking replaces the engine's agent-key set so the key and streams
  it authenticated stop working. **Restore** of a set-up target also revokes its key.
  What the agent then sees depends on the engine's other keys (`specs/orvlet-engine-api-keys.md`:
  the gateway runs while at least one key of either kind is set). With another agent key or a named
  Engine API key left, the running gateway answers the revoked key 401 "A valid Orvlet Engine API
  key is required…", which the agent shows. When the revoked key was the last one, the gateway
  stops and the agent's next request cannot connect (connection refused). Either way it is not served.
- Main sends `agentKeysSet { keys: [{ id, sha256 }] }` at each engine start and after every key change;
  the engine never learns or logs a raw key. `agentKeysStatus` reports the key-gateway status. It is
  the same non-advertised `127.0.0.1` gateway as named Engine API keys, with the Engine API key
  gateway's DNS-rebinding and origin defenses, rate/lockout limits, route/scope allowlist,
  `X-Orvlet-Model-Load: never` forwarding, and refusal of every non-inference route. Agent keys have
  only `inference` and `models:read`; they have no management, LAN, or MCP permissions.
- **Launch** uses the current gateway port. It is offered only for the built-in `orvlet-engine`
  provider on the local Desktop Host, a supported Engine with a running loaded model matching the
  selected model id, and a compatible agent protocol. Launch does not start the Engine or load a
  model. Main first confirms the exact model is loaded, then ensures and synchronizes the target
  key, and only then confirms the running gateway. The engine runs the gateway only while a key is
  set, so the first launch with no prior key must create its key before the gateway check. If the
  engine restarted in between (a new supervisor generation), the launch is refused. All of this
  happens before the Local Host prepares the terminal handoff. The renderer submits the built-in source identity, model and protocol; the Host
  does not trust an arbitrary URL for this source or use the built-in provider's stored
  `127.0.0.1:0` placeholder as an endpoint. An unsupported engine, unavailable gateway, unloaded
  model, missing credential encryption, or incompatible target fails closed with an actionable
  error. Launch passes the target key only to that process. It never uses the keyless-server
  placeholder to authenticate to the Engine.
- **Set up** requires a user-configured fixed loopback API-key-gateway port so the target's saved
  endpoint remains stable across Engine restarts. When no fixed port is configured, Preview explains
  where to set it. Preview does not create a key or write a file; the displayed config diff replaces
  the secret with `[hidden Orvlet agent key]`. Apply obtains the target key from Main and writes the
  actual key only in the target's own config file. If the fixed port is refused or credential
  encryption is unavailable, Apply fails without claiming success. The user's model selection is
  written to the target's `orvlet-local` entry. Restoring that file revokes the target key.
- Engine keys reach the engine only as hashes. The TypeScript key store, Engine control messages,
  loopback gateway and route enforcement are implemented in
  `packages/desktop/src/main/orvletEngineAgentKeys.ts`,
  `packages/desktop/native/orvlet-engine/Sources/OrvletEngine/EngineAPIKeys.swift`, and the shared
  Host/Main and Main/Engine protocols. The Host passes a key only to the selected terminal process or
  config writer; ordinary provider endpoints retain their existing keyless-only launcher rule.

## Catalog

`@orvlet/shared/agent-launchers` (pure: no I/O). Each target has an id, a title, a command name on
`PATH`, an install hint, the wire protocols it can use (`openai-chat`, `openai-responses`,
`anthropic-messages`), how it launches, whether **Set up** is available (and which file it writes),
and a one-shot **Check** command.

| id | Title | Command | Protocol | Launch (terminal tab) | Set up writes |
| --- | --- | --- | --- | --- | --- |
| `claude-code` | Claude Code | `claude` | Anthropic Messages | `claude --model <m> --settings '{"modelPicker":{"options":[{"model":"<m>","behavesAs":"claude-haiku-4-5"}]}}'` with `ANTHROPIC_BASE_URL=<origin+path without /v1>`, `ANTHROPIC_AUTH_TOKEN=orvlet-local-no-key`, `ANTHROPIC_MODEL`, `ANTHROPIC_DEFAULT_OPUS_MODEL`, `ANTHROPIC_DEFAULT_SONNET_MODEL`, `ANTHROPIC_DEFAULT_HAIKU_MODEL` = `<m>`, `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1`, `CLAUDE_CODE_ATTRIBUTION_HEADER=0`, `CLAUDE_CODE_AUTO_MODE_SERVER=0` (row 3376: auto mode's permission classifier runs against the local endpoint, never a Claude server), `MAX_THINKING_TOKENS=0`. Without the session settings Claude Code 2.1.296 treats an unknown model id as a current Claude model and sends adaptive `thinking` and `output_config.effort`, which a local server cannot honor; with them it sends `thinking: {type: "disabled"}` and no effort (captured request bodies, row 470). The `--settings` value applies to that session only and writes no file | — (launch only: its settings file has no per-provider profile, so writing it would change every Claude Code session) |
| `codex` | Codex | `codex` | OpenAI Responses | `codex -c model_provider="orvlet-local" -c model="<m>" -c model_providers.orvlet-local={name=…,base_url=…,wire_api="responses"}`, plus `-c web_search="disabled" -c features.multi_agent=false -c model_reasoning_summary="none"` so Codex sends no hosted web-search tool, no sub-agent `namespace` tools and no reasoning-summary request, which a local Responses server cannot serve (Codex 0.175.0 removed the legacy `-c model_supports_reasoning_summaries=false` key while retaining `model_reasoning_summary="none"`) | `~/.codex/config.toml` (`$CODEX_HOME/config.toml` when set): a marked block with `[model_providers.orvlet-local]` and `[profiles.orvlet-local]`, so `codex --profile orvlet-local` works outside Orvlet. Launch always passes the `-c` overrides (they take precedence over the file). The user's default model is not changed. |
| `opencode` | OpenCode | `opencode` | OpenAI Chat Completions | `opencode --model orvlet-local/<m>` with `OPENCODE_CONFIG_CONTENT` = a config that adds provider `orvlet-local` (`@ai-sdk/openai-compatible`, `options.baseURL`, the model) and `OPENCODE_DISABLE_AUTOUPDATE=1` | `~/.config/opencode/opencode.json` (`$XDG_CONFIG_HOME/opencode/opencode.json`): adds or replaces `provider["orvlet-local"]`; other keys are kept; the default `model` is not changed |
| `pi` | Pi | `pi` | OpenAI Chat Completions or Responses, Anthropic Messages | `pi --provider orvlet-local --model <m>` with `PI_OFFLINE=1`; **needs Set up first** (Pi reads custom providers only from its models file) | `~/.pi/agent/models.json` (`$PI_CODING_AGENT_DIR/models.json`): adds or replaces `providers["orvlet-local"]` (`baseUrl`, `api`, `apiKey: "orvlet-local-no-key"`, the model) |
| `hermes` | Hermes | `hermes` | OpenAI Chat Completions | `hermes chat --provider orvlet-local --model <m>`; **needs Set up first** | `~/.hermes/config.yaml` (`$HERMES_HOME/config.yaml`): adds or replaces `providers.orvlet-local.base_url`; comments and other keys are kept; `model.provider` is not changed |
| `goose` | Goose | `goose` | OpenAI Chat Completions | `goose session` with `GOOSE_PROVIDER=openai`, `GOOSE_MODEL=<m>`, `OPENAI_HOST=<origin>`, `OPENAI_BASE_PATH=<path>/chat/completions`, `OPENAI_API_KEY=orvlet-local-no-key`, `GOOSE_DISABLE_TELEMETRY=1` | `~/.config/goose/custom_providers/orvlet-local.json` (`$GOOSE_PATH_ROOT/config/custom_providers/…` when set and absolute; the `~/.config` part follows `$XDG_CONFIG_HOME`): Goose's own custom-provider file — one declarative provider named `orvlet-local` (`engine: "openai"`, `base_url: <base>/chat/completions`, the model, `supports_streaming: true`, `requires_auth: false`). For an Orvlet Engine agent key the key is written as an `Authorization: Bearer …` request header, Goose's declarative format having no literal key field (mode 0600 like the other writers). The file is entirely Orvlet's entry; Goose's `config.yaml` and its default provider are never touched. Outside Orvlet the user picks it with `GOOSE_PROVIDER=orvlet-local`, `goose configure`, or the Goose desktop provider picker. Launch keeps passing its own environment (it takes precedence), so Launch and Check work whether or not Goose was set up. Verified against Goose's documented format and the installed `goose` CLI (NEXT-15 probe: provider loads, posts to the full `chat/completions` URL, the bearer header arrives verbatim). |
| `aider` | Aider | `aider` | OpenAI Chat Completions | `aider --model openai/<m> --analytics-disable --no-check-update` with `OPENAI_API_BASE=<base>`, `OPENAI_API_KEY=orvlet-local-no-key` | — (launch only: `~/.aider.conf.yml` is one flat settings file with no named providers, so writing it would change Aider's default model everywhere — the same reason Claude Code is launch only. Aider's per-model settings file could carry the endpoint per model, but that route is not verified against a real Aider, and Orvlet does not ship unverified writers.) |
| `open-webui` | Open WebUI | `open-webui` | OpenAI Chat Completions | `open-webui serve --host 127.0.0.1 --port 8080` with `OPENAI_API_BASE_URL=<base>`, `OPENAI_API_KEY=orvlet-local-no-key`, `ENABLE_OLLAMA_API=false`, `DO_NOT_TRACK=true`, `SCARF_NO_ANALYTICS=true`, `ANONYMIZED_TELEMETRY=false`. It binds to loopback only; the terminal shows the address to open. | — |

- An endpoint's protocol comes from the provider the user picked (its API type) or from the custom
  endpoint form. A target that cannot use that protocol is disabled with "<Title> needs an
  <protocol> endpoint." (Codex needs Responses; Claude Code needs Anthropic Messages).
- `<base>` is the endpoint URL without a trailing `/`; `<origin>` is its scheme, host and port;
  `<path>` its path. For Anthropic Messages the base URL given to Claude Code drops a trailing `/v1`
  because Claude Code adds `/v1/messages` itself.
- The command-line preview shown before **Launch** is exactly what runs (argv, environment names
  and values set by Orvlet, working folder).

## Launch

```text
Settings → Coding agents → Use a local model
  renderer ── IAgentLauncherService.prepareLaunch({ targetId, endpoint, model, cwd }) ──> Local Host
  Host: validate (installed, local endpoint, protocol, needs-setup), build argv/env, register launch
        (id, 60 s, taken once) → { launchId, title, commandLine }
  renderer: leave Settings, open a side-pane terminal tab with that id
  terminal service: create({ handoffId: launchId }) takes the launch → node-pty runs the agent
```

- The Local Host (`packages/services/src/agent-launchers/`) is the single owner of launches and
  set-up state. Main owns nothing here and no IPC channel is added. The renderer never supplies a
  command, arguments or environment: only the target id, endpoint, model and the working folder.
- The terminal service's `handoffId` parameter carries any Host-prepared program launch (a terminal
  handoff, `specs/terminal-handoff.md`, or an agent launch); an unknown, used or expired id fails
  with "This terminal handoff is no longer available." Launch ids are random UUIDs.
- The working folder is the active **local** project folder. A remote workspace is refused
  ("Launching another agent needs a local project."), and so is a folder that does not exist.
- Environment: the agent environment allowlist of `specs/external-agents.md` (`PATH`, `HOME`,
  `USER`, `SHELL`, `TMPDIR`, `LANG`, `LC_*`, `TERM`, `XDG_*`, `SSH_AUTH_SOCK`, proxies,
  `NODE_EXTRA_CA_CERTS`), the agents' config-folder variables when set (`CODEX_HOME`,
  `PI_CODING_AGENT_DIR`, `HERMES_HOME`, `XDG_CONFIG_HOME`, so a launch reads the file Set up wrote),
  no `ORVLET_*` variable, `TERM=xterm-256color`, plus the target's variables. Orvlet's provider keys are never in it.
- The tab is titled "<Title> · <model>". The process is an ordinary terminal process of this Host:
  closing the tab or quitting Orvlet ends it (SIGHUP), like any terminal tab.
- Input after the program exits: once the agent has ended, the Host no longer knows the terminal
  and refuses writes ("Terminal not found"). Keystrokes and xterm's own automatic replies sent to
  the ended tab are dropped (`packages/ui/src/terminal/terminalInputWrite.ts`) rather than raising an
  unhandled rejection in the renderer; other write failures are logged.
- Logs: target id, model length, protocol and exit code; never the endpoint's path, prompts or
  environment values.

## Terminal agents (their own settings)

Settings → Coding agents → **Run in a terminal** lists coding agents installed on this Mac and
starts one, as it is, in an Orvlet terminal tab of the active local project: the agent uses its own
sign-in, model choice and configuration, exactly as when the user types its command in a terminal.
Orvlet passes no endpoint, model, key or flag, writes nothing and reads none of the agent's files.
This is how agents that cannot use a local model (for example Cursor Agent, GitHub Copilot CLI or
Amp) run beside Orvlet, and how any launcher target runs with its own settings.

- Catalog (`TERMINAL_AGENT_TARGETS` in `@orvlet/shared/agent-launcher-extras`): id, title, command on
  `PATH`, install hint. Detection is the same PATH lookup (nothing executed); a missing agent shows
  **Not installed** with the hint.

  | id | Title | Command |
  | --- | --- | --- |
  | `claude-code` | Claude Code | `claude` |
  | `codex` | Codex | `codex` |
  | `gemini` | Gemini CLI | `gemini` |
  | `opencode` | OpenCode | `opencode` |
  | `pi` | Pi | `pi` |
  | `hermes` | Hermes | `hermes` |
  | `goose` | Goose | `goose` |
  | `aider` | Aider | `aider` |
  | `cursor-agent` | Cursor Agent | `cursor-agent` |
  | `copilot` | GitHub Copilot CLI | `copilot` |
  | `amp` | Amp | `amp` |
  | `qwen` | Qwen Code | `qwen` |
  | `crush` | Crush | `crush` |
  | `kimi` | Kimi CLI | `kimi` |
  | `auggie` | Auggie | `auggie` |
  | `droid` | Droid | `droid` |
  | `openhands` | OpenHands | `openhands` |
  | `cline` | Cline | `cline` |
  | `continue` | Continue CLI | `cn` |
  | `plandex` | Plandex | `plandex` |
  | `kilocode` | Kilo Code | `kilocode` |
  | `amazon-q` | Amazon Q Developer | `q` |
  | `codebuff` | Codebuff | `codebuff` |
  | `gptme` | gptme | `gptme` |
  | `jules` | Jules | `jules` |

- `IAgentLauncherService.listTerminalAgents()` returns the catalog with detection;
  `prepareTerminalAgentLaunch({ agentId, cwd, workspaceIdentity? })` validates the id against the
  catalog (the renderer never sends a command), the local folder rules of **Launch** above (remote
  identity and missing folder refused) and that the program is installed, then registers a launch
  exactly like **Launch**: a random id, taken once within 60 seconds by the terminal service, argv
  `[<resolved path>]` with no arguments, the agent environment allowlist plus the agents'
  config-folder variables (no `ORVLET_*` variable, none of Orvlet's keys), `TERM=xterm-256color`.
  The tab is titled with the agent's title. Closing the tab or quitting Orvlet ends it (SIGHUP).
- Logs: the agent id and exit code only.

## Set up and Restore

- **Preview** (`previewSetup`) reads the target file (absent is fine), computes the new text and
  returns the path, whether the file exists, the full new text and a line diff. Nothing is written.
- **Apply** (`applySetup`) repeats the computation, refuses when the file changed since the
  preview (SHA-256 of the previewed text; "<file> changed since the preview. Review the change
  again."), then:
  1. copies the current file (or records that there was none) to
     `~/.orvlet/agent-launchers/backups/<targetId>/<timestamp>-<basename>` (mode 0600, folder 0700);
  2. writes the new text atomically (temp file + rename in the same folder, mode kept, 0600 for a
     new file, parent folders created 0700). A config that is a symbolic link (a dotfiles setup) is
     written at the link's target, in the target's folder, so the link stays a link; a link to a
     missing file is refused ("… is a link to a missing file; fix the link first."). Restore writes
     the same way;
  3. records `{ targetId, path, backupPath | null, writtenSha256, endpoint origin, model, at }` in
     `~/.orvlet/agent-launchers/setups.json` (atomic, 0600, under a file lock).
- Writers change only Orvlet's own entry (`orvlet-local`) and keep everything else:
  - JSON (OpenCode, Pi, Goose): parsed and re-serialized with two-space indentation; a file that is not
    plain JSON (comments, trailing commas) or whose top level is not an object is refused with
    "<file> is not plain JSON; edit it by hand or remove it first." A file with a number that would
    not be written back exactly (`1.0`, `1e3`, integers beyond 2^53) is refused too ("… contains the
    number N, which would not be written back exactly; add the entry by hand."). It is never
    rewritten. Goose's file holds one provider: Orvlet's fields replace the previous write, unknown
    extra fields are kept, and a file whose provider `name` is some other provider is refused
    ("… describes a different Goose provider; remove it first.") rather than taken over.
  - TOML (Codex): text-based. The block between `# >>> orvlet agent launcher >>>` and
    `# <<< orvlet agent launcher <<<` is replaced (or appended); the rest of the file is kept byte
    for byte. The result must parse (smol-toml); a user-defined `model_providers.orvlet-local` or
    `profiles.orvlet-local` outside the block is refused ("… already defines orvlet-local; remove it
    first.").
  - YAML (Hermes): edited as text when `providers` is a block map or absent (the
    `orvlet-local:`/`base_url:` lines are inserted or the `base_url` line replaced; every other byte,
    comment and line ending stays), checked by parsing the result. Otherwise (a flow-style
    `providers`, an entry of another shape) the `yaml` document model is used, which keeps comments
    and key order but may reformat; the preview's diff shows exactly what changes. A file that does
    not parse or whose top level is not a map is refused.
- Setting up again over Orvlet's own unchanged write keeps the first backup (the file as it was
  before Orvlet); when the user changed the file in between, the new backup (with their changes)
  replaces it.
- **Restore** puts back that backup when the file still has the content Orvlet
  wrote (SHA-256 match), or deletes the file when there was none before. When the file changed since
  Orvlet wrote it, Restore is refused with "<file> changed after Orvlet set it up. Restore anyway
  replaces those changes." unless the user confirms **Restore anyway** (`force: true`). After a
  restore the record is removed; the backup file is kept.
- The list shows, per target, whether it is set up (a record exists), the file, and when.

## Check (compatibility matrix)

**Check** runs the agent's own non-interactive mode once against the endpoint and records the
result. It is an explicit action per target, with the model the user picked:

| id | One-shot command |
| --- | --- |
| `claude-code` | `claude -p <prompt> --model <m> --settings <launch settings>` (launch environment) |
| `codex` | `codex exec --skip-git-repo-check <launch -c flags> <prompt>` |
| `opencode` | `opencode run --standalone --model orvlet-local/<m> <prompt>` (launch environment; `--standalone` gives Check a private server, so it never contends for the well-known port of the user's own OpenCode background service) |
| `pi` | `pi -p --provider orvlet-local --model <m> <prompt>` (needs Set up) |
| `hermes` | `hermes -z <prompt> --provider orvlet-local --model <m>` (needs Set up; the process environment carries `OPENAI_API_KEY` set to the endpoint key or the placeholder, because Hermes 0.22 treats a `providers.<id>` entry alone as not configured; no user config is touched) |
| `goose` | `goose run -t <prompt>` (launch environment) |
| `aider` | `aider --message <prompt> --yes-always --no-git --no-auto-commits --model openai/<m> --analytics-disable --no-check-update` |
| `open-webui` | none (not a coding agent) |

- Each Check creates a fresh, non-secret 128-bit challenge and asks the agent to return only that
  token. It runs in a fresh empty temporary working folder and temporary HOME/config roots
  (removed afterwards), with stdin closed, a 3-minute limit (then SIGTERM, SIGKILL after 3 s,
  process group), and output capped at 64 KiB. Pi and Hermes receive temporary Orvlet provider
  files that point to the check proxy; the user's set-up files are only read for the existing
  Set-up-first eligibility check and are never modified.
- The Host closes outstanding launch measurement proxies on launcher shutdown, including taken
  launches whose terminal has not reported an exit.
- Check creates an ephemeral proxy bound to `127.0.0.1` and configures the one-shot agent to use it.
  The proxy forwards requests to the selected local endpoint, removes every child-supplied
  authorization, API-key and cookie header, does not follow redirects, and records no request
  content. For the built-in Engine source only, the Host injects the Main-resolved target-scoped
  agent key after removing child headers, and only to the validated loopback `/v1` Engine gateway;
  ordinary keyless local endpoints receive no credential. A discovery request or request for a
  different model does not qualify. The proxy forwards only `GET /models` and the selected
  protocol's inference `POST` route. A check passes only when the selected endpoint returns a
  successful response to a POST on the selected protocol's inference route with the selected model
  and current challenge, and the agent process outputs that exact challenge on its own line (ANSI
  styling is ignored for the comparison). The endpoint half is witnessed in the response's visible
  text: streamed answers split the token across framed deltas, so the proxy concatenates the
  protocol's text deltas (and non-streamed text fields) before looking for the challenge. A CLI
  readiness banner or prompt echo alone cannot pass.
- Result: `passed` only under both endpoint-response and process-output conditions above; `failed`
  otherwise, with the exit code, whether it timed out, and the last 400 characters of output.
  Duration is recorded. The matrix is evidence of a real Check run on this Mac; the test suite's
  fake agents and local fake server do not qualify as real-agent wire verification.
- The newest result per target and model is kept in `~/.orvlet/agent-launchers/checks.json`
  (atomic, 0600, at most 200 entries, oldest dropped). Settings shows the matrix: agent, model,
  endpoint origin, result, duration, when.
- The agent's own permission rules apply: the prompt asks for no tool, the folder is empty, and
  Orvlet adds no flag that loosens its approvals.
- **Check all installed** runs Check for every installed, checkable target that can use the chosen
  endpoint's protocol and that does not need a missing Set up, one after another (never in
  parallel), with the same model; each result is recorded as above. It stops when the user leaves
  Settings; results already recorded stay.
- **Copy as Markdown** copies the recorded matrix (`agentLauncherCheckMatrixMarkdown`: agent,
  model, server origin, protocol, result, duration, date; newest first) so the user can keep a record
  of real runs. The matrix only ever contains checks that really ran on this Mac.

## Verification

- `packages/services/test/agentLaunchers.test.ts`, pure part: catalog, endpoint validation (public
  hosts, credentials, query refused), protocol gating, launch argv/env per target, the TOML block
  writer (append, replace, conflict, keeps bytes), JSON writers (keep unknown keys, refuse JSONC),
  YAML writer (keeps comments), Anthropic base URL without `/v1`.
- `packages/services/test/agentLaunchers.test.ts`, Host part (temporary HOME, fake agents on `PATH`,
  a fake OpenAI-compatible model server on 127.0.0.1): detection, prepareLaunch refusals
  (not installed, public endpoint, needs Set up, remote/missing folder), a launch taken once and
  expiring, preview/apply/restore with backups (file created, file changed since preview, changed
  since set up and **Restore anyway**), and Check running fake `opencode`, `codex`, `pi` and
  `claude` programs that read the configuration Orvlet produced and call the fake server, recording
  passed and failed results.
- `packages/services/test/terminalAgents.test.ts`: the terminal agent catalog (unique ids and
  commands, at least 25 entries), detection of fake agents on `PATH`, and refusals (unknown id, not
  installed, remote identity, missing folder). A fake executable for every catalog command is
  prepared and taken through the Host launch handoff, checking its resolved path, empty argv, local
  working folder, title, terminal type and filtered environment. One representative fake agent is
  also run by the real terminal service in a PTY, proving tab output and one-time consumption.
  These fake-program checks establish catalog and generic handoff coverage only; they do not
  establish compatibility with the real third-party CLIs.
- `packages/ui/test/agentLaunchersSection.test.ts`: the endpoints offered (enabled, local, keyless
  providers with a known protocol) and the terminal request reaching the shell's listener.
- Real app (isolated profile): Settings → Coding agents → Use a local model lists the detected
  agents, Launch opens a terminal tab running the program with the previewed command line.
- `packages/services/test/agentLauncherRealCli.row355.test.ts` (rows 355 and 535): Check runs the
  real installed opencode, codex, Claude Code, Pi and Hermes CLIs once each against a scripted
  streaming model server on an ephemeral 127.0.0.1 port, with an isolated HOME and a PATH holding
  only the agent and Node. Pi and Hermes first get the product's own Set up preview and apply in
  that throwaway HOME. It asserts the real agent reached the loopback endpoint and Check recorded
  `passed`. Each agent is skipped when not installed. Aider, Goose and the rest of the catalog are
  not installed on the verifying Mac and are not verified by this test.
- `tests/agent-launcher-live-launch.row470.test.ts` (row 470, opt-in): the real installed
  opencode, codex and Claude Code CLIs are each launched through prepareLaunch/takeLaunch against a
  model loaded in the real Orvlet Engine, through Main's request handler and key stores and the
  Host's engine bridge, in a pseudo-terminal under a loopback-only `sandbox-exec` profile with a
  throwaway HOME. Each answers one prompt through its agent key; after Revoke the running gateway
  answers 401 and the agent's next request is not served; the agent must show the engine's own
  401 message (`tests/fixtures/agent-launcher-refusal.row470.mjs`, checked against the recorded
  screens by `tests/agent-launcher-refusal.row470.test.ts`). The Settings button itself is not
  clicked by this test, and its agent-key store uses a reversible stand-in for safeStorage.
- `tests/fixtures/agent-launcher-engine-real-app.row470.mjs` (row 470, opt-in real app): the source
  desktop app on a disposable home with `--use-mock-keychain` (Main's real agent-key store sealed
  with Electron safeStorage) and the bundled engine. Settings → Local models → Orvlet Engine:
  Start, Show models, Load (an APFS clone of the cached `mlx-community/Qwen3-0.6B-4bit`), Add as
  provider. Settings → Coding agents: Model server "Orvlet Engine (on this Mac)", the agent's
  protocol and model, **Launch**; the agent runs in the app's terminal tab through a PATH shim that
  wraps the installed CLI in the loopback-only `sandbox-exec` profile (the fixture asserts the row
  lists the shim). The question typed in that tab is answered; Copy key (captured in the page, not
  the system clipboard) lists models on the loopback gateway; **Revoke**; then the copied key is
  refused. First with the agent key as the engine's only key (the gateway stops: connection
  refused, the next question is not answered), then, after creating a named key in Settings → Model
  library → Engine → API keys, for opencode, codex and Claude Code (401, and the agent shows the
  engine's 401 message in its tab).
- Not verified here: real third-party agents against a real model (the matrix needs real runs on a
  machine with those agents and a model; recorded results are the user's own).

## Client limits follow the Engine's loaded context (row 2194)

When the Engine source is selected and the chosen model is a Flint model the Engine has loaded, Set up (preview and apply) and Check read the loaded model's context from the Engine state and write `flintClientLimits(context)` into the Pi and OpenCode entries: the context, and a generation budget of 65,536 tokens when the context is at least 131,072, otherwise half the context. Any other model, an unloaded Flint, an unreadable Engine state or no Engine leaves the written config exactly as before. Orvlet's own model description for a Flint model carries the same budget as `maxOutputTokens` next to the context it is served with. Nothing is stored outside the written configs.

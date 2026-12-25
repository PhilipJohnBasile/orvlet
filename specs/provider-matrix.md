# Provider matrix (row 3234)

Every provider T3 Code supports can be chosen in Orvlet's Agent menu (Settings → Coding agents lists them
first). This page says, per provider and capability, what is true **today**. Each cell is `yes`, `no — why`
or `unproven — what is missing`. A cell is `yes` only when a run proved it; the evidence column names the run.
Nothing here is a claim about a real account: Orvlet never reads another tool's credentials, never reports
"signed in" (it cannot know), and has not sent a real prompt through any signed-in agent (that uses the
owner's account and needs the owner's yes).

Legend for the runs: **H** = real binary, protocol handshake only, no prompt
(`docs/parity-workstreams/receipts/m13-handshakes-20261105/handshakes.json`); **F** = scripted stand-in over
real stdio in the runtime (`apps/orvlet-cli/packages/bootstrap/test/external-agent-native-app.test.ts`,
`apps/orvlet-cli/packages/adapters/test/external-agent-*.test.ts`); **R** = the real binary ran a turn with
no account (Muse's built-in `echo` provider); **C** = the real binary's catalog read without a model call.

## Providers and how Orvlet talks to them

| Provider | Catalog id | Command | Protocol | Installed here |
| --- | --- | --- | --- | --- |
| Codex | `codex` | `codex-acp`, else `codex app-server` | ACP, else Codex app-server | yes (`codex`) |
| Claude Code | `claude-code` | `claude-agent-acp`, else `claude` | ACP, else Claude stream-json | yes (`claude`) |
| Cursor | `cursor` | `cursor-agent acp`, else `cursor agent acp` | Cursor local runtime (`cursor-local`) | yes |
| Grok Build | `grok` | `grok agent stdio` | ACP | yes |
| OpenCode | `opencode` | `opencode acp` | ACP | yes |
| Pi | `pi` | `pi --mode rpc` | Pi RPC | yes |
| Antigravity | `antigravity` | `agy acp` | ACP | yes |
| Kiro | `kiro` | `kiro-cli acp --agent-engine=v3` | ACP | no (fetched to a lane folder for H) |
| Muse Code | `muse` | `muse serve` | Muse session protocol | yes |
| fx | `fx` | `fx acp` | ACP | no (fetched to a lane folder for H) |
| ACP Registry agents (for example GitHub Copilot) | any registry id | installed by Orvlet into its own folder | ACP | Copilot and Antigravity installed from the real registry in a throwaway home |

## Capabilities

Rows are capabilities, columns are providers. `ACP*` means the generic ACP adapter with the cell's agent.

| Capability | Codex | Claude Code | Cursor | Grok | OpenCode | Pi | Antigravity | Kiro | Muse | fx | Registry (Copilot) |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| In the Agent menu / detected | yes (app run: listed in Settings; a real task ran) | yes (F) | yes (H) | yes (H) | yes (H) | yes (F, H) | yes (H) | yes (H) | yes (F, R) | yes (H) | yes (real registry) |
| Signed in | unproven — Orvlet never reads or reports login | same | same | same | same | same | same | same | same | no — `fx acp` answered "sign in" (H) | unproven |
| Streaming text and reasoning | yes (F) | yes (F) | unproven — real turn needs the owner's account | unproven (same) | unproven (same) | yes (F) | unproven (same) | unproven (same) | yes (R) | unproven (same) | unproven (same) |
| Tools in the timeline | yes (F) | yes (F) | yes (ACP fake) | yes (ACP fake) | yes (ACP fake) | yes (F) | yes (ACP fake) | yes (ACP fake) | unproven — the echo provider calls no tools | yes (ACP fake) | yes (ACP fake) |
| Approvals (Allow once / Deny) | yes (F) | yes (F) | yes (ACP fake) | yes (ACP fake) | yes (ACP fake) | yes (F; reads run, other tools ask through an Orvlet extension) | yes (ACP fake) | yes (ACP fake) | unproven — no scripted Muse run yet | yes (ACP fake) | yes (ACP fake) |
| Usage | yes (F) | yes (F) | yes if the agent sends `usage_update` (ACP fake) | same | same | no — Pi's per-message usage is not mapped yet | same | same | unproven — no scripted Muse run yet | same | same |
| Cancel | yes (F) | yes (F) | yes (ACP fake) | yes (ACP fake) | yes (ACP fake) | yes (F) | yes (ACP fake) | yes (ACP fake) | unproven — no scripted Muse run yet | yes (ACP fake) | yes (ACP fake) |
| Models and effort from the agent | yes (C: 8 models, efforts per model) | yes (C: 13 models, effort levels per model) | unproven — needs `session/new` on a signed-in agent | same | same | no — Pi `get_available_models` not wired yet | same as Cursor | no — Kiro reports no config options in `initialize` | no — not wired | no | unproven |
| Slash commands and skills in the composer | no — Codex `skills/list` not wired | yes in the adapter (C: 72 commands); composer menu not built | unproven | unproven | unproven | no — `get_commands` not wired | unproven | unproven | no | unproven | unproven |
| Resume a task | yes (F: `thread/resume`) | yes (F: `--resume`) | yes (`loadSession`, H) | yes (H) | yes (H) | yes (F: `--session-id`) | yes (H) | no — Kiro announces `loadSession: false` (H); a new session starts and the timeline says so | unproven — the session id is saved; a real resume has not been run | unproven | yes (H) |
| Native fork | no — `thread/fork` not wired | no — not wired | no | no | yes in the adapter (announces `fork`; fake only) | no | no | no | no | no | no |
| Rollback | no — not implemented for this protocol | no — not implemented for this protocol | yes — starts a fresh session and says so | yes — starts a fresh session and says so | yes — starts a fresh session and says so | no — not implemented for this protocol | yes — starts a fresh session and says so | yes — starts a fresh session and says so | no — not implemented for this protocol | yes — starts a fresh session and says so | yes — starts a fresh session and says so |
| List native sessions for import | no | no | yes in the adapter (announces `list`, H) | same | yes (R: real `session/list` round trip) | no | same as Cursor | no | no | no | unproven |
| Client terminals | n/a — runs its own | n/a | opt-in capability, fake only | same | same | n/a | same | same | n/a | same | same |
| Sign-in driven from Orvlet | no — use `codex login` | no — use the tool's login | adapter has `authenticate` (fake); no card UI | same | same | n/a | same (Google methods listed, H) | same | no — `muse login` | no — `fx login` | same |
| Version and Update on the card | yes (command shown, runs only on confirmation) | yes | yes | yes | yes | yes | yes | no — no known update command | no | no | no — managed install: remove and add again |
| Administrator allow-list and pins | yes (F) | yes (F) | yes | yes | yes | yes | yes | yes | yes | yes | yes |
| Real turn through a signed-in agent | unproven — BLOCKED-OWNER | unproven — BLOCKED-OWNER | unproven — BLOCKED-OWNER | unproven — BLOCKED-OWNER | unproven — BLOCKED-OWNER | unproven — BLOCKED-OWNER | unproven — BLOCKED-OWNER | unproven — BLOCKED-OWNER | yes (R, no account) | unproven — BLOCKED-OWNER | unproven — BLOCKED-OWNER |

## How a cell changes

A cell moves to `yes` only with a run: a handshake or catalog read (H, C), a runtime test over a scripted
stand-in (F) for protocol behaviour, or a real turn (R). `unproven — BLOCKED-OWNER` cells need the owner's yes
and an account: run one real prompt in the Agent menu on that provider and keep the receipt.

# Safe mode

Ledger row 1650 (design idea from Claude Code's `--safe-mode`, no code copied). Safe mode starts
the desktop app or one CLI session with every customization source off for that run only, so the
user can tell whether a broken customization causes a problem and re-enable items one at a time.
Unlike restricted mode (`specs/restricted-headless-mode-v153-row1384.md`) it keeps the tools,
settings, providers and permissions; it only skips customizations.

## Starting it

- CLI: `orvlet --safe-mode …` (any command that starts an agent: the TUI, `-p`, `exec`,
  `--target`, `app-server`/`acp`). The CLI prints the notice to stderr:
  `Safe mode: extensions, plugins, hooks, skills, MCP servers, custom instructions, status scripts are off for this run. No setting or file was changed; restart without safe mode to turn them back on.`
- Desktop: **Help ▸ Troubleshooting ▸ Restart in Safe Mode** relaunches the app with
  `--safe-mode` (every other launch argument kept). In safe mode the same item reads **Restart
  Normally (Leave Safe Mode)** and relaunches without it. Launching `Orvlet.app --args --safe-mode`
  works too.
- `ORVLET_SAFE_MODE=1`: the switch's carrier between processes. The CLI switch sets it for its own
  process and the agent processes it starts. Desktop Main sets it from its own launch arguments
  before any Host, scheduler or agent process is spawned, and removes an inherited value on a normal
  launch (so Restart Normally always leaves safe mode). Any value other than `1` means off. An agent
  started by hand with it set runs in safe mode.

## What is skipped (bootstrap, `apps/orvlet-cli/packages/bootstrap/src/app/safe-mode.ts`)

| Item | How |
| --- | --- |
| Extensions | No session extension is loaded. |
| Plugins | Plugin discovery does not run: no plugin commands, skills, hooks, MCP servers, agents or extensions. |
| Hooks | The user's hooks, plugin hooks, project hooks (the workspace hook root is off) and MCP tool hooks do not run. |
| Skills | The skill feature is off for the run (no Skill tool, no skill list). |
| MCP servers | The user's, project's, plugins' and inherited servers do not start. Orvlet's own built-in servers (the Host's, Browser Use) still start: they are tools, not customizations. |
| Custom instructions | AGENTS.md and the other instruction files (user and project) are not added to the context, no nested lookup runs, always-on instructions are not read, and a promoted harness (`orvlet harness`, row 1596) is not added. |
| Status scripts | The TUI's status-line script never runs; the status line shows `[script: off in safe mode; suspended]`. |

Everything else is unchanged: providers and models, permissions and saved rules, the command
sandbox, sessions and history, custom agents and commands, web domain policy and managed policy.
No setting or file is written to enter or leave safe mode; the configuration files are read as
usual, their customizations are only not applied.

## Banner

- Desktop: while the launch is in safe mode the renderer shows a persistent banner (bottom of the
  window, not dismissable) listing what is off and a **Restart normally** button. The renderer reads
  the state from Main through `IPlatformService.getSafeModeState` (`orvlet:get-safe-mode-state`).
  Below that it names the configured items this run skips: **MCP servers not started:** each server
  name of `mcp.servers` and **Hooks not run:** each hook event of `hooks.events` (with a count when
  an event has several hooks), each marked `(user)` for `~/.orvlet/cli/config.json` or `(project)`
  for the active project's `.orvlet/config.json`. The Local Host reads those two files
  (`ISystemService.listSafeModeConfiguredItems`, at most 1 MiB each, nothing written); a missing or
  unreadable file adds nothing, and for a remote project only the user's file is read.
- CLI: the notice above at start.

## Verification

- `apps/orvlet-cli/packages/bootstrap/test/safe-mode-row1650.test.ts`: a real app and a scripted
  loopback model in an isolated home with a deliberately broken hook and MCP server and a project
  AGENTS.md: in safe mode neither runs, AGENTS.md is not sent, Read and Bash are still offered, the
  Skill tool is not, and neither file changed; a normal start runs both and sends AGENTS.md again.
- `apps/orvlet-cli/packages/cli/test/safe-mode-row1650.test.ts`: the built CLI's `--safe-mode -p`
  prints the notice and skips a broken hook; the same run without the switch runs it; the status
  script runner refuses in safe mode; relaunch arguments add or remove only the switch.
- The isolated Electron run of the v508 wave (receipts under
  `docs/parity-workstreams/receipts/1650-safe-mode-20261020/`) covers the desktop banner.
- `tests/fixtures/safe-mode-restart-real-app.row1650.mjs`: a profile with a broken MCP server and a
  broken hook in the user config; Help ▸ Troubleshooting ▸ Restart in Safe Mode relaunches into safe
  mode, the banner names both items, neither runs, Restart Normally relaunches without safe mode and
  both run again, and the config and settings files are byte-identical throughout.

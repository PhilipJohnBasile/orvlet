# Harness configuration exposure scan (row 1968)

## Goal

`orvlet security exposure` checks Orvlet's own agent configuration for risky exposures, locally and
without network: secrets written in plain configuration, overly broad permissions and project hooks
that run without review. It never prints a secret value.

`orvlet doctor` runs the same scan over the user's home and the working directory and adds one
summary line — `config exposures: 2 high · 1 medium (orvlet security exposure for details)` or
`config exposures: none found (heuristic)` — and, with `--json`, a `configExposures` object with
the counts per severity. A configuration file that cannot be read (other than missing) does not
fail doctor; the line says the scan could not finish and why. Doctor never prints a finding's
path or message, so nothing about a secret's location reaches a pasted doctor report.

## Inputs (read only)

- User scope: `<home>/.orvlet/cli/config.json` (`mcpServers`, `hooks`), `<home>/.agents/mcp.json`,
  `<home>/.orvlet/cli/command-sandbox.json` (`permissionProfiles`, sandbox policy).
- Project scope: `<project>/orvlet.json`, `<project>/.orvlet/config.json`, `<project>/.agents/mcp.json`.
- A missing file is skipped; an unparseable file is one `config.unreadable` finding (low).
- Nothing is written. `--home` and `--project` choose the roots (defaults: the user's home and cwd).

## Rules (stable ids)

| Id | Severity | Meaning |
| --- | --- | --- |
| `exposure.secret-in-env` | high | An MCP `env`/`headers` value, URL or hook command matches a known secret token shape, a URL carries `user:password@`, or a secret-named key (`*token*`, `*secret*`, `*password*`, `*api_key*`, `authorization`) holds a literal rather than a `${NAME}` reference. |
| `exposure.project-hook` | high | A project file declares hooks. They run only after folder trust and per-declaration review; the finding lists them so the review is informed. |
| `exposure.hook-fail-open` | low | A hook that gates tool calls (`PreToolUse`, `PermissionRequest`) has no `onFailure: "block"`. |
| `exposure.profile-full-access` | medium | A permission profile or sandbox policy uses `full-access` mode. |
| `exposure.profile-network-on` | medium | A profile or policy sets `network: "on"` together with a writable mode. |
| `exposure.profile-auto-approve-wide` | high | `autoApprove` with `full-access`. |
| `exposure.writable-root-broad` | high | An extra writable root is `/`, the home folder or a top-level system folder. |
| `exposure.mcp-project-unpinned-command` | medium | A project MCP server runs `npx`/`uvx`/`bunx`/`pnpm dlx` or a shell (`sh -c`) command. |

Each finding has `file`, `jsonPath`, `rule`, `severity`, a plain message and never a value; the
only value-derived field is the secret rule name (for example `AWS access key id`).

## State ownership

Pure `scanHarnessExposure(inputs)` in `apps/orvlet-cli/packages/core/src/security/harness-exposure-scan.ts`
owns the rules. The CLI file reads in `cli/src/security/security-exposure-command.ts` only collect
text. Exit code: 0 no findings at or above `--fail-on` (default `none`), 1 findings, 2 error.

## Acceptance

Given fixture configs (temp folders, never the owner's real home) with an AWS-shaped key in an MCP
`env`, a project hook, a `full-access` profile and a `/` writable root, the scan reports each rule,
the output (text and JSON) contains none of the secret values, a `${TOKEN}` reference is clean, and
a clean fixture yields no findings.

## Verification

`apps/orvlet-cli/packages/core/test/harness-exposure-scan.test.ts` (rules, redaction) and
`apps/orvlet-cli/packages/cli/test/security-exposure.test.ts` (fixture folders, exit codes, the
doctor summary with a fixture `HOME`).
Not proven: a run against a real Electron-managed profile.

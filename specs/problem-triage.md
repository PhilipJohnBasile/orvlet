# Guided problem triage (ledger row 3170)

The user's own agent helps find out what is wrong with Orvlet. Everything is local and nothing is posted.

- **Playbook** (`packages/shared/src/triage-playbook.ts`, `buildTriagePlaybook`): plain text naming the app
  version and platform, the data folder (logs, settings) to read, an optional support bundle the user already
  exported (read only), five steps (ask, read logs, check known causes, propose fixes by risk, draft a report)
  and three rules: ask before any command that changes something or any fix, never post, send or upload
  anything, never print secrets.
- **App**: the command palette action **Triage a problem with my agent** and
  **Help > Troubleshooting > Triage a Problem with My Agent** open a project-less task ("No project"
  folder) whose draft holds the playbook. Before the draft opens, the app exports a fresh redacted
  support bundle under its temporary folder (`exportTriageSupportBundle`,
  `SupportBundleSession.exportForTriage`) and names that folder, the data root and the app version in
  the playbook. Nothing is uploaded and no folder picker appears. The draft is never sent for the user
  (`lib/triageEvents.ts`, `Root.tsx`, `quickPickCommands.ts`).
- **Terminal**: `orvlet triage [--agent claude|codex] [--model m]` (`triage-command.ts`) starts the chosen
  agent CLI on PATH with the playbook as its first message and the terminal attached. `--agent` defaults to
  `claude`; another name is refused; a missing CLI prints the playbook to paste. It starts no Orvlet runtime,
  so it works when the app will not start.

## Not built

The terminal command does not export its own support bundle; it names the data folder and asks the user
to export one from the app.

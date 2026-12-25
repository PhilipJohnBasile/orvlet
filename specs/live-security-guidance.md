# Live security guidance while the agent edits (row 1776)

Extends `specs/security-scan.md` (row 800) and `specs/auto-format.md`.

## Goal

When the user turns it on for a project, every edit the agent makes with `Edit`, `Write` (and the
other file-writing tools that report a `filePath`) is checked for common vulnerability patterns
while the task runs. When the lines the edit **added** match a `security_scan` rule, the tool result
gains a warning, so the warning is both in the transcript (the tool result row) and in the agent's
context for the next step. The check **never blocks the edit**: the edit is already saved, the tool
result is still a success, nothing is reverted and no approval is added.

The reviewer is local and deterministic: the same rules as `security_scan` (`apps/orvlet-cli/packages/core/src/tool/security-scan/rules.ts`),
run on the added lines only. It sends nothing anywhere, calls no model and downloads nothing.

## Setting

- **Security guidance after edits** is off by default and set per project, in the same user-level
  file as format-after-edits, `~/.orvlet/cli/auto-format.json`:
  `{ "version": 1, "projects": { "<project identity>": { "enabled": true, "securityGuidance": true } } }`.
  `enabled` (format after edits) and `securityGuidance` are independent; either may be absent.
  A project entry with neither flag true is removed. The project key is
  `workspaceIdentity?.trim() || workspacePath`. A repository cannot turn it on.
- Settings -> Command sandbox shows a second switch on the **Format after edits** card:
  "Security guidance after edits" with the sentence "Checks the lines the agent adds against
  Orvlet's local security rules and adds a warning to the result. It never blocks or reverts an
  edit."
- The Host reads and writes it through `ISystemService.getAutoFormatSettings` /
  `setAutoFormatSettings` (the update carries `securityGuidance`; omitted fields keep their value).
  The agent reads it through `FormatterPort.securityGuidanceEnabled` before each edit result.

## Behaviour

After a successful file-writing tool call, when the setting is on, for each file inside the workspace
that the call changed (`Edit`, `Write` and `HashlineEdit` report one `filePath`; `ApplyPatch` and
`ast_edit` report every file with its before and after content in `checkpointFiles`, up to 50 files):

1. The content before the edit is the tool's own `originalFile` (absent for a new file, which means
   every line is added). The content after is read from the file, or taken from `checkpointFiles`.
2. Lines of the new content that are not in the old content (multiset difference, so a moved line is
   not "added") are scanned with `scanText`, honouring `security-scan: ignore` and the
   `SECURITY.md` steering of `specs/security-scan.md`.
3. If nothing matches, the result is unchanged. Otherwise the model-visible text gains
   `Security guidance: N possible issue(s) in the lines you just added (heuristic leads, not proof; the edit was kept).`
   followed by one line per finding: `path:line [severity] rule - message`. Secret values are
   already redacted by the scanner. At most 10 findings are listed.
4. Files larger than 1 MiB, secret files (`.env`, keys) and files outside the workspace are not
   checked. A failure of the check adds nothing and never fails the edit.

## Verification

- `apps/orvlet-cli/packages/core/test/security-guidance-post-edit.test.ts`: the wrapper with a fake
  port: warning for an added `eval`, nothing for an unchanged vulnerable line, nothing when off,
  the edit result still succeeds, secrets redacted, `security-scan: ignore`, cap of 10, new file.
- `packages/shared` and `packages/services` settings tests: the flag round-trips, preserves
  `enabled`, and an entry with no flag is removed.
- `packages/ui/test/securityGuidanceSwitch.test.tsx`: the switch reads and writes the setting.

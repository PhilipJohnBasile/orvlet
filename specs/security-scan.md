# security_scan: local static scan for common issues

## Goal

The agent can check the workspace, or the uncommitted changes, for common security mistakes
without sending code anywhere: hard-coded secrets, dangerous code patterns and (only when offline
data exists) known-vulnerable dependency versions. The scan is heuristic: a finding is a lead to
review, not proof, and no finding does not mean the code is safe. The tool says both.

Validating a lead (threat model, reachability, reproduction in an isolated copy, patch retest, the
user's review and SARIF exchange) is `specs/security-finding-validation.md`.

## Tool

`security_scan({ path?, scope?, max_findings? })`

- `path`: a file or folder inside the workspace (default: the working folder).
- `scope`: `"workspace"` (default) scans the files below `path`; `"changes"` scans only the lines
  the uncommitted changes add (`git diff HEAD --unified=0`, plus untracked files that Git does not
  ignore), below `path`.
- `max_findings`: 1–500, default 100.

The output lists findings, each with `file`, `line`, `severity` (`high`, `medium`, `low`), `rule`
(a stable id such as `secret.aws-access-key` or `code.js-eval`), a short message and the matched
line with any secret value replaced by `[redacted]`. The model sees one line per finding
(`path:line [severity] rule — message`), then the counts, the files scanned, what was skipped and
the dependency advisory status.

## Fingerprints and the baseline

A scan run on a schedule should report only what is new, not the same findings every time. Each
finding carries a `fingerprint`: the first 16 hex digits of SHA-256 over the rule id, the file path,
the redacted snippet with runs of whitespace collapsed, and a line digest, followed by `:<n>`
where `n` counts earlier findings in the same scan with the same four values (0 for the first).
The line digest is the first 16 hex digits of SHA-256 over the whole scanned line (up to 2,000
characters, whitespace collapsed) before redaction. The line number is not part of it, so moving
code does not make a finding new; any change to the matched line does, including a different
secret value behind the same `[redacted]` snippet (a rotated key, a real token replacing a
dismissed test token) and changes after the 200 characters the snippet shows. The raw line and the
secret value are never stored or returned: the line digest exists only inside the scan, and the
fingerprint is a truncated hash of a hash. As with any hash, someone who already has the baseline
and can guess the whole line could confirm the guess; a baseline is meant to be committed next to
the code it describes.

A **baseline** is a JSON file in the workspace listing fingerprints the user has already seen:

```json
{ "version": 1, "findings": [
  { "fingerprint": "0f3c…:0", "rule": "code.js-eval", "file": "src/a.ts", "status": "accepted" },
  { "fingerprint": "9a41…:0", "rule": "secret.jwt", "file": "test/fixture.ts", "status": "dismissed",
    "note": "test fixture" } ] }
```

`status` is `accepted` (known, recorded from an earlier scan) or `dismissed` (the user said it is not
a problem); `note` is optional (at most 500 characters). At most 10,000 entries; `rule` and `file`
are informational. A committed baseline is shared with the team like any project file.

- `security_scan({ …, baseline })` names the baseline file (a workspace path such as
  `.orvlet/security-baseline.json`). The scan then lists only **new** findings (fingerprints not in
  the baseline) and reports counts: `known` (accepted and seen again), `dismissed` (dismissed and
  seen again) and `resolved` (baseline entries not seen in this scan). A missing baseline file is
  not an error: every finding is new and the result says the baseline does not exist yet. A file
  that is not a valid baseline is reported and every finding is new. Reading the baseline is part
  of the read-only scan: the same path rules and secret-file checks apply, and nothing is written.
- `security_baseline({ baseline, path?, dismiss?, false_positive?, note? })` records the baseline: it scans the
  workspace below `path` like `security_scan` with scope `workspace`, and writes the file with one
  entry per current finding. An entry already in the file keeps its status and note; a new one is
  `accepted`; fingerprints listed in `dismiss` (at most 100, each must be a current finding or an
  existing entry) become `dismissed` with `note`. Entries that are no longer found are dropped,
  except dismissed ones, which are kept so a dismissal survives a finding coming back. The file is
  written through the file system port with parent folders created. This is a workspace edit: it
  asks like Edit on the baseline path (project Edit rules apply), is not allowed in plan mode and
  is offered with the Full prompt profile only. The approval reviewer treats it as a file write on
  `baseline` (a baseline under `.orvlet` is a configuration path, so the reviewer always leaves that
  approval to the user), and approval prompts present it like other file edits, naming the
  baseline file. Its scan `path` gets the same checks as
  `security_scan`'s: naming a file that may contain secrets asks like Read, and a path outside the
  workspace goes through the external-folder permission (the handler also refuses a scan outside
  the workspace). The baseline's real path (after resolving symbolic links of the file, or of its
  nearest existing folder when the file does not exist yet) must be inside the workspace's real
  path; a link such as a `.orvlet` folder pointing elsewhere is refused in every permission mode,
  including Full access, and nothing is written. The result reports how many entries were added,
  kept, dismissed and dropped.

**Scheduled scans.** The bundled automation template **Daily security scan (new findings only)**
prefills a daily automation that runs `security_scan` on the whole workspace with the baseline
`.orvlet/security-baseline.json` and reports only new findings, without changing files. The draft
starts in the **plan** task mode, which never approves an edit and refuses `security_baseline`
outright (without asking), so an unattended run cannot record the baseline even if its prompt is
changed or ignored; the user can still change the mode in the editor before saving. A new
finding stays new in later runs until the user records it with `security_baseline` (or fixes it),
so an unattended run never hides a finding on its own. Checks on new commits use the existing
automation triggers (for example the pull request trigger with updates, `specs/automation-triggers.md`)
with the same prompt.

## False-positive feedback (row 1929)

`security_baseline({ …, false_positive, note? })` records fingerprints as **false positives**: the
entry becomes `dismissed` and carries `"reason": "false_positive"` (a baseline entry may carry
`reason` only with that value). Each fingerprint must be a current finding or an existing entry, as
for `dismiss`. The call is the same approved baseline edit, so only the user's approval records
feedback; the approval reviewer never answers it.

Later scans take the feedback into account: with the baseline, a false-positive finding is not
listed (it is dismissed, and it survives moving code because the fingerprint ignores line numbers),
and the baseline summary counts it separately (`falsePositive`, "N recorded as false positives").
`security_compare` marks such fingerprints on both sides (`specs/security-workflows.md`).

## Scoped SECURITY.md (row 1929)

A `SECURITY.md` in the workspace root or in any subfolder steers scans of the files at or below its
folder. Directives are lines that start (after an optional list marker) with `orvlet-scan:`; every
other line of the file is ordinary prose for people and never steers a scan:

| Directive | Effect |
| --- | --- |
| `orvlet-scan: ignore-rule <rule>` | Leaves out findings of that rule (an id, a prefix ending in `*`, or a family such as `secret`). |
| `orvlet-scan: ignore-path <glob>` | Leaves out files whose path, relative to the SECURITY.md folder, matches (`*`, `**`, `?`). |
| `orvlet-scan: severity <rule>=<high\|medium\|low>` | Reports that rule at that severity. |
| `orvlet-scan: focus <rule>` | When present, only findings of the named rules (or families) are reported. |
| `orvlet-scan: guidance <text>` | Free text passed to the model in the scan result (at most 20 lines, 300 characters each). |

The files from the workspace root down to a file's folder all apply (a deeper file adds to, and for
`severity` overrides, a shallower one). `security_scan`, `security_baseline` and the live guidance
after edits (`specs/live-security-guidance.md`) use the same steering. The result's `steering`
summary lists the SECURITY.md files used and how many findings were left out, files ignored and
severities changed, so a scan never hides findings silently. SECURITY.md files are read like other
workspace files (at most 64 KiB); a SECURITY.md cannot widen what a scan may read.

## Rules

Each rule has an id, a severity, the file extensions it applies to and a line pattern. Lines longer
than 2,000 characters are cut before matching (minified files do not make matching slow). A line
that contains `security-scan: ignore` (in any comment syntax) is skipped for every rule.

**Secrets** (all text files). The value patterns are the ones the approval reviewer redacts,
shared in `packages/shared/src/secret-value-patterns.ts` so both stay in step: private key blocks
(`secret.private-key`, high), `Bearer`/`Basic`/`Token` credentials (`secret.authorization-header`,
high), AWS access key ids (`secret.aws-access-key`, high), GitHub tokens
(`secret.github-token`, high), Slack tokens (`secret.slack-token`, high), Google API keys
(`secret.google-api-key`, high), `sk-`/`pk-`/`rk-` style API keys (`secret.api-key`, high),
GitLab, Hugging Face, npm, PyPI, DigitalOcean, Shopify and Square tokens (`secret.service-token`,
high), JSON Web Tokens (`secret.jwt`, medium), credentials in a URL (`secret.url-credentials`,
high), and an assignment of a literal string of 8 or more characters to a name that says password,
secret, token, API key or private key (`secret.hardcoded-assignment`, medium). Values that are
obviously placeholders (`changeme`, `example`, `xxx`, `<...>`, `${...}`, `process.env.…`,
`os.environ…`) are not reported.

**Dangerous patterns** (by language):

| Rule | Severity | Applies to | Pattern |
| --- | --- | --- | --- |
| `code.js-eval` | high | JS/TS | `eval(` or `new Function(` with a non-literal argument |
| `code.js-exec-interpolated` | high | JS/TS | `exec`/`execSync` from child_process with a template literal or string concatenation |
| `code.py-eval` | high | Python | `eval(`/`exec(` with a non-literal argument |
| `code.shell-true` | high | Python | `subprocess.*(…, shell=True)` |
| `code.os-system` | medium | Python | `os.system(` / `os.popen(` with a non-literal argument |
| `code.sql-string-building` | high | JS/TS/Python/Go/Java/Ruby/PHP | a SQL statement (`SELECT`, `INSERT`, `UPDATE`, `DELETE`) built by concatenation, `%`/`.format` or template or f-string interpolation |
| `code.tls-verification-disabled` | high | all code | `rejectUnauthorized: false`, `NODE_TLS_REJECT_UNAUTHORIZED=0`, `verify=False`, `InsecureSkipVerify: true`, `ssl._create_unverified_context`, `CURLOPT_SSL_VERIFYPEER` false, `curl -k`/`--insecure` |
| `code.path-traversal-join` | medium | JS/TS/Python | a path join or file open that takes request input (`req.params`, `req.query`, `req.body`, `request.args`, `request.form`, …) directly |
| `code.go-shell-exec` | high | Go | `exec.Command("sh"\|"bash", "-c", …)` with concatenation or `fmt.Sprintf` |

## Files

- Files are listed through the workspace file system (the same walk as Glob and ast_grep) and the
  folders `node_modules`, `.git`, `dist`, `build`, `out`, `coverage`, `.next`, `.turbo`, `.cache`
  and `vendor` below `path` are left out. At most 5,000 files and 1 MiB per file are read; binary
  files (a NUL byte in the first 8 KiB) and larger files are counted and skipped.
- Files that may contain secrets (`specs/tool-approvals.md`, "Files that may contain secrets") are
  never read by a folder scan; the result says "Left out N file(s) that may contain secrets (for
  example .env)". Naming such a file as `path` asks like Read.
- In `changes` scope a file whose diff cannot be read is reported as skipped.

## Dependency advisories

Orvlet never fetches advisory data. No advisory database is bundled, so dependency advisories are
skipped and every result says: "Dependency advisories: skipped — no offline advisory data is
bundled, and Orvlet does not download it." The output field `advisories` is `"skipped"`. A future
bundled or user-supplied offline source must keep this rule: no network access from the scan.

## Permissions

- Read-only: `permission: "read"`, low risk, no approval, allowed in plan mode, like Grep and
  ast_grep. Project rules for `security_scan` match its `path`.
- `changes` scope runs `git --no-optional-locks diff` and `git ls-files --others --exclude-standard`
  through the execution port in the workspace root, in the command sandbox's read-only mode
  without network when the sandbox is enforced. No other command runs.
- The Reviewer profile keeps it.

## Offering

Registered for every session with a file-system port. Offered with the Full prompt profile only;
Compact and Minimal keep their fixed tool lists (`specs/provider-neutral-models.md`, "Prompt size").

## Verification

`apps/orvlet-cli/packages/core/test/security-scan.test.ts`: every rule on positive and negative
lines, placeholders ignored, the ignore comment, redaction of secret values in the output, folder
walk skipping dependencies and secret files, binary and oversize files, `changes` scope on a real
Git repository (only added lines), the advisory notice, permission (read, no approval, plan mode),
the Full-only offer.

`apps/orvlet-cli/packages/core/test/security-baseline.test.ts`: fingerprints stable across a line
move and changed by an edit, occurrence numbering, the baseline comparison (new, known, dismissed,
resolved, missing and invalid files), `security_baseline` writing and merging (status and note kept,
dismissals kept after the finding disappears, unknown dismissals refused), and its permission
(asks like Edit, refused in plan mode without asking, a symbolic-link baseline folder refused);
different secret values on the same line give different fingerprints. `packages/ui/test/securityScanTemplate.test.ts` checks the bundled template and that choosing it
only prefills a draft.

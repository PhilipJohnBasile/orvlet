# Security workflows: triage, reports, hardening, issue export (rows 1915, 1920, 1922, 1927)

Extends `specs/security-scan.md` (row 800) and `specs/security-finding-validation.md` (row 1497).
All of it is local. Nothing is uploaded except the one explicit, approved `security_export create`
call, which uses the user's own `gh` sign-in. There is no hosted Orvlet service.

## Findings ledger access

`security_report`, `security_hardening` and `security_export` read the findings ledger like the other
ledger tools (`specs/security-finding-validation.md`, "Ledger integrity"): findings whose seal or
evidence does not check out are treated as unverified candidates and say so in the result. Reading a
ledger for the first time creates this user's seal key in Orvlet's private state (outside the
workspace); no workspace file is written by a preview or a read.

## security_triage (row 1920) - read-only

`security_triage({ items })` checks up to 50 inputs against the repository **without changing it**
(no file, ledger, baseline, Git ref or network request) and returns one verdict per input.

An input is `{ kind, ref, text?, package?, fixed_in?, introduced_in? }`:

- `sarif`: `ref` is a workspace SARIF 2.1.0 file. Each result in it is one input (file, line, rule
  id and message from the result). At most 200 results.
- `advisory`: `ref` is a CVE id (`CVE-2024-12345`) or GHSA id. Orvlet bundles no advisory data, so
  the caller names the affected `package` and the first fixed version `fixed_in` (optionally the
  first affected `introduced_in`). The check reads the repository's manifests and lock files
  (`package.json`, `package-lock.json`, `pnpm-lock.yaml`, `yarn.lock`, `requirements.txt`,
  `go.mod`, `Cargo.lock`). Without `package` the verdict is `undetermined`.
- `ticket` and `claim`: `ref` is the ticket id or title and `text` the body, or `ref` is the pasted
  claim. Every `path` or `path:line` reference in the text is checked; free text with no checkable
  reference is `undetermined`.

Verdicts:

- `confirmed`: a local rule of `security_scan` matches the referenced line (and, when the input
  names a class such as SQL injection, the matching class), or a locked dependency version is
  below `fixed_in` (and at or above `introduced_in`).
- `ruled_out`: hard evidence against: the file or line does not exist, the line carries
  `security-scan: ignore`, the package is not a dependency, or the locked version is fixed.
- `undetermined`: everything else, including "the line exists but no local rule matches"; absence
  of a heuristic match is evidence against, but never rules a claim out.

Each verdict lists `evidenceFor` and `evidenceAgainst` (file, line, rule, version strings; secret
values are redacted by the scanner), and the result states the checks are heuristic.

## security_compare (row 1929) - read-only

`security_compare({ base, head, path?, feedback? })` puts two scans of the repository side by side.
A side is `{ kind: "workspace" }` (scan now), `{ kind: "revision", value }` (scan the files of a Git
revision, up to 1,500 files, secret files and `node_modules`-style folders left out) or
`{ kind: "baseline", value }` (the fingerprints of a baseline file). The result lists the findings
only in the base (resolved or removed), only in the head (new), how many are in both, and, with
`feedback` (a baseline file), marks fingerprints recorded there as false positives
(`specs/security-scan.md`, "False-positive feedback"). Nothing is written.

## security_report (row 1922)

`security_report({ action, ledger?, out_dir?, finding_ids? })` writes one self-contained report per
vulnerability from the findings ledger.

- **Grouping by root cause.** Findings are grouped by `threatId` + sink (the threat's sink file and
  symbol) when the threat model names one, else by `rule` + folder of the file. One group is one
  report; its findings are listed with their file and line.
- **Report** (`<out_dir>/<NN>-<slug>/report.md`, default `out_dir` `.orvlet/security-reports`):
  title, root cause, severity guess from the strongest finding state, affected locations,
  **source excerpts** (up to 7 lines around each finding, read from the finding's revision),
  **Verified** claims (reproduced by a recorded validation at the finding's revision, patch retests,
  verified repairs) and **Unverified** claims (candidates, not reproduced, imported, dismissed with
  the reviewer's note), reachability, and how to reproduce.
- **poc/ folder.** When a threat's reproduction command names files that exist in the workspace
  (for example `poc/download.mjs`), they are copied to `<report>/poc/` (at most 20 files, 256 KiB
  each, never secret files). With no proof files there is no `poc/` folder and the report says so.
- `action: "preview"` returns the grouping and report texts and writes nothing; `action: "write"`
  asks like Edit (the call is shown to the user) and writes through the file-system port with
  symbolic-link containment. Existing report folders are replaced only file by file.

## security_hardening (row 1927)

`security_hardening({ action, findings?, ledger?, scan_path?, option?, group? })` writes a
**hardening portfolio** and records the user's pick; it never edits source code.

- Input is findings from the ledger or supplied directly (`file`, `line`, `rule`, `title`), or a
  fresh `security_scan` of `scan_path`.
- Findings are grouped by class (injection, dynamic code, transport security, secrets, path
  handling). For each group the portfolio lists structural options, each rated for **residual
  risk**, **performance**, **compatibility** and **migration cost** (low/medium/high with a
  sentence), plus the recommended option and why. The catalog is in
  `apps/orvlet-cli/packages/core/src/tool/security-workflow/hardening-catalog.ts`.
- `action: "propose"` returns the portfolio and, with `write: true`, writes
  `.orvlet/security-hardening.md` (asks like Edit). No code changes.
- `action: "choose"` records the user's pick (`group` and `option`) in
  `.orvlet/security-hardening.json`. It always asks the user, in every mode, without "always
  allow", and the reviewer never answers it. The result says implementation may start only for the
  chosen option. Without a recorded pick, the portfolio says "No option chosen; no code was
  changed."

## security_export (row 1915)

`security_export({ action, destination, findings, repo?, ledger?, ... })` tracks findings as issues
or as one private draft advisory.

- Up to **25** findings are selected by ledger id (`finding_ids`). More than 25 is refused.
- **Duplicate check.** Before anything is shown the tool compares each finding with
  `.orvlet/security-exports.json` (what Orvlet exported before) and with `existing_titles`
  (titles of issues the caller read from the destination, for example with the GitHub or Linear
  connector). A duplicate is listed and left out of the payload unless `include_duplicates` is true.
- `action: "preview"` is read-only. It returns the **exact** payload: for `github`, `linear` and
  `jira` the issue title, body and destination (`owner/repo`, Linear team key, Jira project key);
  for `github_advisory` one draft advisory (summary, description, severity, affected package
  fields) in the private-reporting form. It shows the payload's SHA-256.
- `action: "create"` always asks the user (no "always allow"). Its input carries `approved`: the
  exact title and body of every item from the preview, in order, so the approval shows the exact
  title, body and destination (the approval dialog lists the destination and titles and shows the
  full text on demand). It re-computes the payload from the ledger and refuses when `approved`
  differs from it in any character. Then:
  - `github`: `gh issue create --repo <owner/repo> --title ... --body-file ...` (argument array, the
    user's own `gh` sign-in);
  - `github_advisory`: `gh api --method POST repos/<owner>/<repo>/security-advisories --input ...`;
    the advisory is a **draft**, private to the repository's security managers;
  - `linear` and `jira`: Orvlet has no Linear or Jira client and no credentials for them. The
    approved payload is written to `.orvlet/security-exports/<id>.json` and returned for the agent
    to submit through the user's own connected Linear or Jira tool, which asks on its own.
  The export record (finding id, destination, payload hash, result link) is appended to
  `.orvlet/security-exports.json` so the next duplicate check sees it.
- Nothing is written before approval: preview writes nothing, create refuses without it.

## Verification

- `security-workflow-triage.test.ts` (triage), `security-workflow-scan.test.ts` (SECURITY.md steering,
  false-positive feedback, compare) and `security-workflow-reports.test.ts` (reports, hardening,
  export with a fake `gh` on `PATH`) under `apps/orvlet-cli/packages/core/test/`: real temporary
  Git repositories, the real tool entries and the real tool executor with the permission service.
- `packages/ui/test/permissionPresentation.test.ts`: the approval shows the exact export payload.

## Conversation presentation

The desktop conversation may summarize the result of a built-in security workflow in its existing
tool card. Summaries show recorded severity counts, finding metadata and comparison, triage or
hardening counts when present. They read only the task's existing projection and do not rerun
analysis. Unrecognized results retain the usual tool output disclosure.

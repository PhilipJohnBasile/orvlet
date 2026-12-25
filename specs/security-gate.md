# Security gate: pre-commit hook, CI severity gate and campaigns

Ledger rows 1666 (pre-commit hook and severity-gated scan with SARIF) and 1667 (resumable scans of
many repositories). Builds on `specs/security-scan.md` (the rules, fingerprints and baseline),
`specs/change-review.md` (the read-only reviewer) and `specs/headless-cli.md`.

Everything runs on the user's machine. The rule scan is deterministic and needs no model and no
network. The optional model review uses the provider the user configured (a local model works
offline); credentials come from the user's own environment and configuration, never from a hook
file or a campaign record. Orvlet does not run CI: the command is for the user's own CI or scripts.

## `orvlet security scan`

```
orvlet security scan [--staged | --uncommitted | --tree | --base <ref> | --range <a>..<b>]
                     [--format text|json|sarif] [--output <file>] [--fail-on high|medium|low|none]
                     [--baseline <file>] [--review [--model <provider/model>] [--max-seconds N]
                     [--max-cost USD] [--review-optional]]
```

### Sources

- `--staged` (default): the index. Only lines the staged diff adds (`git diff --cached
  --unified=0` against `HEAD`, or the empty tree before the first commit) are scanned, and the text
  is the staged blob (`git cat-file blob :<path>`), not the working file, so what is scanned is what
  is committed.
- `--uncommitted`: added lines of `git diff HEAD` in the working files, plus untracked files Git does
  not ignore (whole).
- `--base <ref>`: added lines of `<ref>...HEAD`, text from `HEAD`. `--range <a>..<b>` (or `...`):
  added lines of that diff, text from `<b>`. Refs are checked so they cannot be read as options.
- `--tree`: every tracked and untracked-not-ignored file, whole.
- Limits as `security_scan`: at most 5,000 files and 1 MiB per file; binary files, symbolic links and
  larger files are listed as not scanned; `node_modules`, `.git`, `dist`, `build`, `out`,
  `coverage`, `.next`, `.turbo`, `.cache` and `vendor` are left out.
- **Files that may contain secrets** (`.env`, key files…; the `isSecretFilePath` rule) are never
  read. When such a file is part of a set of changes (every source except `--tree`), committing it is
  itself a **high** finding `secret.sensitive-file` reported by name only ("[file not read]").
- Git runs hardened (`specs/git-hardening.md`) with argument arrays, never a shell.

### Baseline

`--baseline <file>` (relative to the repository root) compares findings with a
`security_baseline` file: only new findings are listed and gated; known, dismissed and resolved
counts are reported. A missing or invalid baseline file is reported and every finding is new.

### Model review (`--review`)

Also runs the read-only reviewer (`specs/change-review.md`) with the security focus over the same
diff (`--tree` is refused with `--review`), on `--model` or the review model. Its findings join the
rule findings as `review.security` (severity from the model, line from the finding's start line, the
title as message and the body cut to 200 characters as snippet; the patch the model sees has
secrets redacted by the reviewer).

#### Time and cost caps

- `--max-seconds N` (1–3600, default 300) stops the review (abort signal) and reports `timeout`.
- `--max-cost USD` stops the review after the request whose priced cost reaches the cap and
  reports `cost-cap`. A model without a price (`specs/model-cost-and-budgets.md`), such as a local
  one, has no priced cost and is never stopped by the cap; the output says "cost not priced".
- A review that does not finish (failed, timeout, cost cap) makes the exit code 2 unless
  `--review-optional` is given; then the rule findings alone decide.

### Output

- `text` (default): one line per finding (`path:line [severity] rule — message`, the redacted
  snippet indented), baseline and review lines, files not scanned, and the result line.
- `json`: `{ version: 1, source, failOn, findings, blocking, counts, filesScanned, skipped,
  truncated, baseline?, review?, exitCode }`.
- `sarif`: SARIF 2.1.0 with one run: the driver "Orvlet security scan" with its version and one
  rule per rule id (`defaultConfiguration.level` and `properties["security-severity"]`: high 8.0
  error, medium 5.0 warning, low 2.0 note), one result per finding with `ruleId`, `ruleIndex`,
  level, message, location (`uriBaseId: SRCROOT`, start line, redacted snippet) and
  `partialFingerprints["orvletScan/v1"]` (the scan fingerprint). No secret value is ever present.
- `--output <file>` writes the chosen format to the file and the text summary to stderr; otherwise
  the format goes to stdout and, for JSON and SARIF, the result line goes to stderr.

### Exit codes

| Code | Meaning |
| --- | --- |
| 0 | No finding at or above `--fail-on` (default `high`; `none` never blocks). |
| 1 | At least one finding at or above the threshold. |
| 2 | Usage error, not a Git working tree, a Git command failed, or `--review` did not finish without `--review-optional`. |

## Pre-commit hook

```
orvlet security hook show|install|remove [--fail-on high|medium|low] [--with-review]
                                          [--max-seconds N] [--force] [--yes]
```

- The hook is `<hooks folder>/pre-commit`: `core.hooksPath` from the repository config, else the global
  config, else `<common git dir>/hooks`. Its second line is the marker `# orvlet-security-hook v1`.
- The script (POSIX sh) runs `orvlet security scan --staged --fail-on <level>` (with
  `--with-review`: `--review --review-optional --max-seconds N`, default 120) through `orvlet` on
  PATH, else through the Node executable and CLI script that installed it. A non-zero exit stops the
  commit; `git commit --no-verify` skips it once. The script holds no credentials.
- **show** prints the hook path, whether Orvlet's or another hook is installed, and the script that
  install would write.
- **install** always prints the script first. It asks "Install this hook? [y/N]" on a terminal;
  without a terminal it needs `--yes`. Reinstalling over Orvlet's own hook replaces it. A hook that is
  not Orvlet's is never replaced without `--force` (and still the confirmation or `--yes`); it is
  renamed to `pre-commit.orvlet-backup` first, and an existing backup refuses the install.
- **remove** deletes only Orvlet's hook (a foreign hook is left unchanged, exit 1) and restores the
  backup when there is one.
- **Desktop.** Settings → Git shows **Security check before commits** for the active local project.
  The Host runs the same bundled CLI the workspace agent runs (the agent command without its
  protocol arguments, `ELECTRON_RUN_AS_NODE=1` on Electron, forwarding `ORVLET_BUILTIN_PROVIDER_CONFIG_FILE`
  when configured so packaged builds locate the bundled built-in provider config) as `security hook show|install|remove`
  in the project folder; the command stays the single owner of the hook file and its rules. The card
  shows the hook path, its state (not installed, Orvlet's, another tool's) and, before an install,
  the exact script. **Install hook** runs `install --yes` (the click is the confirmation);
  **Replace with Orvlet's hook** is offered only for another tool's hook and runs
  `install --yes --force` (backup kept); **Remove hook** runs `remove`. A refusal shows the
  command's own sentence and changes nothing. A hook installed from the desktop starts the CLI with
  `env ELECTRON_RUN_AS_NODE=1 <executable> <bundle>` when `orvlet` is not on `PATH`, so a commit
  never opens an app window. Remote projects are not offered (their hook lives on their own host).

## Campaigns (row 1667)

```
orvlet security campaign start --repo <path-or-url>... [--repos-file <file>] [--name <name>]
                               [--concurrency N] [--allow-clone] [--yes] [-- <scan options>]
orvlet security campaign resume|status <id> [--json]
orvlet security campaign retry <id> --repo <path-or-url>...
orvlet security campaign list [--json]
```

- **Record (single owner).** `~/.orvlet/cli/security-campaigns/<id>.json` (mode 0600), validated on
  every read: id, name, times, concurrency (1–8, default 2), the stored scan options, and per
  repository `path`, `url?`, `status` (`pending`, `running`, `done`, `failed`), `attempts`,
  start and finish times, counts, blocking count, findings (at most 200, with a truncation flag),
  files scanned, review cost and error. At most 200 repositories. Each change is written atomically
  (temporary file and rename) before the next step.
- **Scan options** after `--` are those of `orvlet security scan`; without a source the whole tree
  (`--tree`) is scanned. `--staged`, `--uncommitted` and `--output` are refused.
- **Runner and lock.** One runner per campaign holds `<id>.json.lock` with its process id; a second
  runner is refused while that process lives; a lock whose process is gone (the app was quit or
  killed) is taken over. Up to `concurrency` repositories are scanned at once.
- **Resume.** `resume <id>` scans every repository that is `pending` or still `running` (the run was
  interrupted); `done` and `failed` repositories are kept as they are.
- **Retry.** `retry <id> --repo …` marks only the named repositories `pending` and runs them; the
  others are not rescanned.
- **Clones.** A list entry that is a clone URL needs `--allow-clone`; the URLs are listed and the user
  confirms ("Clone them? [y/N]", or `--yes`). Clones are shallow (`git clone --depth 1 --no-tags`)
  into `~/.orvlet/cli/security-campaigns/<id>/clones/`. All results stay local.
- **Summary.** `status` (and the end of every run) lists each repository with its status, counts,
  blocking findings, cost and error, and up to five findings; `--json` prints the record. A run
  exits 2 when a repository failed, else 0 (gating per repository is in the record).
- The desktop does not show campaigns yet.

## Verification

- `apps/orvlet-cli/packages/cli/test/security-gate.row1666.test.ts`: the built CLI on real scratch
  repositories in an isolated home: staged blob versus working file, a staged `.env`, the severity
  gate and exit codes, valid SARIF, baseline, hook show/install/remove with a foreign hook (refused,
  `--force` with backup and restore), a real `git commit` blocked by a seeded secret and a clean
  commit passing, `--review` against a scripted model (time cap, cost cap with a priced model,
  `--review-optional`).
- `apps/orvlet-cli/packages/cli/test/security-campaign.row1667.test.ts`: three real repositories:
  a run killed while the third is scanning resumes only the third; retry of one repository rescans
  only it; the lock refuses a second runner; a clone URL needs `--allow-clone` and `--yes`
  (a local `file://` bare repository).
- Real local model (opt-in): `--review` with a model served on this Mac while outbound network
  is denied by a `sandbox-exec` profile that allows only loopback.

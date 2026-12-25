# Local instruction audit

`orvlet instructions audit [--cwd DIRECTORY] [--json]` reviews local project
instructions without loading the agent runtime, selecting a model, opening task
storage, executing scanned content, modifying files or making network requests.
`orvlet instructions --help` describes discovery, limits and exit codes.

## Ownership and contract

The CLI invocation owns one ephemeral report. The filesystem adapter discovers and
reads bounded files; pure rules produce fixed explanations and suggested edits.
Scanned instructions are inert data: they cannot alter rules, paths or permissions.
No automatic fixes, model quality scores, security certification or claim that a
particular model/version is obsolete are produced. Findings are review candidates;
quotations, examples and intentional constraints can yield false positives.

Discovery starts at the canonical explicitly selected cwd. It includes AGENTS.md,
CLAUDE.md and GEMINI.md at any non-hidden project depth, and Markdown instructions
under skills, agents and commands in .agents, .claude and .orvlet directories.
These are project files only; parent/home instructions and installed global plugins
are outside scope. Other hidden directories, dependency/build/VCS directories and
secret-like path components are excluded. Symlinks and multiply linked files are
never read. No arbitrary file selection is provided. Files must be regular UTF-8
text without NULs. Open uses no-follow and nonblocking flags; containment and file
identity are checked before reading, and changed files are reported as incomplete.

Limits: 10,000 directory entries, depth 12, 200 candidate files, 256 KiB per file,
8 MiB total candidate bytes and 1,000 findings. Directory iteration is bounded;
reports sort paths and findings for stable output on an unchanged tree. At a limit,
coverage is incomplete rather than a clean result. Candidate read failures,
invalid text, unsafe candidate links and depth/entry limits are explicit issues.
The report includes version, rule catalog, scope, scanned file hashes/byte counts,
findings (path, 1-based line/column, rule, explanation, suggested edit), issues and
completeness. It omits source excerpts and raw filesystem exception messages.
Terminal paths are JSON-escaped so filenames cannot inject terminal controls.

## Deterministic review rules

Rules identify explicit requests to reveal private chain-of-thought; reward/threat
prompting; hard-coded assistant identity or knowledge cutoff boilerplate; explicit
claims of unlimited context; and exact repeated long instruction lines within a
file. Suggestions describe an edit for the user to review and never grant new
authority. A rule does not decide whether a whole file is good, current or safe.
Normal words such as "think", "always", "must", and current tool names alone do
not trigger findings. Existing security/approval instructions are not weakened.

Exit 0: complete scan with no findings (not a quality guarantee). Exit 2: complete
scan with review candidates. Exit 3: incomplete scan, whether or not findings exist.
Exit 1: invalid arguments or unusable root. JSON uses the same exit semantics.
Nothing is persisted; repeated runs reread the files. Cancellation by process
termination leaves no writes or child processes to recover.

## Trimming proposals (`orvlet instructions trim`, row 1937)

`orvlet instructions trim [--cwd DIRECTORY] [--json] [--apply [--yes]]` extends the audit: it proposes
**removing** content from the checked-in AGENTS.md, CLAUDE.md and GEMINI.md files that the agent
could derive from the codebase itself, shows each edit as a diff, and edits a file only after the
user approves it. Everything is local; no model and no network.

- **What it proposes** (`instruction-audit/trim.ts`, pure, checked against the project's real
  files and package.json): a fenced **directory tree** at least 70% of whose entries exist in the
  project; a run of at least three "`path` - description" bullets (a **file map**) at least 70% of
  whose paths exist; and a "Dependencies / Tech stack / Libraries: a, b, c" line (**library list**)
  naming at least three libraries of which at least 80% are declared in package.json. A heading that
  only introduced removed content ("Project structure") goes with it. Build and test commands,
  conventions, constraints and everything else are never proposed: the agent cannot derive them.
- **Showing the edit**: the default run prints, per file, a diff (`--- file`, `+++ file (proposed)`,
  `@@ lines a-b: reason`, the removed lines prefixed with `-`) and changes nothing; exit 2 when
  there is something to review, 0 when there is not.
- **Approval**: `--apply` asks "Apply these edits to <file>? [y/N]" for each file on stdin and
  edits it only on `y`. `--yes` approves every shown edit without asking (for scripts that have
  reviewed the diff); it requires `--apply`. A file whose content changed since it was read (SHA-256
  compared just before writing) is left unchanged with a message. A file is written through a
  temporary file in its folder and renamed, keeping its mode.
- **Scope**: the same safety rules as the audit for reading (regular, singly linked, no-follow,
  at most 256 KiB, UTF-8 without NULs; dependency, build and VCS folders and private files are
  skipped); only the three instruction file names are trimmed, to depth 8 and 20,000 entries.
  `--json` prints the proposals (path, hash, kind, line range, reason, removed lines) and cannot be
  combined with `--apply`.

## Acceptance

Tests exercise every rule with precise locations and suggested edits, benign
instructions, inert adversarial content, duplicate lines, JSON and readable output,
actual light-command routing, malformed arguments, candidate limits, invalid text,
symlink and hardlink refusal, private/dependency path exclusion and a spawned real
CLI command in a disposable cwd/home. No provider or clipboard is used. macOS is
qualified locally; Linux uses the same Node filesystem interface but requires its
own execution receipt. Plugin install/update review (ledger 1379) is a separate
feature and is not supplied by this project-only command.

Trimming (row 1937) is covered by `apps/orvlet-cli/packages/cli/test/instruction-trim-row1937.test.ts`:
the three kinds against a real project folder, kept instructions, no proposal for listings that do
not match, the diff and exit codes, a "no" and a "yes" answer, a file changed after reading, bad
flags, and the spawned real CLI with `--apply --yes`.

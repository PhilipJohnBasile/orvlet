# Git repository path discovery

The workspace Host's existing Git repository adapter owns path discovery. Git path
output is filesystem data, not whitespace-delimited metadata. A valid repository,
subdirectory or separate Git directory may include Unicode, leading/trailing
spaces, carriage returns or newlines. Discovery must preserve those characters.

Each `rev-parse` path option is read as a separate bounded scalar result. Remove
only the one LF emitted by Git as its record terminator; do not trim, normalize
CRLF, or split the path into lines. The workspace-relative prefix retains literal
characters and removes only Git's terminal directory slash. Metadata watch paths
retain literal path characters and remove only redundant POSIX trailing slashes.
No Windows workspace is introduced by this change.

The existing adapter retains its in-flight request sharing and unavailable-Git /
non-repository behavior. Metadata reads use the existing asynchronous Git command
provider and timeout. A truncated, timed-out, malformed or failed path response
must not become a plausible partial repository path. Discovery is read-only and
is not a mutation-admission snapshot; callers still validate repository identity
and selected refs before changing Git state.

Real temporary repository tests cover whitespace/Unicode names, newline-containing
paths, subdirectory scope and separate metadata directories with trailing spaces.
Focused protocol tests cover malformed/truncated output and ordinary unavailable
repository behavior. Existing Git behavior suites remain regression gates.

## Shared discovery path

Stash repository admission now reuses the private `gitLocalRepository.ts` adapter
for directory identity and bounded local Git execution. Stash list parsing,
mutation serialization, clean-checkout admission and recovery refs keep their
existing owner and behavior. Both adapters use `repo/gitPathOutput.ts` for exact
scalar decoding; they do not maintain competing path parsers. The extraction also
provides a private base for the separately implemented conflict preview, whose
feature is not qualified by this repair.

## Repair evidence

Root reproduced both old failures with disposable real repositories: combined
path output split a newline-containing path into extra records, and trimming
removed a real trailing space from a separate Git directory. Focused tests exercise
actual `createGitCliRepo` resolution and actual stash create/list/preview/apply
against these paths. Root's final Git regression run passes 72 tests, with zero failures. Full typecheck
passes; full lint reports 86 warnings and zero errors; changed architecture reports
zero violations. Aggregate checks include concurrent unfinished features. The
regression log is recorded in
`/private/tmp/orvlet-git-path-final-regressions.log`. These are service and real Git
checks; a fresh Electron run for unusual filesystem names is not claimed.

## Metadata indirection replacement

Mutation admission re-reads the workspace's current Git directory and common
Git directory before accepting a saved identity. Hashing only the previously
resolved directories is insufficient: an external edit can retarget a `.git`
indirection file while those original directories still exist. A changed metadata
path or physical directory identity refuses the saved request. Callers retain
post-operation checks where appropriate; this is not atomic exclusion of external
Git or filesystem writers after admission.

The metadata-retarget regression passes with the focused path/stash/reflog/conflict
suites: 33 tests, zero failures. Scoped shared/services typecheck and changed-file
lint pass; changed architecture reports zero violations. The full worktree typecheck
at this repair checkpoint found an unrelated unfinished Engine API clipboard/preload
contract mismatch, excluded from the repair commit and assigned to that feature's
owner. No new Electron acceptance is claimed for this admission-only repair.

## Git hardening

Orvlet's own Git here is hardened as described in `specs/git-hardening.md`. Every Git call these paths feed runs through the hardened helper.

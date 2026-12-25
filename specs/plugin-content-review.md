# Review plugin content before installing or updating

Every Orvlet install/import path for plugin or standalone skill content prepares a
local content review before mutation. This includes Settings marketplace
Install/Update and built-in restoration, CLI/plugin-tool installation, signed
plugin-bundle import, and standalone skill imports. Existing source resolvers and
their network policies remain the only acquisition paths. Content is acquired only
after the user starts the install/review action (and, for an agent tool, after its
existing one-use plugin-change approval). Acceptance never refreshes sources or
silently changes the reviewed revision.

## Ownership and approval

The existing marketplace adapter owns marketplace acquisition, staged directories
and atomic cache activation. The bootstrap Host owns marketplace and built-in
restoration review tickets. The PluginBundle service owns signed-bundle bytes and
its review ticket; the SettingsSync service owns standalone-skill staging and its
review ticket. Each owner retains at most four reviews for 15 minutes. Ticket
admission and eviction are synchronous within the owning process, before asynchronous staging cleanup.
Concurrent previews cannot exceed the cap; an evicted ticket is immediately
unavailable for acceptance while its private staging is removed. Acceptance prunes
expired tickets without reserving a new slot or evicting a valid review at capacity.
A random,
one-use review ID binds the action, host/workspace identity, target, installed or
marketplace revision, selected source paths and import mode where applicable,
bundle fingerprint/archive digest where applicable, and staged file hashes and
permission modes. Updating or importing again requires a new review; approval is
not reusable. Changed state, metadata, selected inputs or content refuses
acceptance and asks for another review. Marketplace mutation remains serialized by
the existing plugin-storage lock. Disposing or expiring a review removes only its
private temporary staging, never installed plugins, skills or plugin data. A
process crash may leave inert temporary staging for OS cleanup; it never creates an
installed record for that staging.

The exported bootstrap install and update owners return a content review whenever
no review ticket is supplied, including legacy callers and `reviewContent: false`.
Only an action/target/workspace-bound ticket can reach cache activation; dry-run
validation and managed-policy refusals remain read-only and take precedence.
A caller cannot opt out of content review with a boolean flag.

Built-in restoration uses the existing `plugins/restoreBuiltin` public protocol.
Its strict request carries the workspace reference, plugin ID and optional
`reviewContent` or one-use `contentReviewId`; its strict result carries the plugin
ID, diagnostics and the optional content review. A request without a ticket,
including `reviewContent: false`, returns the lower owner's preview and leaves the
plugin suppressed. The same normalized workspace identity and target must accompany
acceptance. The protocol owner serializes preview and acceptance through the
existing plugin-storage lock; it must not discard a returned preview or report
restoration merely because staging completed. Settings consumes that validated
report through its existing acknowledgement and workspace fence. Legacy callers
without a reviewer remain read-only until they obtain and accept a ticket.

For CLI installs, the command prints the review and requires an explicit terminal
acknowledgement before consuming the review ticket; noninteractive flags cannot
silently skip the review. PluginManager retains its critical, one-use
plugin-change approval. The first approved call may acquire and scan content but
must return the report without installing. A second approval includes the report
and is required before the one-use review ticket can be consumed. Neither approval
nor content acknowledgement grants hook, tool or MCP permissions.

Signed bundles still require a valid signature before content is inspected. The
signature proves that the archive is unchanged since the signing key produced it;
the scan reports only local pattern matches and coverage and does not change
publisher trust. Standalone skill imports retain the selected copy or symlink
mode. A symlink review binds the source as it existed at acceptance; later source
edits continue to follow the existing symlink behavior and are not certified by
the old review.

Review is not trust, a signature or tool permission. Scanned instructions are inert
text. Findings never become model instructions. Existing managed policy, plugin
configuration, hook/MCP approvals, source integrity and licensing remain unchanged.
The user sees findings, coverage issues and file hashes, acknowledges the limits,
and explicitly accepts the reviewed content. Incomplete scans cannot be accepted.
Cancel/closing the review does not install. Expired staging is removed lazily on
subsequent review access; retained storage remains bounded by the four-review cap. UI workspace changes invalidate pending
review intent; equal paths do not collapse distinct workspace identities.

## Bounded scanner

Scan only the staged explicit dependency closure. Hash all bounded regular files (including Git metadata, which is hashed but not interpreted as instructions);
inspect UTF-8 instruction, source-script and JSON/YAML/TOML/shell content. Report
binary content as explicitly opaque/uninspected coverage, not safe. Every manifest
file records `inspection: text | opaque | git-metadata`; the classification is part
of the bound digest alongside bytes, hash and Unix permission bits (including special mode bits; ACLs
and ownership are not described by this field). Invalid UTF-8 and
NUL-containing files are opaque rather than silently skipped or treated as clean
text. Opaque files may be installed after the existing explicit acknowledgement;
the preview prominently lists their names/counts and states that their behavior was
not inspected. This applies to assets and executable binaries alike: neither is
executed or certified. Git metadata remains separately labeled and hash-bound.
`complete` means all selected files were stably hashed within limits, with text
pattern coverage where possible; it never means complete semantic analysis.
Unreadable, linked, changing or oversized files and aggregate limits still make
coverage incomplete and block acceptance. Each of at most 16 dependency plugins is bounded to 512 files, 4,096 directory
entries, depth 12, 512 KiB per file, 16 MiB total bytes and 1,000 findings. (The file bound was
256 until the shipped orvlet-guide built-in grew past it with its domain-judgment packs — 277
files, about 3.5 MiB — which made a first-party built-in unrestorable after uninstall; the byte,
entry and finding bounds that cap the actual inspection work are unchanged.) Refuse unsafe links and incomplete scans.
Report fixed rule IDs, file paths, line positions and explanations without echoing
source snippets or command arguments. Deterministic review candidates include
fetch-and-shell patterns, broad destructive commands, credential-path references,
permission-bypass instructions and executable hook/MCP declarations. Their presence
may be legitimate; a clean scan is not a malware/security guarantee. No obfuscation,
full dataflow or runtime behavior analysis is claimed.

## Scope and validation

The scanner is shared by all covered entrypoints and does not execute inspected
content. Opaque files and Git metadata remain hash/mode bound and explicitly
uninspected. The deterministic rules remain heuristic review candidates, not a
malware guarantee, semantic analysis, publisher identity, or tool trust. Existing
managed policy, plugin configuration, hook/MCP approvals, source integrity,
licensing and data-preservation behavior remain unchanged. No signature algorithm
or signing-key trust rule is changed.
Tests use disposable plugin sources, storage and profiles: preview creates no
installed records, accepted bytes reach the actual install owner, changed content
and stale revisions refuse, updates preserve local plugin data, rejected/incomplete
reviews do not mutate installation, tickets cannot replay/cross targets, and the
rendered UI requires review/acknowledgement before calling acceptance. Cover CLI
acknowledgement, both PluginManager approvals, built-in restoration, signed bundles,
and standalone skill import in both copy and symlink modes. Binary-asset fixtures
prove exact reviewed bytes/modes are installed, source changes do not replace
retained staging, and staged binary tampering refuses acceptance. No remote posts,
hidden retries, or real user plugin changes occur. Source and rendered-component
tests do not establish live Electron acceptance; a real desktop review and
user-configured remote-source acquisition remain separate qualification gates.

## Update all GitHub-installed plugins (row 2391)

`orvlet plugins update --all [-s <scope>]` updates every installed plugin whose marketplace source is a GitHub repository, in
name order, each through the same one-use content review and terminal acknowledgement as `plugins update <plugin>`. A plugin that
fails or is declined does not stop the rest; the exit code is 1 if any did not update. `plugins update <plugin>` still updates one
named plugin. With no GitHub-installed plugin it prints "No installed plugins come from GitHub." and exits 0. The command calls only
the Host's update operation: it stops and restarts nothing, so running plugin processes are not interrupted; new files apply the
next time a plugin process starts (the existing "Restart orvlet to apply" notice stays for the CLI session itself).

Executed: `pnpm exec tsx --test apps/orvlet-cli/packages/cli/test/plugins-update-all.row2391.test.ts` 3/3 (GitHub-only selection and
order, failure isolation, named update, usage error); built CLI `orvlet plugins update --all` in an empty home prints the
no-plugin line, exit 0.
Not run: an update against a real GitHub marketplace (no network here); Orvlet has no separate "plugin pane" processes, so the
"running panes pick up new files" clause is covered only by the command not touching running processes.

## Failed updates keep the previous version (row 2438)

An update runs from the reviewed staged copy and swaps it in atomically (`specs/plugin-sources.md`, "atomic
activation, rollback"). When the swap or the staging step fails (for example the plugin's cache folder stops accepting
writes), the update returns an error diagnostic naming the cause with `previousVersion`, installs nothing, and the
previously installed version stays on disk byte for byte and listed at its old version. `plugins update` prints the
diagnostic and exits 1. Covered by `apps/orvlet-cli/packages/bootstrap/test/plugin-update-rollback.row2438.test.ts`.

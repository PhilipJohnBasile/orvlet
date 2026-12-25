# Managed mistral.rs lifecycle candidate (row 3249)

## Ownership and scope

The existing Main managed-engine manager, serial admission queue, install.json record,
owned process/watchdog, listener sampling, release channel resolver, tree seal, transaction,
recorded-marker recovery and bounded removal remain the only owners. Add a darwin-arm64
native Metal recipe, not whole-row acceptance. No startup, provider, agent, broker, RPC,
model library ownership or external installation changes. The existing native GGUF picker
passes its result to Main; only canonical existing files inside configured library roots
are admitted. Read models in place, never copy/download/write them. Retain settings, logs,
notices, models, mixed data, external installs and unclaimed revisions.

## Source and distribution

Official repository https://github.com/EricLBuehler/mistral.rs.git:

| Release | Full source commit | Official Metal archive SHA-256 |
| --- | --- | --- |
| v0.9.4 | 4400935451da5e2dc7379a3f92fbbada66557f6c | a8848fe25fccfbfac5a7a3ea173f6ab7d58e4823d7369213d341e0bb5a5e81b1 |
| v0.9.5 | 465191d0b0a7e2432d327b0de06204ab3f94d3a2 | dcfb2e6c43692e391e3bfa8a0f1e3140447a492d5af0ae00731476eb67641815 |

Asset mistralrs-metal-aarch64-apple-darwin.tar.gz is binary-only. Fetch pinned
source, check HEAD, then require checksum and bounded gzip/tar header validation before
writing the sole regular mistralrs file. Reject duplicate/path/link/special/extended headers,
invalid checksums, oversized/truncated/nonzero trailing archives. Check exact binary version.
Stable/Preview/Nightly use the existing explicit official-release resolver, compatible exact
asset and upstream digest; confirmation revalidates release ID/tag/commit/date/URL/digest.
No compatible published artifact means an explicit error, never an alternate engine/build.

MIT upstream terms do not cover every binary dependency. Installation must retain source
license/notices and Cargo.lock, checksum-verified locked crate source notices and manifests,
pinned Git dependency notices and Rust compiler source notices identified from the binary.
Collection must be bounded, credential-free, abortable and disclosed in preview. Concrete inability to preserve required evidence refuses acceptance; a missing standalone
license filename is not by itself such a failure. A binary-only archive is never a notice waiver.
No Rust compilation or toolchain installation. License retention is evidence of collected
terms, not a claim to license model weights or proof of an upstream reproducible binary.

## Start and readiness

Use actual serve CLI: explicit local GGUF -f and local parent -m, loopback host and dedicated
port 8030, --token-source none, --no-ui, --agent-permission deny, bounded context/concurrency.
Do not enable agent/search/shell/Python/MCP/plugins. Only a private allowlisted runtime
environment reaches the child; MCP_CONFIG_PATH and owner HF/configuration are absent.
Private home/cache/tmp and retained data stay outside revision directories. Existing sandbox
blocks outbound network and all model writes; no hidden fallback fetch. Verify library
admission and seal again at Start; preserve disconnected paths and refuse without creating them.

Upstream v0.9.5 serve awaits builder.build() before binding its HTTP listener. /health is a
static response, insufficient by itself. /v1/models exposes exact local model directory ID,
root and status loaded; readiness requires that selected identity, no tool/MCP activation,
and live sampled owned listener before and after response, within deadline. No invented
version endpoint. Version is verified during install and executable/tree hashes rechecked at
Start. Running means this source-traced loading fence passed, not measured inference quality.
Failures stop only the owned child and observe its exit through the existing lifecycle.

## Validation limits

Targeted tests use inert archives/source/models and scripted owned responses, exercising
actual manager install/update/rollback/removal and failure transactions. They do not qualify
a native engine, picker, model, Metal, offline runtime or packaged application. Required real
Electron native picker, both official installs/update/rollback/restart, loading and inference,
network/model-write denial, owned listener and preservation remain explicit NOT RUN gates.
Full original row3249 criteria remain unchanged; no ledger/status promotion.

## Historical collector failure, 2026-11-17

The initial collector deliberately reviewed the full upstream lock graph and Rust standard
library lock, including target/build-only dependencies, rather than guessing which code is
linked into an opaque official binary. The real v0.9.5 collection retained roughly 16 MiB of
source notices/manifests but found missing license text at several pinned sources and unavailable
pinned repositories. Thus the public native binary is viable as a distribution, while legal
notice closure remains an explicit install-acceptance prerequisite. No missing notice is waived,
no compile-time/other-platform dependency is silently excluded, and no unsupported-engine verdict
is inferred. The candidate implements the lifecycle but real installation remains blocked until
these gaps are resolved or an evidence-backed Metal runtime closure is reviewed. Exact lists,
source digests and failures are in the original receipt. The correction below supersedes that
collector policy while retaining the failed evidence. Runtime qualification remains separate.


## Notice preservation correction after independent review

Keep the full upstream and Rust-standard-library inventory; do not silently exclude build,
CUDA or Windows entries or equate lock membership with actual native binary linkage.
For checksum-verified registry sources, validate exact package identity and bounded archive
paths/types. Retain conventional notices, declared license files, AUTHORS, and original inline
copyright/SPDX text. A declared license-file that cannot be recovered is a concrete refusal.
Apply checksum and structural registry admission before choosing the conventional-notice or
declaration-fallback route. A LICENSE file never bypasses exact archive root, canonical names,
duplicate-path, link/special-entry, entry-count or expanded-size checks.

When a registry archive has no standalone notice, a narrowly recognized simple SPDX choice
that permits MIT or Apache-2.0 may use an original-source fallback. Preserve the raw declaration,
record the selected branch and any recognized legacy slash normalization, retain the complete
original archive byte-for-byte, and include digest-pinned authoritative standard license text.
Do not infer a holder or date from Cargo authors, substitute current unrelated upstream notices,
reduce AND/WITH/custom terms by substring matching, or claim universal legal clearance.
Missing copyright text, unnamed holders and external attribution references remain explicit
evidence states; absence in the supplied source is not itself discarded evidence.

The fallback archive bytes live inside the retained notice bundle, not only the disposable
cache. The current/previous build cleanup and Remove must preserve that durable evidence.
The collector and finalizer have aligned bounded byte limits; real notice collections larger
than the generic two-MiB per-file limit must remain retainable through this recipe-specific
admission. Other recipes retain their existing defaults. Failure to retain evidence, checksum
or identity mismatch, unsafe source archives and unresolved unsupported terms still refuse.

## Retained model-free source-app qualification

The root source app at commit 1cf225b74 freshly installed official v0.9.4 through the
explicit historical-pin production IPC path, then resolved and confirmed official v0.9.5
through the actual latest-release UI. Both installed builds retained complete dependency
evidence. Actual UI rollback and removal of the stopped code builds passed; the private
user-data sentinel, install log and two durable notice bundles were retained. Main exited 0.
The fixture neither replaces the picker nor starts a model server. Native selection,
Start/Stop, inference/Metal, running removal, present external installs, disconnected volumes
and packaged acceptance remain separate, open runtime gates.

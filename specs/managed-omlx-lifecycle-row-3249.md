# Managed oMLX lifecycle (row3249 recipe slice)

Base: 5b82d7c61e044f724bd3646319761410b47f5959. The full row remains Partial.

## Full criterion, unchanged

From within Orvlet, users discover, preview, install, update, roll back, start, stop and remove Orvlet-managed supported inference engines; Orvlet Engine remains available as a choice. The catalog covers reviewed applicable engines in the comparator ledger, including llama.cpp, Ollama, LM Studio/llmster, oMLX, Rapid-MLX, mlx-serve, MTPLX, vLLM Metal, SGLang and other qualified engines, with explicit platform, licensing and capability states. Acceptance requires real-app install, update and removal for each supported recipe; accurate unsupported states; transactional failure/retry and rollback; and preservation of model files, user data, unrelated external installations and disconnected volumes. User explicitly initiates network operations; no background installs or updates.

## Recipe and primary evidence

Official source: https://github.com/jundot/omlx. Reviewed final releases:
- v0.7.2, commit 23b671f64f0a64f532e38d692a6c480ea704418d.
- v0.7.3, commit 9de79bc39a01c1f3fec1e849903aaf0dd5478d7a.

The current newest release is named v0.8.0rc1 (454c90d35fe41d6a4054074ad7f99323857b97e7),
even though GitHub labels prerelease=false. It is recorded as a release candidate, not silently
offered as a final release. Tag refs, release dates and pinned files are retained in the receipt.
Pinned README requires macOS 15.0+ and Apple Silicon; Main refuses older Darwin kernels.
Pinned pyproject requires Python >=3.11,<3.14, MLX 0.32.4 and named Git dependencies. LICENSE
is Apache-2.0. Engine terms, model terms and dependency terms remain distinct.

This recipe supports darwin-arm64 only. It installs the upstream Python server without optional
native custom kernels, cluster/audio/grammar extras, menu-bar app, login items or global command.
Upstream setup.py disables custom kernels unless explicitly enabled; this recipe sets that flag
off. Model families, native kernels, inference correctness and speed remain unverified. Other
platforms report unsupported and refuse install/start. Python must already be installed; no
system/global Python or Homebrew mutation and no hidden interpreter download occurs.

## Owner, consent and isolation

Main's existing managed-engine manager remains the sole install, admission and process owner.
Strict engine/revision RPC, existing preview and explicit Install/Update confirmation are reused.
Preview is local and names source pin, commands, Python version requirement, disk, upstream
license and network sources. Only Install/Update fetches source and Python dependencies from
PyPI/files.pythonhosted.org and GitHub as declared in upstream metadata. No latest lookup,
background install/update, shell installer or model download is introduced.

Build each pin in an exclusively created, canonical non-linked revision folder. Verify fetched
HEAD, create a private venv with --copies, install the actual upstream source using that venv's
pip (not editable, no bytecode compilation, no user pip config/index, no optional custom kernels),
verify installed package version and retain Python/upstream/dependency licenses. All build HOME,
temporary and cache paths are private. Preserve available notices outside revision folders.

Run the owned venv Python directly with -I -B and omlx.cli serve, explicit loopback host/port,
private base path and model directory, headless/no-cache/no-HF-cache flags. Port 8022 is separate
from external oMLX's normal 8000. HOME, XDG, HF and temporary/cache paths are private retained
engine-root folders. No user OMLX/PYTHON/HF settings are inherited. HF offline flags prevent
implicit weight acquisition. Runtime bytecode does not mutate the sealed installation.

First start creates a minimal safe private settings file only if absent. Preserve existing
settings; refuse enabled distributed discovery, external writable paths, MCP startup config,
empty server aliases that trigger network autodetection, saved download queues or orphaned
cluster launch manifests. Never clear or silently rewrite those files to make Start succeed.
Loopback serving is this recipe's qualified scope; unsupported retained settings get a plain
reason. This is a pre-existing-state guard, not a sandbox against concurrent local tampering or
explicit future requests made directly to the engine API.

Readiness requires healthy /health, matching /api/status version and observable listener PID set
containing only the live owned PID before/after the response. Reuse the existing sampled listener
helper. Sampling is not atomic TCP socket attestation; fail closed on unavailable/ambiguous
identity. A conservative port precheck may also refuse a timeout or networking restriction; report
unconfirmed availability rather than asserting that a foreign listener exists.
Stop/quit use the existing process-group/watchdog owner; never signal an external server.
No broker argv-only enrollment is offered for an isolated environment.

## Sealed tree, bounded removal and recovery

Python installations contain many files, so seal a bounded file inventory after install checks
and before committing the record. Record an optional treeSha256 in the existing version-1 Build.
The inventory hashes regular files, lists directories and records only links whose targets stay
inside the revision root. It excludes only itself and the recognized incomplete marker. It
includes source, venv, license files and dependency metadata; reject special files/hard links,
unknown entries, changed bytes or escaping links. Never follow installation links while deleting.

Shared ownership/root checks, existing operation queue and removalPending protocol remain.
Before Start, rollback/swap or removal validate the recorded pin, recipe, paths, executable and
inventory. Remove validates all recorded builds before persisting removalPending, then unlinks
only inventoried files/links and removes empty directories, keeping the inventory until last.
On partial failure retain the record and inventory; explicit retry allows missing known entries
but refuses unknown content. An absent build is complete only during pending removal. An empty
root after final inventory unlink may be removed on retry; a nonempty root without its inventory
is not adopted or recursively deleted. Models, retained data/home/cache/logs/licenses, external
installs, disconnected volumes and unclaimed revision folders are untouched.

Generalize the existing isolated-root and recorded-marker finalization helpers without adding
a second owner. A recognized recorded marker contains exactly its commit plus newline and is
regular with one hard link. Validate every referenced tree before any finalization marker is
removed. Startup/status do not finalize, fetch or adopt folders. Start/Update/Roll back explicitly
recover a recorded post-commit marker; Remove accepts it through removalPending. Failure before
record commit leaves pointers unchanged; failure after commit is reported as pending finalization.

Start also refuses retained model directories outside the owned models directory rather than
overwriting their saved paths through upstream CLI persistence. Disconnected external model
locations are preserved and never created or traversed by this recipe.

## Qualification

Local-repository/loopback tests cover admission, isolation, inventory tampering, links, unknown
files, partial removal, marker recovery, offline and failure/cancel semantics. Those fixtures use
stand-ins and do not qualify oMLX runtime. Real source Electron on a disposable profile must
install/update both actual pins, start/stop, rollback and remove, assert real version and owned
listener identity, preserve sentinels/external installs and retain screenshots/receipts. No model
is downloaded or inference claimed. Packaged app, physical disconnected media, real models,
accelerators and all other full-row engine recipes remain separate unrun gates.

Host acceptance diagnostic: the originally proposed 8021 completed a handshake/reset with no observable lsof listener. Source Electron returned ECONNREFUSED for 8022, so the recipe uses 8022; ambiguous port availability still refuses Start and no listener was signalled.

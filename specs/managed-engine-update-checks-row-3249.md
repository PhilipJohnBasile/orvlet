# Explicit official managed-engine releases and channels

Separate updater delta atop COMFYUI-3249-REMOVE frozen postimages (manifest119dcfde9b15683d98b9f066225f6f455435f34e9aa6acc1fa362a537bdac3b9). Earlier freezes and original full row3249 criterion remain immutable; full row remains Partial. Parent owns actual user install updates. Acceptance uses disposable paths. No root/native/game/agent/modelwatch/ledger changes or model downloads.

The user's explicit latest-release policy supersedes historical checked-in per-release admission. Existing local recipes define commands, toolchains, platform checks, licenses, notices, inventory, health/version checks and transactional ownership. New official releases do not require an app/catalog release: resolve their immutable source commit and required official artifact SHA-256, then use the existing recipe and explicit preview/confirmation. Never execute commands from metadata. Incompatibility is a real failed build with the accepted current preserved, not a blanket review-required verdict.

Main's existing managedEngines manager remains the only install/current/previous/process/queue owner. A small bounded atomic channel-preference file owned by this manager stores preferences only, including entries without install records; it is not accepted installation state. Stable is the default. Explicit per-engine Stable, Beta/Preview/RC or Nightly/Development selection persists without startup network and invalidates obsolete check results. Channel changes do not install anything or change the current pointer. Damaged/linked preference state fails closed with recovery guidance. Check and resolve commands use existing IPC/preload/platform/hook path and runtime-validate engine/channel requests. Update generations fence asynchronous checks and installs cannot accept a selection whose channel changed after preview.

Only explicit Check for updates (all catalog entries) or Resolve selected release for install/update contacts metadata. No startup/navigation/timer network, hidden retries or automatic prerelease migration. Main coalesces explicit all-entry checks, enforces cooldown and bounded rate-limit state, and checks outside the install queue so Stop remains available. Completed results serialize into the owner and disposed/obsolete results cannot publish. Pending recipes report official releases honestly without installation promises. External PATH installs stay separate/not managed; managed recipes never overwrite them. The explicit external-owner adapter below can update a positively identified copy through its original installer. Orvlet Engine uses its app/source build identity, not another engine's release. LM Studio desktop/llmster has no admitted distribution-specific feed yet; SDK/bootstrap version is not daemon version.

Strict official repository allowlist; bounded GitHub /releases/latest plus /releases?per_page=30 enumeration, then tag-to-full-commit resolution. Credentials omitted, redirects refused, deadlines/streaming-size/schema bounds, published dates, finite IDs, official URL identity and bounded assets/digests. /latest is required because llama.cpp's latest stable may be outside the first30 development releases. Do not assume response order or target_commitish is an immutable revision. Stable excludes alpha/beta/preview/RC/dev/nightly tags even when GitHub incorrectly labels prerelease=false (oMLX rc1). Preview includes published GitHub prereleases except explicitly named nightly/development releases. Explicit llama bNNN published prerelease builds are development. Native mlx-serve pre-release tags are preview; vLLM .dev builds development. Sort eligible published releases by date; no arbitrary branch HEAD nightlies. No match means no matching release in this bounded official window, not proof that upstream never publishes that channel. Unsupported metadata feeds report unknown explicitly. Asset recipes select only fixed known official artifact shapes and require upstream SHA-256; missing compatible artifact/digest is a concrete metadata limitation. Source recipes use full Git commit plus resulting executable/tree hashes. All provenance (original tag, channel, release ID/date/URL, commit and artifact digest) persists in the existing build receipt. At confirmation re-fetch the exact release by ID and resolve its tag again; reject changed identity/digest/channel before touching builds or stopping the working process.

Settings shows selected channel, exact release/tag/revision/date, checkedAt, offline/error/rate-limit/unknown/no matching release and installed-vs-upstream comparison. Preview warns that prereleases may be less reliable. Channel switching can intentionally downgrade to stable through explicit confirmation and retains the replaced build. Rollback is local and remains available across channel changes. Existing legacy/unsealed/unknown/link/hash/removalPending fences remain unchanged; old mixed Comfy trees are retained without adoption. Recipe version checks may reject incompatible new upstream layouts rather than silently weaken health checks.

Focused tests cover actual published naming edge cases, stable fallback outside30, no invented nightly, unsupported/no matching channel, strict requests, preference persistence, stale response fencing, moving-tag/digest confirmation refusal and stable/preview update+rollback preservation through the existing owner. One final affected/UI/static/architecture/freshness batch and bounded real source-Electron UI/official-request proof; archive executed bundles before rebuild. Reuse retained unchanged lifecycle evidence honestly; no full engine lifecycle matrix. Fixed-policy-stage source copies and original real old-to-new install proof remain separate and immutable, not claimed as proof of final dynamic/channel policy.

MLX LM's catalog row uses the official PyPI mlx-lm JSON release feed (linked by its official project), including non-yanked published package file SHA-256 and dates. Runtime-validate the bounded package/version/file URLs. PEP440 alpha/beta/rc are Preview, .dev is Development, ordinary/post versions Stable; a metadata-only entry does not invent a Git commit. The MLX LM lifecycle recipe additionally resolves the matching official GitHub release tag to its full commit, installs the exact universal wheel and revalidates both source and distribution identity at confirmation (managed-mlx-lm-lifecycle-row-3249.md). GitHub artifact recipes and source recipes remain separate from package metadata; responses never choose executable commands.
# Review corrections

Kept-build reuse requires identical artifact URL and SHA-256 identity, including matching absence
for source-only builds. A mismatch blocks preview/confirmation before stopping an engine or
changing either retained tree. Official metadata cannot relabel an old artifact's bytes.

The channel-based UI previews only the release resolved for that channel; historical catalog
entries are not an alternative selector in that dialog. Once a release check or explicit channel
choice engages this workflow, unresolved historical pins are refused by Main. Legacy direct
reviewed-pin calls remain distinct for compatibility, and never replace the channel UI's official
resolution. Channel changes invalidate confirmation; local rollback remains its separate operation.
Confirmation describes the selected release, rather than unconditionally calling it Stable.
The UI includes its expected channel in preview/install requests. Main validates that field
against the resolved release and its own current channel; an explicit channel request never admits
an unresolved historical pin, even before the first metadata check. Omitting the field preserves
legacy direct reviewed-pin callers outside the channel UI, not a shortcut exposed in that UI.


## External copies through the existing owner (2026-11-17)

Main's existing manager also owns a derived, ephemeral external-copy inventory and one-use update
previews. It never adopts these copies into managed install records. Local inventory is explicit
and bounded to known Homebrew metadata, uv tool receipts/distribution metadata, named desktop
Info.plist files, known conda environments and named development venvs. Missing, unreadable and
unknown versions remain distinct from absence. No engine executable, Python import, lms command,
server, model or authentication operation runs to discover a version. Multiple copies are separate
by engine/product, owner and canonical location. Retained Homebrew kegs are visible separately
and never independently upgraded; only the active formula owner is eligible. Bionic, LM Studio desktop and llmster are separate
products; native mlx-serve is not a similarly named Python package. Embedded uv dependencies are
reported as belonging to their tool and are never updated independently.

Status/navigation never contacts upstream. Explicit refresh reads local metadata; explicit Check
for updates also checks external distributions. Channel preferences stay in the existing manager's
preference file, keyed by exact external product where it differs from a managed recipe. Package
channels use official non-yanked PyPI releases; Homebrew's stable packaged version is distinguished
from upstream stable (a formula may lag). Unknown feeds and unavailable channels say so. Manual
signed apps and shared pip/conda/source environments show ownership and public instructions with
"Update method not implemented" rather than calling the engine unsupported.

The renderer sends only a strict engine/install identity for preview and a Main-generated preview
token for confirmation. Main serializes preview and confirmation through its existing queue.
It re-inventories and re-resolves the exact owner target before execution, rejects changed installed
versions/receipts/channel/owner metadata, expired or reused tokens, offline mode and disposal.
Changing channels invalidates previews. No renderer executable/package/path/argv is accepted.
Named Homebrew formula/cask upgrades and isolated uv tool upgrades are the implemented owners.
Homebrew preview runs its non-mutating named dry-run and shows required dependencies, warns that
owner resolution can change dependencies, disables automatic metadata updates/cleanup, and keeps
old kegs where supported. uv pins the selected package version through its own tool updater,
retains its receipt constraints, refuses non-registry requirements, runs a dependency check, and
explains that dependencies are resolver-owned and rollback requires a deliberate pinned owner
operation. Neither owner promises Orvlet's managed transactional rollback. Casks whose owner
cannot provide a safe versioned plan remain instruction-only. No upgrade-all, global pip sweep,
manual app replacement, development mutation, hidden retry or service restart is admitted.

Update output is redacted and bounded through the existing owned-process helper, surfaced in the
status projection and retained in an external-update log below the manager root. External updates
never alter current/previous managed records, settings or model directories. Canceling the preview
runs nothing. Quit aborts only the manager's own updater child. Partial owner failure is reported
honestly, followed by local re-inventory; no automatic rollback or retry.

Evidence provenance is the external audit at
a private recovery report, not live
installation truth. Its ten completed upgrades are not repeated. Tests use real disposable files
and owner fixtures; source Electron proof is model-free and uses disposable inventory. Actual
user-owned updates remain parent-authorized work. Full row3249 remains Partial.

A named Homebrew owner update may be available from local package-owner metadata while the
upstream product feed is unknown. The UI says owner-packaged update and keeps upstream unknown;
this is not a claim that the owner packages upstream latest. A release feed error/offline result
blocks admission. App-only casks, including those marked auto_updates, use named --greedy preview/update; this does not launch their own updater. Their app artifact target must equal the bounded known bundle path. Casks with lifecycle scripts or uninstall-time quit remain instruction-only. Zap is never invoked.

### External channel comparison and refresh

Python-owned copies compare public distribution versions using the same admitted release syntax
as the PyPI resolver: three release components, optional alpha/beta/RC, post and development
segments. Ordering follows release, prerelease, post and development precedence; an unknown
syntax stays unknown. Local build labels do not invent a newer public release. Explicit Preview
and Development choices can admit newer versions, including a return from prerelease to final.
The manager applies its saved channel to every inventory publication, including refresh, restart
and post-update re-inventory. Refresh clears release facts without resetting the selected channel.

Structured external owner output is captured from stdout only; stderr diagnostics remain in the
bounded operation tail and cannot contaminate JSON or plist values. Local Homebrew metadata reads
set HOMEBREW_NO_INSTALL_FROM_API=1 as well as disabling automatic update, so a fresh HOME does not
bootstrap API metadata. This uses installed formula/tap definitions; their packaged stable version
is local metadata, not a freshly updated Homebrew catalog. Explicit confirmed owner upgrades keep
their separately disclosed network behavior.

If Homebrew's all-installed JSON query fails because an unrelated installed formula cannot be
resolved from local definitions, inventory falls back to individually querying known engine
formula/cask names present in that prefix's bounded Cellar/Caskroom directory listing. It never
queries an absent name or repairs taps. A visible inventory warning records the fallback, and
individual failures remain explicit. The same local-only environment and stdout parsing apply.

## Splash 1.7 inclusion (owner request, 2026-11-17)

Splash is an applicable engine in row3249, with DFlash 2 pairing relevant to row3250. Add it to
the existing discovery catalog and official release checks; preserve both full original criteria
and Partial statuses. The reviewed source is incoai/splash 1.7.0 at
61f6d51643a2cf8b3ed868dcb4bcda176ae578ec. Upstream requires Apple M3 or newer and macOS 26.4+.
Apache-2.0 and supplied third-party terms remain separate from model licenses. Upstream benchmark
claims are not Orvlet performance evidence and must not become loadable/correct/faster badges.

The existing Main manager owns channel preferences, bounded explicit checks, external inventory
and one-use named-owner update previews. Splash CLI Homebrew copies and Splash.app copies have
separate product/install identities. Both use the official incoai/splash release feed, with exact
source revision and product-specific published artifact URL/SHA256 (CLI arm64-macos26 archive
versus versioned app DMG). Missing, duplicate or unchecksummed matching assets refuse release
facts; other products' releases cannot establish Splash identity. Homebrew package availability
is independent of upstream latest. Formula updates retain existing explicit preview/confirmation;
scripted casks remain instruction-only. No automatic owner update, model fetch, restart or cache
deletion is added. Catalog discovery and status do not initiate network requests.

Doctor accepts Splash's existing schema with 1.7 idle_cached_cells as an optional extra field.
It reports declared ready/loading state and model/draft-size facts, never infers draft identity
from its size, and performs GET probes only. A schema fixture is simulated compatibility evidence,
not a real 1.7 server run.

Managed private installation/start remains recipe-pending. A faithful recipe must admit an
explicit local target plus local draft through the existing library/picker and manager, repeat
canonical admission at Start, and prevent upstream's omitted-draft acquisition behavior. It must
retain supplied notices, private cache/HOME, process/listener ownership, current/previous seals,
rollback and bounded removal. Real install/update/start/inference/removal, hardware/model pair
compatibility, correctness and performance evidence remain required by the unchanged criteria.
No catalog entry or version comparison grants those qualifications.

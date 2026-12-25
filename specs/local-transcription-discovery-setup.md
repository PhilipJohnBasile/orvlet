# Local transcription discovery and explicit setup (rows 3244–3245)

## Behavior and migration boundary

Voice settings may browse a **local snapshot** of licensed, user-selected transcription
sources. Opening, searching and filtering never refresh remote sources or start an engine.
Require known language metadata and a verified compatible backend, even with no language
filter. Every selected language must be supported. Match canonical language tags exactly;
a primary tag may match a regional advertised tag, but never equate distinct regions.
Search is case insensitive. Installed-only, recommendation (ascending rank), download bytes
(ascending), measured language-specific accuracy (ascending word error rate) and speed
(ascending real-time factor) sorts are stable, with missing values last. Measurements retain
source, conditions, date and external versus this-Mac provenance; missing is not zero.
Filtering is a projection: it cannot write model selection or the recorded test transcript.

An explicit Setup action reads the selected spoken language first, otherwise OS **speech**
preferences through IPlatformService. The English UI locale is never a language fallback.
Setup proposes only an admitted model. It never downloads automatically. Download and Select
are separate explicit actions; installation verification precedes selection and successful
installation survives selection failure for retry. Already installed models are verified too.
Catalog, download, verification and selection errors remain distinct. Off/disabled refuses
setup without reading preferences or catalog. Cancel closes; owner/reconnect changes and every
new operation abort and fence old responses, including verification. Reopening rereads the
persistent installation owner rather than restoring pending UI work. Setup has no capture,
permission or audio-upload port. Recording remains the existing separate explicit gesture.

## Ownership and contract

Local source/engine/platform adapters retain installation and selected-model persistence.
The setup controller owns only one ephemeral operation, proposed model, phase and error;
the renderer hook projects its snapshot. Native OS preferences remain behind IPlatformService.
The platform port carries a unique ownerKey for its window/connection generation (never a path),
which changes on reconnect, plus an AbortSignal: adapters must recheck it and their window/connection
owner immediately before mutations, and retain installation state after cancellation. UI fences
alone cannot authorize a stale persistence write. No task/session routing changes are made.

The metadata schema is runtime validated at admission. Unknown metadata or unsupported backends
are refused, never inferred from model names. Production entries come only from native OS-reported supported locales and asset status,
as specified below. Unknown checkpoint metadata is not inferred from names or generic capability
badges. OS downloads reuse native asset acquisition; no vendor catalog or cloud fallback is added.

## Provenance and acceptance

Design evidence: voice/report.md V2/V3 and independent-intake-review.md in
`docs/parity-workstreams/receipts/t3-updates-20261106/`. V3 is a branch-only design synthesis
from fix/issue-31982@550efb713b233048ada880a5912058fc27d2cd79 and
voice/first-run-setup@4635ccabfd0d937a3e7e3587f86af48f666d8702; neither head proves the combined
design. Implementation is original; no third-party code is imported or license changed.

Synthetic tests cover all-language intersection, metadata/backend refusal, stable missing-last
sorts, benchmark language/provenance, unchanged selection/transcript, selected-language precedence,
OS preference independence, unavailable catalog, off, ready, download/select recovery, cancellation
while verifying, late responses and owner/reconnect fencing. No real capture, models, OS preferences,
network or native applications are launched. Synthetic native composition and disk-backed settings reload are covered below. Actual macOS
installation, OS runtime preferences and explicit Record acceptance remain runtime gates.

A disposable contract example is a model with id `fixture`, backend `synthetic`, languages
`["de-DE"]`, source `User-selected fixture`, license `Fixture only`, compatible `true` and
installed `false`. Such fixtures demonstrate admission only; they never seed the production
catalog or claim that a real backend, license or measurement was verified.

## Production native composition (continuation)

The desktop factory now supplies a local transcription port through its preload and Main IPC
boundary. The native voice controller remains the asset owner. `listLanguages` and `getStatus`
provide OS-verified engine/locale asset identities and installed/downloadable status. Each
entry represents one exact engine and resolved locale, rather than a guessed checkpoint name.
The OS owns these assets and their terms; no download bytes, recommendation rank, accuracy or
speed is inferred. The native helper exposes only the general current locale, which is not
treated as a speech preference (`getStatus("system")` is never read as one). Row 3245 decision: when no
spoken language is chosen, Main's `preferences` command returns the OS's ordered preferred-language list
(Electron `app.getPreferredSystemLanguages()`, macOS Language & Region), as canonical tags, de-duplicated,
at most 8, invalid entries skipped, independently of the interface language; the setup proposes for the first
one with a verified model. An empty list stays "unavailable": setup retains the browser and transcript and
asks for an explicit spoken-language choice in Voice settings. Explicit spoken language always takes
precedence. No automatic English fallback is used.
Unknown native engine/locale/availability data refuses admission. The generic model library's
text/vision capability metadata is not sufficient to admit Whisper/SenseVoice language support.
Those manually configured routes remain available through their existing controls and are not
silently selected or imported into this catalog. No engine or third-party source is started.

Main scopes a setup owner generation to its renderer sender and retires it on replacement,
navigation, process loss or destruction. Each operation has a UUID; cancellation invalidates its
admission predicate synchronously. Preload forwards cancellation; the renderer checks its signal
before dispatch. Main checks admission after every awaited native query and immediately before
explicit native install dispatch. An already-dispatched OS install may finish after cancel; its
successful asset is retained, and no selection follows a cancelled operation. There is no hidden
retry or automatic installation. Preferences, catalog, verification and selection never capture.

Selection rechecks native engine/locale readiness and writes only voiceLanguage and
voiceDictationEngine=onDevice through the existing settings writer. Its local admission extension
uses that same queue, file lock, validation, preservation and atomic rename path. It rechecks
cancellation and native readiness before every actual rename attempt, including retries after
ordinary transient filesystem errors, while retaining the same exclusive commit and lock. It refuses a
concurrent change to captured voice selection or managed policy. This local callback contract is
not a new RPC method. No second durable model-selection store is introduced. Other settings and
model paths are preserved. Cancellation after a completed atomic rename cannot undo that commit.

An unsupported saved selection is reported as unavailable without discarding valid alternative
assets or transcript text. Malformed native facts still reject catalog admission. Selecting a
verified alternative clears the unavailable marker through the same canonical settings path.

Catalog selection comes from current settings; retained transcript text, when present, is projected
from the existing native recent-dictations owner. Filtering never modifies either. Disk-backed
synthetic tests exercise the real settings service, production IPC handler, preload forwarding,
desktop factory and hook. They cover installed and explicit OS-download flows, selection reload,
reconnect/readiness/queued-write races and zero capture/permission/external-network calls. Actual
macOS asset installation and native permission/capture acceptance remain unrun runtime gates.

## Row 3245 owner admission and acceptance

The existing setup controller remains the only ephemeral state owner. Each entry action
(Open/retry, Propose, Download and Select) checks its captured platform generation before
calling a port, as well as fencing responses after awaits. A controller whose port generation
has changed closes and aborts its prior operation without dispatching work for the replacement
owner. The hook creates the replacement controller; no setup action transfers ownership.
Pending OS-preference reads obey the same cancellation and replacement fence as catalog reads.
A failed post-download verification never enables selection; explicit retry verifies again.
Successful verified installation remains available for selection retry without another download.

Source-app acceptance uses a disposable profile, the native catalog and no asset downloads.
It records the actual local-transcription command kinds and blocks capture/permission IPC before
any native dispatch. It must obtain a verified proposal (a catalog failure is a failed acceptance),
exercise an explicit non-English spoken-language choice, cancel while reading and reopen, and
prove no install/selection/capture/permission dispatch occurred. Synthetic composition tests retain
coverage for failed downloads, verification, selection and persistence races. Neither fixture
qualifies real microphone capture, TCC permission prompts, actual asset installation or packaged use.

### Extended source-app acceptance scope

Keep the real-catalog smoke evidence separate from a source Electron recovery run using a
**synthetic native-asset seam**. The recovery fixture temporarily substitutes only this prepared
checkout's built voice-helper executable with a stdio-protocol fixture and restores its exact bytes
and mode afterward. The real renderer hook, desktop platform, preload, registered Main setup
handler, voice controller/protocol validation and settings writer remain in the path. Synthetic
asset state and fault controls live exclusively in a disposable profile. No shipped test switch,
permission bypass, second settings owner or production behavior is introduced.

The synthetic run supplies German through Electron's OS-language accessor with the interface
remaining English; it must observe the preferences command returning German and a German proposal.
It exercises catalog failure/retry, install failure/retry, successful verified install, selection
failure/retry without redownload, and installed-state reopen. Selection failure is induced by
making only the disposable settings directory temporarily unwritable, then restoring its mode.
Capture/permission IPC is intercepted throughout. All setup steps must dispatch zero capture or
permission calls. A subsequent explicit existing Record button may dispatch to an intercepted
record handler, proving gesture separation without native capture or TCC.

Cancellation acceptance pauses the synthetic helper's languages request, which is reached only
after the production setup handler has registered its operation. Cancel must reach that handler
before the helper is released; its late result must be rejected by Main's admission fence and
leave setup closed. The earlier fixture's wrapper delay before handler invocation proved renderer
late-result fencing only and does not establish native admission cancellation. Synthetic assets,
synthetic OS preference injection, intercepted Record dispatch and fault recovery do not qualify
actual OS installation, real German OS configuration, microphone permission or recognition.

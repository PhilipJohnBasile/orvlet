# Per-model chat template editor

Status: implemented and qualified for MLX/GGUF text models, 26 September 2026.
Ledger row 468. Extends
`orvlet-engine.md`, `orvlet-engine-runtime-parity.md` and
`orvlet-engine-cache-and-reasoning.md`.

## User behavior

Settings → Model library → Library offers **Edit chat template** for engine chat
models (MLX and GGUF). The dialog shows the installed template, a local override,
validation and a rendered synthetic preview, Save, Reset to installed, and Reload
model. Editing never writes model artifacts, Hugging Face snapshots, Ollama blobs
or LM Studio files. Overrides affect only the Orvlet Engine.

The supported template variants are `default` and `tool_use`; a missing tool-use
override preserves the installed tool-use/default selection. The editor omits
unchanged installed variants from an edit, including installed templates larger
than the edit limit; it submits only actual differences. A reset removes all
overrides for that model. Save/reset persist a revision and explicitly report
whether the loaded model must be reloaded. The existing resident model continues
using its immutable template revision until unload/reload. Reload keeps the
current model's load settings; a failed reload reports no resident model instead
of claiming the template became active. Other models are unchanged.

## Ownership and protocol

UI → providerSettingsService → OrvletEnginePort → window Host/Main bridge → Main
supervisor → private engine stdio. Main owns the process, and only relays template
commands. The engine owns source resolution, persistence, validation and active
template bindings. Renderer state is an editable draft, never accepted truth.
The local engine actor serializes mutations with its existing admission gate.
There is no template mutation endpoint for LAN/loopback inference clients.

New commands read, preview, save, reset and reload a model's template. Runtime
schemas validate requests and replies. Save/reset require the last read revision
and base fingerprint; a stale window receives a conflict and keeps its draft.
Preview never modifies accepted or loaded state. The existing 64 KiB encoded
control-line limit also applies to template requests; source and preview output
have explicit bounded sizes. Late replies cannot overwrite a newer dialog draft.

## Persistence and source resolution

The engine is the sole writer of `{stateDirectory}/chat-templates/`; safe hashed
filenames, versioned JSON, private permissions and atomic replacement keep
unrelated data untouched. Records carry model id, format, base fingerprint,
revision and override variants. Reset writes a new revision without overrides,
so an old editor cannot resurrect a deleted revision. Missing records mean the
installed template; malformed records are errors, never silently reset.

MLX source precedence follows the pinned loader: `chat_template.jinja`, then
`chat_template.json`, then `tokenizer_config.json` (including named variants).
GGUF uses embedded `tokenizer.chat_template`. The base fingerprint covers the
resolved model location and relevant tokenizer/template metadata. A changed base
requires explicit reread/reset/revalidation; saved content is preserved.

## Validation and activation

Candidate validation runs in a separate short-lived copy of the bundled engine,
with no weights, listeners or credentials. It uses the pinned MLX tokenizer or
GGUF vocabulary/template implementation, synthetic messages and tools, a hard
wall-clock deadline, bounded input/output, and a memory ceiling. Timeout or
cancellation terminates that specific helper. A caller timeout alone is not a
validation budget. No template source or preview is logged.

Validation covers user/system/history and tool-call/result rendering. It proves
syntax and fixture rendering, not model quality for arbitrary prompts. Every actual prompt using an override also renders in an isolated helper, including
token utilities and inference. Acceptance against synthetic fixtures never exempts a
context-dependent branch from runtime limits. Helpers use a 15-second wall limit,
12-second CPU limit, an observed 1 GiB process-memory ceiling, at most 24 MiB input
and 64 MiB output; memory is sampled every 50–100 ms, not an allocation-hard limit.
Parent cancellation kills its exact helper PID, including synchronous MLX tokenizer
calls through the enclosing preparation scope. Launch and pipe failures close all
pipe endpoints and terminate/reap the owned child. MLX returns token IDs; GGUF
returns a bounded internal render/parser plan, never accepted directly from HTTP
clients. The helper JSON bridge reconstructs native Boolean, integer and floating
values before passing them to Jinja, so identity predicates such as `is false`
retain their meaning. Runtime uses the same backend template implementation and preserves reasoning context,
special tokens, tool schemas and current output-parser contracts. Changing a
template does not grant tool permissions or invent support for another parser.

An immutable effective-template digest joins resident execution identity and all
prompt-cache keys. Loading another revision drops kept caches. Saved cache-slot
restore refuses another effective template identity. The draft path consumes the
target's rendered tokens; its cache is invalidated with the target binding.
Original artifact identities remain independently validated. Models with no saved
override retain the existing loader and cache identity. The edit bound (32 KiB per
variant) does not reject larger installed templates during ordinary model loading;
the editor has a separate 1 MiB installed-source display limit. Merged helper input
uses that 1 MiB effective-source bound, so a short override can retain a larger
installed variant; the 32 KiB bound applies only to user-edited variants.

## Qualification

Focused tests cover request/reply schemas, corrupt storage, reset revisions,
cross-window conflicts, base changes, atomic write failures, isolated timeout /
cancellation, source precedence and named variants. Native MLX and GGUF receipts
must demonstrate save → reload → render/token count → real tool turn → reset,
engine restart persistence, unchanged original artifacts and cache isolation.
Vision behavior and reasoning context need model evidence before broad claims.
Packaged dialog interaction is a separate gate. Tests skipped for unavailable
model fixtures never count as passed model acceptance.

## Recorded qualification — 26 September 2026

- TypeScript contract/editor/bridge tests: 5 passed, including omitted native
  optional fields and unchanged installed variants above the edit limit.
- Native combined `ChatTemplateTests|LibraryFolderTests`: 9 passed. Template cases
  cover source precedence, Boolean/numeric JSON identity, CAS/reset/restart,
  corruption/base changes/write refusal, and child deadline/cancellation/reaping.
- The reproducible `scripts/verify-chat-template-editor.mjs` run used isolated,
  read-only Qwen3-0.6B MLX and GGUF copies. Both completed parsed tool calls and
  tool-result follow-ups with `finish_reason: stop`; rendered token counts matched
  generation, explicit reasoning produced separate reasoning output, and
  save/reload/reset/restart/stale-CAS gates passed. A different-template MLX cache
  slot was refused. Runtime-only expansive branches failed within the helper
  budget and the engine continued serving. Retained installed templates of about
  88 KiB plus short tool overrides passed preview and actual rendering. All 12
  MLX artifact hashes and the GGUF hash were unchanged.
- Actual Electron fixture interaction mounted the real editor, service, Main IPC
  bridge and bundled engine: read, preview, save, close/reopen, reload, generate,
  reset and reload passed. Native and Electron receipts used executable SHA-256
  `ea6f7d5bb96a6dafe1f0ca7ed9d4db8f2e639dd8620be0d1f8447bb78a18abf9`.
- Native receipt: `orvlet-chat-template-smoke-hBeS97/receipt.json`; Electron
  receipt/screenshots: `orvlet-model-library-parity-ZLIAqu/` in the local temporary
  directory. Source hash manifest: `/private/tmp/orvlet-chat-template-source-receipt.json`.

These receipts qualify the two tested text backends and the real Electron
component/service flow. They do not qualify arbitrary edited templates, every
model family, vision input, speculative generation, or a signed installer.
Synthetic validation reports compatibility checks, not a model-quality score.
The same native receipt additionally records real nonstreaming/streaming output
for OpenAI, Anthropic and Ollama routes; `/health` remains a recorded 404.

Revision saturation is fail-closed. The largest supported revision is
9,007,199,254,740,990, below the JavaScript safe-integer ceiling. A save or reset
at that revision is refused before file creation or replacement. The existing
record remains byte-for-byte unchanged and readable; its effective binding can
still be loaded. The last permitted increment remains readable as well. This
boundary is qualified with synthetic persisted records, not billions of edits.

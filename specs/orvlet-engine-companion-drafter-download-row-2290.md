# Companion drafter in a model download (row 2290)

Status: implemented for MLX DFlash 2 draft packages that ship inside the target repository.
Proven with the real engine download manager against a loopback hub; no network or real weights
were used.

## What the row asks

Choosing a model with a companion drafter downloads both into the model folder, shows the
combined size before download, and a drafter integrity failure leaves the plain model usable.

## Convention

A repository carries its companion drafter as a `draft/` subfolder: `draft/config.json`, its
safetensors weights, and any tokenizer/config files it ships. This is the layout Inco's DFlash 2
packages and the engine's `NativeDFlashDraftConfiguration` already use; the engine's draft slot
reads a package by its config. A repository without `draft/config.json` has no companion drafter
and downloads exactly as before.

The target's own files stay at the repository root. The drafter is downloaded into the same
staging folder, so the installed model folder is `<model>/…` plus `<model>/draft/…`.

## Behaviour

- **Details.** `modelDetails` returns `drafter: {kind, files, totalBytes}` when the repository
  has the package. `totalBytes` remains the target's own bytes; the Details dialog adds
  `drafter.totalBytes` to the button and states the drafter size and the combined size before
  the user starts anything. The dialog shows the combined size in the Download button as well.
- **Download.** `startDownload` includes the drafter files automatically, verifies each with the
  same SHA-256/Git-blob gate as the target, and reports `totalBytes` as the combined size.
  `ModelDownload` records `drafterFiles`/`drafterBytes` so pause, resume and restart keep them.
- **Integrity failure.** A drafter file that fails its checksum is not a failure of the model.
  The manager removes the staged drafter, skips the remaining drafter files, installs the plain
  model, and records the note "The companion drafter could not be verified and was not installed;
  the model is usable without it." The model's own files are unaffected.
- **Record.** `.orvlet-model.json` lists the target files and, when installed, a `drafter` block
  with its kind, files and checksums.
- **Existing models.** Models without `draft/` behave exactly as before; no download changes.

## Limits

- GGUF `dflash-*` companion files stay out of variant selection: the engine's DFlash 2 path reads
  MLX packages, and a GGUF drafter would not be usable. A repository that ships only a GGUF
  drafter is not presented as having a companion.
- The installed `draft/` folder is not yet auto-selected as the target's `draftModel` on load.
  The user can name it from the Library's draft list; automatic pairing is a follow-up, not part
  of this row's acceptance.
- The drafter's own license is the repository's license; the download shows the repository
  license once, as before.

## Acceptance and proof

1. Details include the `draft/` files and their byte total, and the UI shows the combined size
   before download (DOM test).
2. A real `ModelDownloadManager` against a loopback hub downloads target and drafter into one
   folder; the download's total is the sum, the record lists both, and the installed folder has
   `draft/config.json` and `draft/model.safetensors` (Swift test).
3. A corrupt drafter checksum completes the download with the target installed, the drafter absent
   and the failure note present (Swift test).

## Executed

- `node packages/desktop/scripts/run-orvlet-engine-swift.mjs test --skip-build --filter
  'ModelLibraryTests|ModelDownloadTests'` — 22 tests in 3 suites pass (8.57 s), including the
  three new tests (details, full drafter download and corrupt-drafter fallback).
- `pnpm exec tsx --test test/modelLibraryDrafterRow2290.test.tsx` — 1 test passes (1.34 s):
  combined size 2.3 GB and drafter 300 MB in Details, no download started.
- Raw outputs: `docs/parity-workstreams/receipts/k4b-20261029/2290/`.

## Not run

- A real Hugging Face repository with a `draft/` package; the fake hub serves the same paths and
  checksums.
- Loading the downloaded pair with speculative decoding; the engine's draft-slot path is covered
  by `specs/dflash2-speculation.md` and is not changed here.

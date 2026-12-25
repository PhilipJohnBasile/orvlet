# Large models in the Model library: licence and a fits-this-Mac verdict before download

Ledger rows 2300 (Muse Spark Open recognised with an honest fit verdict) and 2301 (Fits-this-Mac
verdict for large models before download). The family facts for Muse Spark Open are also recorded in
`specs/meta-open-models.md`; the engine's expert-paging limits are in
`specs/orvlet-engine-memory-mapped-weights-v153-row-1116.md`.

## What the rows ask

- Row 2300: selecting Muse Spark Open in the Model library shows its licence and that the 3-bit build
  (~344 GiB) cannot run on this 128 GB Mac, before any download starts.
- Row 2301: for any model the library offers, Orvlet states before download whether it fits this Mac
  fully in memory, only with SSD expert paging (with an expected speed when one was measured), or not
  at all, using the total size, the resident size, the routed-expert size and free disk.

## Recognised builds (row 2300)

Model library → Browse always lists a **recognised build** card above the search controls for each
entry in `packages/shared/src/model-watch-large-models.ts`. The list is the owner's open-model watch
(2026-10-26) plus the repositories that watch names; it is not a recommendation feed, a vendor
catalogue or a search result, and opening Browse still makes no request. A card is built from its
constants and this Mac's locally read facts only.

A card shows:

- the name, the total and active parameter counts, the format and quantisation;
- the licence, its category and its summary; a restrictive licence is shown with the amber tone;
- the size, marked as the publisher/owner report when no files for it are on this Mac;
- the verdict (below), with the reasons;
- a measured speed only when a measurement exists, labelled with the Mac and the conditions it was
  measured under.

A recognised build has **no Download action**. Row 2300 is the licence notice and the fit verdict,
not a download: Orvlet has no qualified download or load route for the 3-bit Muse Spark build.

Muse Spark Open (`meta-models/Muse-Spark-Open-816B-A42B`, real repository; 816B total / 42B active
MoE; Muse Model License, gated, not an OSI licence; 3-bit MLX build about 344 GiB) on this Mac:

- its 3-bit weights alone are about 344 GiB, more than this Mac's 128 GB of memory;
- SSD expert paging is qualified only for Naive-N0.5 JANGH packs, and this build is not one, so no
  paging route can run it here;
- the download would also need about 344 GiB plus disk headroom, more than the free disk this Mac
  reports.

The card therefore says **Cannot run on this Mac (128 GB)** and names those facts. It also says the
licence and that the repository is gated. No download starts and no request is sent when the card is
shown.

## The verdict for any offered model (row 2301)

`estimateLargeModelFit` (`packages/shared/src/large-model-fit.ts`, exported from `@orvlet/shared`) is
the single pre-download verdict. Its inputs are:

- `totalBytes`: every file the build downloads;
- `residentBytes`: memory needed while serving with every weight resident (weights, KV cache and the
  runtime's overhead), from the shared estimate when a search result or Details reports its shape;
- `routedExpertBytes`: the routed-expert part of the weights, when the build is a mixture of experts;
- `pagedResidentBytes`: memory needed with routed experts paged (dense weights, the expert working-set
  floor, KV cache and overhead), only when the runtime's JANGH expert store qualifies the build;
- `expertPaging`: `jangh` only for a pack the engine's bounded expert store supports;
- `totalMemoryBytes` and `freeDiskBytes`: this Mac's physical memory and the free bytes on the volume
  that holds the models folder, both read locally by the local Host;
- `measuredPaging`: a measured decode rate with paging, with the Mac and conditions when one exists.

It answers with one of four states:

- **in-memory** when the full resident requirement is at most this Mac's physical memory and the
  download fits the free disk (total size plus a 10 GiB headroom). The sentence names the share of
  memory and warns when the model leaves little room for macOS and other apps.
- **ssd-paging** when the full requirement does not fit, but the build has a qualified JANGH paging
  route, its paged resident size is at most physical memory, and the whole build fits the free disk.
  The sentence names what stays in memory, what pages from SSD, and the measured speed when one
  exists. Without a measured speed it says that speed is not established.
- **cannot-run** when memory alone rules out both resident and paged loads, or when the download
  cannot fit the free disk. The reasons name the measured/impossible part and this Mac's figures.
- **unknown** when the total size, this Mac's memory, or (for a paging verdict) the paged resident
  size or free disk is missing. Missing evidence is never shown as a fit or a refusal.

Rules:

- A fact the runtime did not report is unknown, not zero and not a pass. A paging verdict requires
  the paged resident size; it is never derived by subtracting the routed-expert bytes from the full
  requirement, because the engine reserves a working-set floor of routed experts.
- Paging is offered only for a JANGH pack the engine's expert store supports
  (`specs/orvlet-engine-memory-mapped-weights-v153-row-1116.md`); any other mixture of experts is
  refused beyond memory. The verdict never promises paging for a search result before its files are
  read: above memory, a search result whose paging route is not known is `unknown`, unless the free
  disk already rules the download out, which is `cannot-run`.
- Sizes reported by a publisher or the owner's watch are marked as reported. A verdict built on them
  says so; it never reads as a file listing or a measurement on this Mac.
- Measured speed is quoted with its Mac and conditions and is never a guarantee for another pack.

The same verdict is rendered:

- on every recognised-build card;
- in Browse → Details for a search result, after its files are read and before the Download button,
  using the chosen GGUF variant or the MLX folder;
- nowhere else; Browse result rows keep their existing memory estimate, and no row starts a request
  or a download to compute the verdict.

## Limits

- The catalogue has one entry today, Muse Spark Open, because it is the watched build whose licence
  and sizes are known. A build without a verified licence or size is not listed.
- No recognised build is downloadable. `Repository` is shown for identification; Orvlet does not
  fetch its files, card or licence from the network.
- The 3-bit Muse Spark size is the owner-watch report (2026-10-26), not a file listing from Meta's
  repository on this Mac. The licence text is the repository's stated licence, not a legal review.
- The free-disk figure is the volume that holds this Mac's home folder, where Orvlet's models folder
  lives by default, read when the page reads this Mac's facts. A models folder moved to another
  volume is not measured by this reading; the download checks the free space again when it starts.
- A paging verdict is not a measurement of this Mac. The engine's JANGH streaming is qualified
  separately (rows 1269 and 1547); this row only states whether a pack would fit and page.

## Executed

- Row 2300: `pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test
  packages/ui/test/largeModelLibraryRow2300.test.tsx` — 4 tests pass: the catalogue names
  `meta-models/Muse-Spark-Open-816B-A42B`, 816B/42B, the Muse Model License and 344 GiB; a 128 GB
  card says "Cannot run on this Mac (128 GB)", 347 GB with overhead (271% of 128 GB), names the
  absent JANGH paging route, has no button and makes 0 fetches; missing memory is unknown; Browse lists the card above the search controls without a request.
- Row 2301: `pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test
  packages/ui/test/largeModelFitRow2301.test.ts packages/ui/test/largeModelVerdictRow2301.test.tsx` —
  13 tests pass: the four verdicts and their edge cases, the real Muse Spark and row 1269 JANGH
  figures, a 128 GB Details dialog that fits a 2 GiB model fully in memory, and a 200 GiB model
  refused before Download. `pnpm exec tsx --test
  packages/services/test/localMachineHardwareFactsRow624.test.ts
  packages/services/test/localMachineQuantizationFactsRow1241.test.ts` — 3 tests pass; the machine
  facts now carry the local free-disk reading.
- Real computation: `pnpm exec tsx
  docs/parity-workstreams/receipts/u5-20261029/scripts/real-fit.mjs` — 128.0 GB memory, 103.9 GB
  free; Muse Spark cannot-run, Flint in-memory, the 96 GB JANGH pack cannot-run (disk), a 200 GB
  paging-sized pack cannot-run (disk). Raw output in the 2301 receipt.
- `pnpm typecheck`, `pnpm lint`, `pnpm architecture:check`, `pnpm check:english` — exit 0 (lint 0 warnings, architecture 0 new violations, English 0 findings).
- Raw output: `docs/parity-workstreams/receipts/u5-20261029/`.

## Not run

- No download, load or generation of Muse Spark Open (the build is far beyond this Mac and no weights
  are present); no real Hugging Face request is made by the card or its tests.
- Real Electron run (2026-11-03, row 2300 only): `tests/fixtures/muse-spark-card-real-app.row2300.mjs`
  passed in source Electron on a disposable profile — Browse lists the Muse Spark Open card with
  the Muse Model License, 816B/42B, the reported 344.0 GB size and "Cannot run on this Mac
  (128 GB)" (347 GB resident, 271% of memory; 296 GB free disk), matching an independently
  computed `recognisedLargeModelFit`, with no download action. Receipt:
  `docs/parity-workstreams/receipts/row2300-20261103-r2/`. Row 2301's Details-dialog verdicts
  remain proven by the JSDOM harness and the shared computation only.

## Real computation on this Mac (2026-10-30)

`docs/parity-workstreams/receipts/u5-20261029/scripts/real-fit.mjs`, run with `pnpm exec tsx`:
this Mac reports 128.0 GB of memory and 103.9 GB free on the home volume. The same shared function
returns:

| Build | Verdict | Figures |
| --- | --- | --- |
| Muse Spark Open 3-bit (shipped catalogue) | cannot-run | 344 GB total, 347 GB resident (271% of 128 GB), 354 GB needed on disk; 104 GB free; no JANGH paging route |
| Recursive Flint 4-bit (pinned 22.6 GB download) | in-memory | 24 GB resident (19%), leaves 104 GB; 31 GB on disk |
| Naive-N0.5 JANGH2, the real row 1269 96 GB pack | cannot-run here | 99 GB resident fits memory, but 106 GB on disk is more than 104 GB free |
| a 200 GB JANGH pack (paging-sized) | cannot-run here | paging would leave 40 GB resident, but 210 GB on disk is more than 104 GB free |

The paging state therefore cannot appear for a shipped build on this Mac today: a build large
enough to need paging is larger than the free disk. The state and its measured-rate sentence are
proven with the documented row 1269 pack on a 64 GB memory / 500 GB disk reading, and with a
paging-sized catalogue fixture in the DOM test. The 200 GB search-result case on this Mac is
correctly `cannot-run` because the disk rules it out before any paging question.

## Row 2986: very large open models

Inkling, Trinity Large Thinking, dots.llm1.inst, ERNIE-4.5 (300B-A47B, 21B-A3B and the 0.3B family member), K-EXAONE 236B-A23B and
K-EXAONE 2.0 750B-A37B are listed in a sibling table, `VERY_LARGE_OPEN_MODELS` (`packages/shared/src/very-large-open-models.ts`), with
`variants` (format, quantization, bytes, and the repository whose listing reported them). `planVeryLargeModel` picks the largest variant
whose bytes plus the 2 GiB turn margin fit memory minus the 8 GiB system reserve, then runs `planModelRun` on it with this Mac's real free
disk, so the 10 GiB disk headroom and the "cannot be downloaded" rule apply. When nothing fits, the smallest variant is planned and named with
its size. Routed-expert streaming is never promised: no variant's file headers were read, so the plan has no streaming route and a model that
does not fit resident is `cannot-run`. Browse shows one `VeryLargeModelEntry` card per model (facts are constants; opening Browse sends no
request; no download button). `ERNIE 5.1` has no repository on the Hub (searched 2026-11-01), so it is recorded as unlisted, not invented.
The meshllm `inkling-UD-*-layers` packages are layer-split packages for a multi-machine mesh, not a local single-file route, so they are not variants.

Sources (public Hub API listings, read 2026-11-01, file sizes summed from the listings, no weight downloaded): thinkingmachines/Inkling
(Apache-2.0; card: 975B total, 41B active; safetensors count 952B), thinkingmachines/Inkling-NVFP4, unsloth/inkling-GGUF; arcee-ai/Trinity-Large-Thinking
(licence tag other, openmdw-1.1; ~398B/~13B), bartowski/arcee-ai_Trinity-Large-Thinking-GGUF, mlx-community/Trinity-Large-Thinking-4bit;
rednote-hilab/dots.llm1.inst (MIT; 142B/14B), unsloth/dots.llm1.inst-GGUF, mlx-community/dots.llm1.inst-mixed-4-6bit; baidu/ERNIE-4.5-300B-A47B-PT,
-21B-A3B-PT, -0.3B-PT (Apache-2.0), unsloth/ERNIE-4.5-300B-A47B-PT-GGUF, unsloth/ERNIE-4.5-0.3B-PT-GGUF; LGAI-EXAONE/K-EXAONE-236B-A23B (tag other,
k-exaone) and its -GGUF and mlx-community 6-bit, mradermacher/K-EXAONE-236B-A23B-i1-GGUF, LGAI-EXAONE/K-EXAONE-2.0-750B-A37B (Apache-2.0) with -FP8 and -NVFP4.
Active counts for K-EXAONE and ERNIE-21B come from repository names/cards; licence terms for openmdw-1.1 and k-exaone were not reviewed.

Verdicts on a 128 GiB Mac (budget 120 GiB, free disk permitting): Inkling and K-EXAONE 2.0 cannot run (smallest 251.6 GiB UD-IQ1_S and 490.2 GiB NVFP4);
Trinity Large Thinking IQ2_S (112.0 GiB); dots.llm1 UD-Q5_K_XL (101.0 GiB); ERNIE 300B UD-IQ3_XXS (116.6 GiB); K-EXAONE 236B community i1-IQ4_XS
(117.7 GiB; the vendor's own smallest GGUF, 118.9 GiB, does not fit); ERNIE 21B and 0.3B fit. The download needs the variant plus 10 GiB free, so on a
Mac with about 104 GiB free the big ones show cannot-run for disk.

Tests: `packages/ui/test/veryLargeModelsRow2986.test.tsx` (sizes, sorting, largest fitting at 128 and 64/32 GiB, cannot-run naming the smallest, disk rule, cards).
Fixture (not run): `tests/fixtures/very-large-models-fit-real-app.row2986.mjs`.

Not run: any download, load, generation or temperature-0 parity of these models (out of scope here); the real Electron fixture; this row stays PARTIAL
until the fixture runs. `largeModelLibraryRow2300.test.tsx` "Browse lists the recognised Muse Spark card" fails at HEAD already (`service.onDidChange is not a function`).

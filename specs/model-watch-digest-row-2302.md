# Daily open coding model watch with a practical verdict (row 2302)

## What the row asks

Orvlet's trending-model watch produces a **dated digest** of new open coding models and runtime
releases, each with its **licence**, **size**, **published benchmarks** and a **fits-this-Mac
verdict**, and records it locally **without telemetry**. Extends row 1721 (the Hugging Face trending
snapshot) with the coding-model watch the owner keeps by hand.

## Shape

A digest is one JSON file plus its Markdown rendering, both produced from a checked-in **intake**:

- `docs/model-coverage/watch-<date>/intake.json` — the facts a person or agent gathered that day:
  `schema`, `date`, `recordedAt`, `source` (where the facts came from), the `machine` reading the
  verdict used (memory, free disk, when it was read and by what), and `entries`.
- `docs/model-coverage/watch-<date>/digest.json` — `orvlet.model-watch-digest/1`: the dated digest,
  its machine facts, the entries with their computed fit verdict, and the notes.
- `docs/model-coverage/watch-<date>/digest.md` — the same digest as a table a person reads.

An entry is a `model` or a `runtime`, with:

- `name`, `vendor`, `kind`, `releasedOn` (when the source states one), `observedOn`, `summary`,
  `source` and `repository`;
- `licence`: `{id, name, category, summary, link?}`, where `category` is `permissive`, `copyleft`,
  `restrictive` or `unknown`; a licence the source does not state is recorded as `unknown` with that
  sentence, never guessed;
- `sizeBytes` with `sizeKind` (`reported` when the source states it, `installed` when it was measured
  on this Mac), plus optional `residentBytes`, `routedExpertBytes`, `pagedResidentBytes`,
  `expertPaging`, `parameters`, `format` and `quantization`;
- `benchmarks`: `{name, score, unit, source, measuredOn?}` — only published numbers the source names,
  an empty list when the source states none;
- optional `speed`: `{tokensPerSecond, machine, note}` for a measured decode rate.

The digest is built by `buildModelWatchDigest(intake, machine)` in
`packages/shared/src/model-watch-digest.ts`; the intake is validated by `modelWatchIntakeSchema`
(zod). Entries are ordered deterministically: models first, then runtimes, each by `releasedOn`
descending (absent last), then name.

## The fits-this-Mac verdict

Every entry gets the shared pre-download verdict `estimateLargeModelFit`
(`packages/shared/src/large-model-fit.ts`, row 2301), with the intake's recorded machine reading —
this Mac's memory and free disk as read that day; `--live-machine` replaces it with a fresh local
reading for a new day's digest:

- `residentBytes` defaults to the size plus the engine's overhead; a model whose shape is not read
  says `residentIncludesKv: false`;
- a `reported` size is marked as a report in the verdict; an `installed` size is a local measurement;
- a size the source does not state gives `unknown`, with the reason — never a pass or a refusal;
- a mixture of experts pages only with a JANGH pack; otherwise it is refused beyond memory.

Runtime entries use the same verdict on their installed footprint: it answers whether this Mac can
take the release at all (disk and memory), and their `summary` says what the release changes.

## Daily fetch and job

`scripts/model-watch-fetch.mts` reads the public sources once and writes the day's intake:

- the Hugging Face model API, newest text-generation repositories first, keeping open coding models
  (`code`/`coder`/`dev`/`swe`/language names in the id or tags) modified within `--since-days`
  (default 7); each shortlisted model's metadata and repository tree give its licence, its
  safetensors (or smallest large GGUF) size and any numeric `model-index` benchmark;
- the GitHub release API for llama.cpp and MLX, keeping releases published within the window;
- a local `docs/model-coverage/watch-state.json` records which ids were already reported, so a later
  run reports only new ones and a day with nothing new writes no digest.

The mapping is pure and tested in `packages/shared/src/model-watch-fetch.ts`; the fetch itself lives
in the script. It makes those public GETs and nothing else: no account, no key, no telemetry and no
vendor catalogue. `scripts/model-watch-daily.sh [YYYY-MM-DD]` runs the fetch and then the digest into
`docs/model-coverage/watch-<date>/`, and refuses to overwrite a day that already has a digest.
`scripts/launchd/dev.orvlet.model-watch.plist` is the once-a-day template; the repository never
installs it.

## Local only

The generator (`scripts/model-watch-digest.mts`) reads the intake and this Mac's memory and free disk,
writes the two files under `docs/model-coverage/` and makes no request. Nothing is uploaded, no
account or vendor catalogue is consulted, and the digest carries no identifier beyond the model facts.

## Acceptance

- `tests/model-watch-digest-row2302.test.ts`:
  - the checked-in intake validates; an entry with an unknown licence category, a negative size or a
    missing summary is refused;
  - each checked-in entry gets the expected verdict on a fixed 128 GiB / 103.9 GB machine;
  - building from the checked-in intake with the recorded machine facts reproduces the checked-in
    `digest.json` exactly, and the Markdown names every licence, size, benchmark and verdict;
  - an entry with no size is `unknown`, never a fit;
  - the generator source makes no network call (no `fetch`, `http` or `https` import).
- `pnpm exec tsx --test tests/model-watch-digest-row2302.test.ts`.
- `pnpm exec tsx --test tests/model-watch-fetch-row2302.test.ts`: licence classification, coding
  filter, size and benchmark extraction, both entry mappings, the recency window, the fetched
  intake's rebuild and the daily job/template.
- Real run: `pnpm exec tsx scripts/model-watch-fetch.mts --out
  docs/model-coverage/watch-2026-10-30-fetch/intake.json --state docs/model-coverage/watch-state.json
  --date 2026-10-30`, then `scripts/model-watch-digest.mts` on that intake. The fetch reported six
  new coding models and llama.cpp b12017; the digest's verdicts are in the receipt.

## Limits

- One live day is checked in (`watch-2026-10-30-fetch`). The scheduler is a template that the
  repository does not install, so the daily cadence is a runnable job, not an observed second day.
- The fetched entries are what the public API's newest-first page held in the window: four
  quantizations of one model, one community GGUF, one small experiment and one runtime. Relevance is
  the name/tag filter, not a human's judgement.
- Benchmark numbers are the source's published figures, with the source named; none was re-run here.
  A fetched model whose card has no numeric `model-index` records an empty list, not a guess.
- Sizes marked `download` are repository tree sizes (safetensors shards, or the smallest large GGUF),
  not file listings on this Mac.
- The licence summary is a reading of the licence the source states, not a legal review. A licence the
  source does not state is `unknown`; an id this watch does not classify is `unrecognised`, never
  filled from memory.
- The fit verdict is the shared pre-download estimate, not a load or a speed measurement.

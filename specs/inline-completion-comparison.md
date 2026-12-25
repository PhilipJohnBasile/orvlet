# Preregistered inline-completion model comparison (row 1716)

## Goal

The file editor's AI completions (`specs/inline-tab-completion.md`) can use any local
fill-in-the-middle (FIM) model. Settings → Appearance → File editor → **Compare completion
models** lets the user decide between two or more installed models on their own code, with a test
fixed before any completion is seen: a frozen hole set from the project's last commit, the same
prompt format and greedy decoding for every model, per-length exact match with bootstrap intervals,
and a decision rule registered in advance that cannot be changed once results exist.

The design follows the Wisp project's `scripts/fim_competitive_*.py` and
`config/fim_competitive_eval_v1.json` (Apache-2.0): boundary-aligned holes in four length bins
chosen by a hash order, one harness for every model, greedy decoding, an oracle target-length
budget, a paired repository-cluster bootstrap with a fixed seed and a decision frozen before
results. The code is Orvlet's (TypeScript); the differences are listed below.

## Ownership

```text
Settings (renderer, memory only) ─ IEditorCompletionService (editor-completions channel)
   └─ Local Host: FimComparisonService (packages/services/src/editor-completions/fimComparisonService.ts)
        owns: {app config}/fim-comparisons/<first 32 hex of sha256(project key)>/
              current.json → <contract hash>/{contract.json, holes.jsonl, generations.jsonl, results.json}
```

- Project key: `workspaceIdentity?.trim() || workspacePath`. Local projects only; a remote identity
  is refused. Files are mode 0600 and written atomically. One run per project at a time.
- Pure parts (`packages/shared/src/fim-comparison.ts`): hole materialization, the contract schema,
  the metric, the bootstrap, the decision. The Host does Git, hashing, HTTP and files.

## Models

`listFimComparisonModels` lists every model of the configured providers with the FIM format it
would use (the editor's Automatic rule: Wisp and `qwen…coder` → Qwen, `deepseek…coder` → DeepSeek,
`starcoder` → StarCoder) or why it cannot take part. Only models that the editor would send over
the FIM path qualify: a keyless OpenAI-compatible server on this Mac or the local network, or this
window's Orvlet Engine. Code is therefore never sent to a cloud provider. Registration refuses
models of different formats ("Every model must use the same fill-in-the-middle prompt format").

## Holes (frozen at registration)

- Source: files tracked at `HEAD`, read from Git objects (`git ls-tree -r -l HEAD`,
  `git cat-file blob`) at read trust — the commit, not the working tree. Source extensions only
  (TypeScript, JavaScript, Python, Rust, Java, Kotlin, Go, Swift, C/C++, C#, Ruby, PHP, Scala, Lua,
  shell, Zig, Dart); never files under `node_modules`, `vendor`, `dist`, `build`, `out`, `target`,
  `coverage`, `third_party`; never paths the secret-file guard refuses; no symbolic links, files
  with NUL bytes or over 100,000 characters. At most 1,000 files (the paths with the smallest
  SHA-256, deterministic).
- Bins (code points, as in the Wisp project): about 8 tokens (24–40, target 32), 16 (48–80, 64),
  32 (96–160, 128) and 64 (192–320, 256).
- Per file and bin: a span whose ends are boundaries (a whitespace, punctuation or symbol code
  point on either side), with at least 256 code points before and after, whose length is closest
  to the bin's target; ties by a deterministic hash of the span. The hole id is
  `sha256(contractId NUL path NUL bin NUL start NUL end)`. Each bin keeps the first *N* holes in id
  order (*N* = holes per length, 10–100 in the UI). Prompt context: 2,000 code points before and
  1,000 after the hole.
- The contract records the commit, the hole-set SHA-256 (canonical JSON of the holes, texts
  included), the counts, the models (the first is the baseline), the format, decoding, metric,
  bootstrap and decision. Its SHA-256 (canonical JSON) is the comparison's identity.

## Run (once per contract)

Every model completes every hole through `POST {base}/completions` with
`{ model, prompt: formatFimPrompt(prefix, suffix, format), max_tokens: ceil(chars/2) + 16 (≤ 512),
temperature: 0, top_p: 1, stream: false, stop: the format's FIM tokens }`, a 60 s deadline, no
redirect and no retry, one request at a time. A failed request counts as no match and is counted.
Before running, the hole file is re-hashed against the contract; a changed file is refused. The
generations and their SHA-256 are kept with the results.

## Metric, intervals and decision

- **Oracle-length exact match**: the completion's first *N* code points equal the hole's *N* code
  points and the completion is at least *N* long. (The Wisp project keeps the whole decoded continuation
  including overshoot; an editor shows the suggestion up to where the user stops reading, so Orvlet
  compares at the hole's length.) The four bins weigh equally.
- **Bootstrap**: 2,000 resamples of the files (clusters) with replacement from the registered seed
  (mulberry32), one resample matrix shared by every model and every paired difference;
  percentile 2.5%–97.5% intervals per bin, for the bin average and for each candidate's paired
  difference against the baseline. A resample with no hole in a bin uses the full-sample mean of
  that bin (the Wisp project aborts instead; small projects would otherwise never report).
- **Decision** (registered text): "Adopt the candidate with the highest bin-averaged exact match
  whose paired 95% bootstrap lower bound of the bin-averaged exact-match difference against the
  baseline is above 0; otherwise keep the baseline." The decision never changes a setting; the
  user switches models themselves.
- **Frozen rule**: registering again is refused once the registered comparison has results
  ("Results exist for the registered comparison, so its rule cannot change."). **Start a new
  comparison** registers a new contract and keeps the old folder and its results. A second run of a
  contract with results is refused.

## Interface

The section lists the models (checkboxes; ineligible ones disabled with the reason; the first chosen
is the baseline), **Holes per length** (10/25/50/100), **Register** (shows the commit, hole count,
models, format and the rule hash), **Run** (progress "n of m completions", **Stop**), then the
decision line and a table per model: each bin's exact match with its interval and count, the bin
average with its interval, failed requests.

## Verification

- `packages/services/test/fimComparison.row1716.test.ts`: a real Git repository and a scripted
  loopback FIM server: holes come from the commit, not the working tree, and skip secret files;
  the same holes on every run; one format for every model; the exact prompt, greedy decoding and
  stop tokens on the wire; per-bin scores, intervals and the decision; re-registration refused once
  results exist; a second run refused; a changed hole file refused.
- Real models: `docs/parity-workstreams/receipts/1716-fim-comparison-20261024/`.

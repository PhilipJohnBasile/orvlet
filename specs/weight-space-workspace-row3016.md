# Weight-Space Programming workspace (row 3016)

Status: implemented as **Settings → Models → Weight space**, a full-page workspace with three modes
over one local weight file. Acceptance is the real Electron run in
`docs/parity-workstreams/receipts/w119-20261030/3016/`.

## Why this shape

The article (Takehi, Teoh, Zhang, Khattab, *Sparks of Weight-Space Programming*, 2026-11-02) has
three moves: read weights, fix a failing network with a one-shot weight edit, and improve a model
from a Python notebook with a bounded number of forward passes. The owner's mock shows the same
three as READ / FIX / IMPROVE. Orvlet's page uses one loaded file for all three, so a mode switch
never changes which weights were inspected.

## Ownership

- Protocol, safetensors reader, edit grammar, exact diff and changed fraction:
  `packages/shared/src/weight-space/` (`safetensors.ts`, `edits.ts`, `index.ts`).
- Main: `packages/desktop/src/main/weight-space/` — `weightSpaceLoad.ts` (files, config, samples),
  `weightSpaceEdit.ts` (preview, apply, diff), `weightSpaceNpz.ts` (NumPy zip), `weightSpaceKernel.ts`
  (Python child), `weightSpaceKernelSource.ts` (the kernel), `weightSpaceReceipt.ts` (Ed25519), and
  `weightSpaceIpc.ts`. One channel, `orvlet:weight-space`, through `IPlatformService.weightSpace`.
- Interface: `packages/ui/src/settings/weight-space/` — `WeightSpaceSection.tsx` (file and modes),
  `WeightSpaceRead.tsx`, `WeightSpaceFix.tsx`, `WeightSpaceImprove.tsx`, `WeightSpaceOutcome.tsx`.
- Entry: Settings section id `weightSpace` in the Models group (`settingsPageConfig.ts`,
  `settingsNavigation.ts`, `SettingsPage.tsx`).

## Modes

**READ.** Opens `.safetensors` (F32/F16/BF16/F64/I32/I64/I16/U8) or `.npz` (stored or deflated
`.npy` members, C order). It shows every tensor's name, shape, dtype, a sampled absolute mean, the
first rows/columns and sampled min/max/mean; statistics say `sampled` and cover at most 4,096 values.
The reasoning-trace field saves a Markdown trace under `.orvlet/weight-space/traces/` and signs a
trace receipt that names the file hash. No forward pass runs and no weights change.

**FIX.** The person describes the failure and proposes one or more edits: zero or scale a contiguous
column or row range of a named tensor, with the exact parameter count shown before adding it.
Preview counts the change and shows before/after samples. Apply copies the file, changes only those
elements, writes `.orvlet/weight-space/edits/<stamp>-<name>`, and signs
`.orvlet/weight-space/receipts/<stamp>-fix.json` with the source hash, edited hash, edits, per-tensor
diff, total changed parameters, changed fraction, failure text and (when possible) a base-vs-edited
next-token probe. The source is never modified.

**IMPROVE.** A Python kernel against the loaded weights with a hard forward-pass budget (1–100,
default 4). The kernel exposes `ws.encode`, `ws.decode`, `ws.forward`, `ws.top`, `ws.tensor`,
`ws.edits`, `ws.scale_columns`, `ws.zero_columns`, `ws.scale_rows`, `ws.zero_rows`. Every
`ws.forward` spends one pass; asking for more raises `BudgetExceeded` and the run stops. The counter
is visible before and after the run. Applying the kernel's edits goes through the same copy, diff and
signed-receipt path as FIX, and the receipt records the interpreter, passes used and the kernel output.

The kernel is the local Python 3 that can import numpy (the Training add-on's environment first,
then Homebrew/Anaconda/system paths, overridable with `ORVLET_WEIGHT_SPACE_PYTHON`). It runs with
`-I -B`, a 240-second timeout, a 4 MiB output cap, and a disposable working directory. It does no
network work of its own. The Llama forward is a real numpy implementation of RMSNorm, GQA attention,
RoPE, SwiGLU and the tied LM head; it matched MLX `mlx-lm` logits on Wisp's 110M checkpoint (max
absolute difference 0.108, correlation 0.99995, same top-5 tokens), and the byte-level BPE tokenizer
matched `tokenizers` ids exactly.

**No training.** The page, kernel and receipts contain no optimizer, gradient, loss or dataset loop.

## Receipts

A project-scoped Ed25519 key is created once at `.orvlet/weight-space/receipt-key.json` (mode 0600).
The receipt's canonical JSON (sorted keys) is SHA-256 hashed and signed; the receipt carries the
SPKI public key and a 16-hex key id, so `Verify receipt` (or any Ed25519 verifier) checks it offline.
Receipts contain no chat logs, credentials or personal data — only paths, hashes, counts and the
text the person typed into the failure/trace fields.

## FIX on a policy: episode evaluation and an agent plan (row 3013)

A failing policy is a small `.safetensors` multilayer perceptron (tensors named `W1`, `b1`, `W2`, `b2`, …, tanh
between layers, argmax over the last layer's logits). Its **scene** is a JSON file beside it
(`scene.json`):
`{"kind":"mlp-corridor-1d","layers":[["W1","b1"],["W2","b2"],["W3","b3"]],"actions":["left","stay","right"],"episodes":{"seed":3013,"count":1024,"low":-0.9,"high":-0.6},"maxSteps":40,"target":0,"tolerance":0.05,"step":0.1,"wall":1}`.
The car starts at a drawn `x`, observes `[x]`, takes the argmax action (`left` −step, `stay` 0, `right` +step),
and **succeeds** if it is within `tolerance` of `target` within `maxSteps` steps (the position is clipped to
`±wall`), otherwise **fails** by timeout. The evaluator is plain TypeScript in Main (`weightSpacePolicy.ts`): a deterministic seeded
generator (mulberry32), no tools, no network, no gradient.

- **Evaluate episodes** (FIX, "Episode set" path field): runs the base file over the whole episode set and
  shows `successes / episodes`, and the first failing episode's trajectory as the recorded episode.
- **Agent plan.** The agent (any Orvlet agent chat with a model) is given the raw tensors, the scene and the
  recorded episode and answers once with JSON `{"explanation": "...", "edits": [{"tensor","op","axis","from","to","factor"}]}`.
  **Import agent plan** parses exactly that JSON (strict schema, same `weightEditSchema` grammar, at most 64
  edits); the explanation fills the failure field and the edits fill the proposed-edit list, so the FIX page
  shows the explanation, every exact tensor/column edit and, on Preview, the changed-weight fraction. Nothing is
  applied until the person clicks Apply. A plan that does not parse or names an unknown tensor is refused with
  the reason.
- **Apply** with an episode set also evaluates the edited copy over the same episodes and records in the signed
  receipt `evaluation: {sceneSha256, episodes, baseSuccesses, editedSuccesses}` next to the existing
  changed-weights count, fraction and L2 delta. The source is never modified.
- Acceptance (real app): the page lists the explanation and edits from a real agent's one-shot answer, the
  preview shows the exact changed fraction, and the receipt shows base vs edited successes on the same episode
  set (base fails where the edit succeeds), verified with `Verify receipt`.

## Acceptance

Real Electron run (source app, disposable profile), Wisp's
`philipjohnbasile--wisp-coder-110m/model.safetensors` (BF16, 110 tensors, 100,682,496 parameters):

1. Settings → Weight space opens; READ shows the tensor table and a tensor's rows.
2. FIX loads the same policy/model, accepts a described failure and a column edit, shows the
   preview, applies it, shows the changed fraction and the base-vs-edited probe, and writes a
   signature-verifiable receipt.
3. IMPROVE runs the Python kernel with a visible 2-of-4 forward-pass counter and produces the edit.
4. The run's screenshots and `receipt.json` are copied under the row's receipt directory.

Fixture: `tests/fixtures/weight-space-real-app.row3016.mjs`; unit tests:
`packages/desktop/test/weight-space-row3016.test.ts`.

## Executed (2026-11-02)

- `pnpm exec tsx --test packages/desktop/test/weight-space-row3016.test.ts` — 5/5 passed.
- `lane.sh app w119 -- timeout 1200 node --import tsx tests/fixtures/weight-space-real-app.row3016.mjs` —
  PASSED, 6/6 checks, no page errors. READ: 110 tensors / 100,682,496 parameters. FIX: 49,152
  changed weights, 0.049%, max |Δ| 0.236328, probe 2 passes, receipt verified with key
  `b5a1a9e6756aeed2`. IMPROVE: kernel 2/4 passes, edit applied, receipt verified.
- `pnpm lint` — 0 errors; `pnpm architecture:check` — OK (0 violations, baseline 0);
  `pnpm typecheck` — exit 0; `pnpm check:english` — 39,136 text files, 0 findings.

## Not run

- A policy `.npz` applied in the app (the reader/writer has a unit test; the Electron run uses the
  owner's Llama safetensors).
- A real IMPROVE quality benchmark (the page records the edit and diff, not MATH-500 accuracy).
- Training loops: deliberately out of scope for this row.

## Workspace identity isolation (parity pass 4B)

- `SettingsPage` passes `workspaceIdentity` alongside `workspacePath` (and `isRemoteWorkspace`) into
  `WeightSpaceSection` and onto `WeightSpaceRequest` for project-writing operations (`trace`, `apply`,
  `quantizeKld`).
- Main (`weightSpaceIpc.ts`) refuses local `.orvlet/weight-space/` writes whenever `workspaceIdentity`
  indicates a remote workspace (`remote:*`), never writing to a local path merely because filesystem
  paths match. Local checkpoint `inspect` remains available independently.

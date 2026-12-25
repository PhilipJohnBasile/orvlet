# Studio: the surface for making models (S-1 shell and projects)

Design: `docs/design/workshop-2026-10-31/07-model-studio.md`. Studio replaces the Train tab's card pile as the place to *make*
models; it re-homes the Model Studio work (rows 2806 to 2825) under projects. The Models sheet still manages *running* models.
Local only: nothing is uploaded, no telemetry, nothing runs unless the person starts it.

## Opening it
- A full-page main view `studio` (like the Agents page): sidebar View menu → **Studio**, the command palette (**Open Studio**), and
  the shortcut ⌘⇧S (`openStudio`). The Models sheet and Settings keep their own entries until Studio covers them.

## Projects (S-1)
- A **project** is one model-building effort: name, goal, optional base model, and the jobs and adapters assigned to it. Records live in
  `<data>/training/studio/projects.json` (runtime-validated, atomic writes, owned by Main's training service); the renderer holds no state.
- **Imported** is automatic and stored nowhere: every job and adapter that no project holds. Jobs made before Studio existed are in it
  and stay there until moved. Deleting a project returns its items to Imported; nothing is deleted from disk.
- Requests: `listStudioProjects`, `createStudioProject {name, goal, baseModel?}`, `deleteStudioProject {id}`,
  `assignToStudioProject {projectId | "imported", kind: "job" | "adapter", id}` (an item is in at most one project).
- The page: left rail of projects (Imported first, then by name) and a New project form; a project page shows its goal and tabs
  **Data · Runs · Models · Evals · Registry**, built from the same grouping as the workspace of row 2822 over the project's items.
  A tab appears only when it has content (no empty tabs). Each item shows its state, a **Move to project** control, and its next
  step, which opens Settings → Model library → Train at the card that does it until Studio hosts that step itself (S-2, S-3).

## Outcome entry (S-2)
Studio opens on **Overview** (S-1's project pages are one click away in the rail), the first item of the rail (matching the `Overview` page heading 1:1 without repeating the window bar's `Studio` title) and a compact inline readiness row (hardware chip/memory and Engine readiness). When the Python training add-on is not yet installed, **Overview** leads with **`Ready now`** (`Check or compare models` on a crisp `bg-card border-card-border` surface) so the immediately available workflow takes priority over setup chrome; below it, a single **`Requires Python setup`** section places the inline Python prerequisite notice (with a calm `outline` `Set up Python` action) ahead of a compact expandable summary of the five Python-dependent workflows (listing all five workflow names inside a `border-card-border` container with an `outline` `Preview workflows` trigger that toggles open to reveal the five recessed `bg-surface/70 border-card-border` cards with lock icons, without dominating the initial viewport or repeating setup prompts). When Python is ready, all six recipes show directly in two tiers (`Create & train` and `Transform & evaluate`). Each card opens a three-step guided flow:
- **Make a model better at my task**: three steps with defaults chosen for this Mac.
  1. *Your task*: one sentence (it names the project), a base model (a local MLX or safetensors chat model) and a training data file,
     which is validated at once (format, example count, the first problems). When a Gemma 4 checkpoint is chosen (`e2b`, `e4b`, `12b`,
     `26b-a4b`, `27b`), Step 1 resolves its pure-CPU recipe through `gemma4-studio-recipes.ts` (`routeGemma4TrainerSkill`,
     `planGemma4MoeExpertLora`), displaying the routed recipe (MoE frozen-router 3D expert LoRA, dense frozen-PLE LoRA, vision
     soft-token LoRA, audio bf16 LoRA, base CPT, custom ChatML SFT, reserved-slot tokens, or `ld_alpha=0.1` DPO) and unified-memory
     adequacy, and submitting validated `gemma4Recipe` / `dpoLdAlpha` hyperparameters that Main's `TrainingRunner` verifies fail-closed
     before writing `job.json` or spawning the worker.
  2. *Check it fits*: the hardware plan of row 2808 for a quick LoRA run (predicted peak memory, time, warnings, and whether it fits
     alone and beside the loaded Engine), plus the run-location plan (this Mac, a runner, or an external route). A plan that does not fit is refused with the reason and nothing starts.
  3. *Train*: creates the project (name and goal from step 1, the chosen base model), starts the fine-tune and moves the job into the
     project. Studio then shows that project; while the job runs its header shows progress, and when it completes a **result card**
     shows what was made (the adapter), the held-out loss at the first and the last check, and where it is saved, with **Use it**,
     **Compare**, **Publish** and **Fork**.
- **Make a model smaller or faster** (`StudioRecipeFlow`): choose Quantize (bits and group size, default 4-bit group 64), Prune
  (a safetensors source and a held-out JSONL; one decoder layer is removed and the 1.5× quality floor is measured) or Distil
  (a student, a different teacher, a prompts JSONL and a held-out JSONL; 12 logit iterations by default). The flow shows the
  expected output size and the run-location plan, then starts the run in a new project.
- **Combine models**: choose a locally trained adapter or import an external local PEFT LoRA folder
  (`adapter_config.json` + `adapter_model.safetensors` / `adapters.safetensors`, including high-rank
  rank-96+ super-adapters) or standalone `.gguf` LoRA file directly inside Step 1 (**Import
  adapter…** via native pickers — zero vendor catalogs or hidden downloads). Step 1 displays the
  detected format, rank and alpha (e.g. `PEFT LoRA · r=96 · α=192`), lets the user assign a
  compatible local base model, and imports it into `{dataRoot}/adapters`. When folding a PEFT
  adapter or super-adapter into a quantized local MLX model on Apple Silicon, **Combine models**
  uses Orvlet's bundled native `orvlet-engine lora-merge` (Cholesky-compensated 4-bit affine fold;
  requires NO Python add-on and NO 54 GB dense bf16 base, with `--no-calibration` by default or an
  optional local calibration text file) and produces a ready-to-chat local MLX build in
  `{dataRoot}/models/<name>` with 1-click **Use it** chat handoff and side-by-side comparison in
  **Check or compare models**. Locally trained MLX adapters continue to use `mlx-lm` fuse.
- **Convert a model**: choose a GGUF chat model and 4- or 8-bit MLX output; the flow starts `convertGgufToMlx`.
- **Start from scratch**: choose a UTF-8 corpus, a licence (CC0, MIT, Apache-2.0 or CC-BY-4.0) and the steps; the flow starts a tiny
  `startPretraining` experiment in a new project.
- **Check or compare models**: three steps choose any two models the Compare models page knows, confirm side-by-side or blind arena,
  and open that page with the pair and mode already chosen (S-5). Its own form still creates the comparison.
Each flow ends on the project page, where the shared result card states the recipe's own output (merged, quantized, pruned, converted,
distilled or trained from scratch), the measured plan and where it is saved. A held-out loss that is not better than the first check is
shown as it is; no card claims an improvement it did not measure.

## Evals tied to runs (S-5)
The result card offers **Compare with the base model**. The person chooses a JSONL file of held-out examples (`{prompt, completion}` or
`{messages}`); the resident Orvlet Engine answers up to 40 of them greedily twice over this window's loopback endpoint, once as the
base model and once with the adapter (request-level `lora`, the id from `GET /lora-adapters`). Each answer is scored by token-overlap
F1 against the example's reference answer (the reward of row 2821). The record (`<data>/training/studio/run-evals.json`, validated,
kept per adapter) holds both mean scores, the paired difference in points with its standard error, the verdict and the first
examples side by side. The verdict is *better* only when the adapter is ahead by more than twice the standard error, *worse* when
behind by that much, and *not clearly different* otherwise, so a small file does not claim a win. Requests: `evaluateAgainstBase`
(`adapterId`, `rowsPath`, `count`, `maxTokens`) and `listRunEvals {adapterId?}`. Nothing is uploaded; the Engine must be able to load
the base model, and the adapter must be in the library.

## Direct handoff to chat (`Use it`)
When a completed Studio run produces an adapter or a local chat model, clicking **Use it** on the result card closes the loop
directly into the workspace chat instead of routing to Settings:
- **LoRA / DoRA adapters** (`train`, `distill`, `vlm`, `mtp` with a matching adapter record whose `fineTuneType !== "full"`):
  loads the adapter's base model in the Orvlet Engine with `{ adapter: adapterId }`, ensures an enabled Orvlet Engine provider
  exists with that base model registered and enabled, queues a workspace-scoped composer model handoff
  (`workspaceIdentity?.trim() || workspacePath`), and switches the workspace back to chat. Full fine-tunes cannot be attached
  as LoRA adapters and report that clearly with a fallback action to open Models / Training & lab to fuse.
- **Standalone local models** (`fuse`, `quantize`, `prune`, `gguf`, and any completed output discoverable as a chat model):
  refreshes the Orvlet Engine catalog (`listOrvletEngineModels(true)`), matches the produced chat model by `outputPath` or
  `orvlet/<folder>` id, loads it on the Orvlet Engine, ensures an enabled Orvlet Engine provider has the model registered and
  enabled, queues the workspace-scoped composer model handoff, and returns directly to chat.
- **Ownership & failure semantics**: composer model selection keeps its single owner in the active workspace's `SessionPane` /
  `useDraftConfigControl`; Studio only submits a one-shot handoff request consumed once the model appears in `ModelSelectionView`.
  If the engine is unavailable, the output is not a chat model, or loading/provider setup fails, Studio stays open and shows a
  warning toast with the reason and an **Open Models** fallback action. No hidden retries or background probes occur.

## Runs: controls, recipes and hardware plan (S-3)
Each run in a project's **Runs** tab shows the hardware plan it started with (predicted peak memory and time, from row 2808) beside the memory it
has used so far, and the controls that fit its state, using the same requests as the Train tools: **Pause** (a running fine-tune), **Resume** (a
paused, interrupted, failed or stopped fine-tune: from its last checkpoint), **Stop** (any active job) and **Fork** (an idle run: opens the same
recipe with its model, adapter and quantization prefilled; data files are chosen again because a job keeps the dataset name, not its path).
The Recipes are the run types the flows start: fine-tune (`startTraining`), distil (`startDistillation`), pretrain (`startPretraining`), merge
(`fuse`), prune (`pruneModel`), quantize (`quantizeMlx`) and convert (`convertGgufToMlx`). Every flow shows the run-location plan (`StudioHardwarePlan`) — **This Mac**
with the memory it read, **Runner** with the configured environments, **External** with the configured providers — before it starts; a recipe
that Main can only run locally says so. Each of the three rows tracks `loading`, `ready`, and `error` independently and renders an explicit error message with a **Retry** action on failure instead of staying in loading state or showing zero configured targets. Runner and external runs keep their upload review and approval in the Train tools; the flow links there.
The result card is shared by every recipe and states only what the job recorded (bits and group size, output path, plan, peak memory, or the
fine-tune's held-out loss).

## RL with verifiers (S-7)
The asynchronous RL run accepts an audited verifier as its reward and draws the reward curve; see `specs/model-studio-async-rl-row2821.md`. Studio does not
host that run type yet.

## Later Studio rows
Compare and Arena from any two models are S-5. Each later row updates this spec when it lands.

## Verification
`tests/studio-projects-s1.test.ts` (grouping, Imported, assignment rules, store); real run in Electron:
`tests/fixtures/studio-real-app.s1.mjs` (a real job made before any project exists appears under Imported; a project is created and
the job moved into it; Studio opened from the sidebar and the palette).
`packages/ui/test/studioRecipes.row2953.test.ts` (the six cards, every job kind's recipe, Fork prefill, expected output size); real runs:
`tests/fixtures/studio-real-app.s2.mjs` and `tests/fixtures/studio-recipes-real-app.row2953.mjs` (all six outcome cards, three steps each,
and a real run of fine-tune, quantize, merge, convert, prune, distil and pretrain with their result cards).

## Atomic project reservation & pre-launch validation (parity pass 4B)
- Studio creation flows (`StudioFineTuneFlow`, `StudioRecipeFlow`, `StudioScratchBuilder`) enforce the
  400-character goal limit and duplicate project-name check before launching a worker, create/reserve the
  target project first, and roll back the created project cleanly if launching the worker fails so a
  rejected project never leaves an orphaned running job under Imported.
- `StudioRecipeFlow` / `StudioRecipeStepOne` and Main `TrainingSupervisor` (`startDistillation` /
  `startSequenceDistillation`) validate Distill training and held-out JSONL files independently against
  the completions contract (non-empty `prompt` and `completion` strings in both files).

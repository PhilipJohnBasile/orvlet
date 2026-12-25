import { z } from "zod";

/**
 * Plain-language build plan (row 2823, specs/model-studio-build-plan-row2823.md): a goal in words becomes a
 * pipeline of Orvlet's own operations — data, method, evaluation, success threshold — and every step says
 * whether it is ready now, needs a download, or is unsupported on this Mac. Deterministic rules over the
 * words and the machine's real capabilities; no model call, nothing is started.
 */

export const buildPlanRequestSchema = z.object({ op: z.literal("buildPlan"), goal: z.string().trim().min(3).max(1000) });
export const buildPlanRequestSchemas = [buildPlanRequestSchema] as const;

export type BuildStepStatus = "ready" | "needs-download" | "unsupported";
export type BuildIntent = "improve" | "shrink" | "merge" | "evaluate" | "convert" | "scratch";

export interface BuildCapabilities {
  /** Settings → Train's Python add-on with mlx-lm is installed and passed its probe. */
  readonly trainingReady: boolean;
  readonly engineAvailable: boolean;
  readonly converterAvailable: boolean;
  readonly totalMemoryBytes: number;
  /** Local text models that could be a base (id, bytes on disk). */
  readonly localModels: readonly { readonly id: string; readonly bytes: number }[];
}

export interface BuildStep {
  readonly id: string;
  readonly area: "data" | "method" | "evaluation" | "threshold" | "publish";
  readonly title: string;
  readonly detail: string;
  readonly status: BuildStepStatus;
  /** Why the step is not ready (what to download, what this Mac lacks). */
  readonly reason?: string;
  /** The `data-testid` of the Train card that performs it. */
  readonly anchor?: string;
}

export interface BuildPlan {
  readonly goal: string;
  readonly intent: BuildIntent;
  readonly intentLabel: string;
  readonly summary: string;
  readonly steps: readonly BuildStep[];
  readonly ready: boolean;
}

const RULES: readonly { intent: BuildIntent; label: string; words: RegExp }[] = [
  { intent: "scratch", label: "Start from scratch", words: /\b(from scratch|pre-?train|new model|own model|create a (small )?model|tiny model)\b/iu },
  { intent: "merge", label: "Combine models", words: /\b(merge|combine|blend|mix|soup|interpolat\w*)\b/iu },
  { intent: "shrink", label: "Make a model smaller or faster", words: /\b(smaller|shrink|compress|quantiz\w*|faster|speed up|less memory|fit (in|on)|lighter)\b/iu },
  { intent: "convert", label: "Convert a model", words: /\b(convert|gguf|export|format|core ?ml)\b/iu },
  { intent: "evaluate", label: "Check or compare models", words: /\b(compare|evaluat\w*|benchmark|test|check|score|which is better)\b/iu },
  { intent: "improve", label: "Make a model better at my task", words: /\b(better|improve|teach|train|fine-?tune|learn|answer|write|follow|specialis\w*|tickets?|support|domain|style|tone)\b/iu },
];

/** The first rule whose words appear (more specific outcomes are listed first); improvement is the default. */
export function classifyGoal(goal: string): { intent: BuildIntent; label: string } {
  const rule = RULES.find((item) => item.words.test(goal));
  return rule ? { intent: rule.intent, label: rule.label } : { intent: "improve", label: "Make a model better at my task" };
}

const GIB = 1024 ** 3;

export function planFromGoal(goal: string, capabilities: BuildCapabilities): BuildPlan {
  const { intent, label } = classifyGoal(goal);
  const fits = capabilities.localModels.filter((model) => model.bytes * 2.5 <= capabilities.totalMemoryBytes * 0.8);
  const base = [...fits].sort((a, b) => b.bytes - a.bytes)[0];
  const baseStep = (purpose: string): BuildStep =>
    capabilities.localModels.length === 0
      ? { id: "base", area: "method", title: "Choose a base model", detail: purpose, status: "needs-download", reason: "No local model is installed; download one in Models first.", anchor: "train-new" }
      : base
        ? { id: "base", area: "method", title: `Use ${base.id} as the base`, detail: `${purpose} It is the largest installed model that fits this Mac's memory for training.`, status: "ready", anchor: "train-new" }
        : { id: "base", area: "method", title: "Choose a base model", detail: purpose, status: "unsupported", reason: `Every installed model is too large to train in ${(capabilities.totalMemoryBytes / GIB).toFixed(0)} GiB of memory; download a smaller one.`, anchor: "train-new" };
  const trainer = (title: string, detail: string, anchor: string): BuildStep =>
    capabilities.trainingReady
      ? { id: "train", area: "method", title, detail, status: "ready", anchor }
      : { id: "train", area: "method", title, detail, status: "needs-download", reason: "Training needs the optional Python add-on with mlx-lm (Train → Python add-on).", anchor: "train-addon" };
  const steps: BuildStep[] = [];
  const evalStep = (detail: string): BuildStep => ({ id: "eval", area: "evaluation", title: "Evaluate against the base model", detail, status: capabilities.engineAvailable ? "ready" : "unsupported", ...(capabilities.engineAvailable ? {} : { reason: "The Orvlet Engine is not available in this build." }), anchor: "train-adapter" });

  switch (intent) {
    case "improve":
      steps.push(
        { id: "data", area: "data", title: "Collect examples of the task", detail: "A JSONL file of chat, completion or text examples from your own work, or generate synthetic ones; check token counts before training.", status: "ready", anchor: "train-new" },
        baseStep("Fine-tuning starts from this model."),
        trainer("Fine-tune with LoRA", "A small adapter trained with the held-out split Orvlet reserves; compare against prompting first (elicit-versus-train check).", "train-new"),
        evalStep("Same held-out examples, base versus adapter, side by side."),
        { id: "threshold", area: "threshold", title: "Success threshold", detail: "Keep the adapter only if held-out loss falls by at least 5% against the base and the paired evaluation does not regress.", status: "ready" },
      );
      break;
    case "shrink":
      steps.push(
        baseStep("Quantization starts from this model."),
        capabilities.engineAvailable
          ? { id: "quantize", area: "method", title: "Quantize to 4-bit", detail: "MLX quantization with a recipe chosen for this Mac; mixed precision is available under Edit recipe.", status: "ready", anchor: "train-quantize-mlx" }
          : { id: "quantize", area: "method", title: "Quantize to 4-bit", detail: "MLX quantization.", status: "unsupported", reason: "Quantizing uses the Orvlet Engine, which is not available in this build.", anchor: "train-quantize-mlx" },
        evalStep("Speed and held-out quality of the smaller build against the original."),
        { id: "threshold", area: "threshold", title: "Success threshold", detail: "Accept the build if quality stays within 3% of the original on your held-out set and memory falls.", status: "ready" },
      );
      break;
    case "merge":
      steps.push(
        { id: "data", area: "data", title: "Pick the models or adapters to combine", detail: "Compatible models of one base, or adapters trained on that base.", status: capabilities.localModels.length >= 2 ? "ready" : "needs-download", ...(capabilities.localModels.length >= 2 ? {} : { reason: "Merging needs at least two compatible local models or adapters." }), anchor: "train-adapter" },
        { id: "merge", area: "method", title: "Interpolate and compare", detail: "Sweep the mixing weight, score each point on a held-out set, and keep the best as a new adapter.", status: capabilities.trainingReady ? "ready" : "needs-download", ...(capabilities.trainingReady ? {} : { reason: "Adapter interpolation uses the Python add-on with mlx-lm." }), anchor: "train-soup" },
        evalStep("Merged result against each parent."),
        { id: "threshold", area: "threshold", title: "Success threshold", detail: "Keep the merge only if it beats both parents on the held-out score.", status: "ready" },
      );
      break;
    case "evaluate":
      steps.push(
        { id: "data", area: "data", title: "Choose the held-out examples", detail: "Your own task set, or a standard benchmark file.", status: "ready", anchor: "train-adapter" },
        evalStep("Score each model on the same examples and compare them."),
        { id: "threshold", area: "threshold", title: "Success threshold", detail: "A difference counts only if it exceeds the run-to-run spread on the same data.", status: "ready" },
      );
      break;
    case "convert":
      steps.push(
        { id: "data", area: "data", title: "Choose the model to convert", detail: "A local MLX or GGUF model.", status: capabilities.localModels.length > 0 ? "ready" : "needs-download", ...(capabilities.localModels.length > 0 ? {} : { reason: "No local model is installed." }), anchor: "train-adapter" },
        capabilities.converterAvailable
          ? { id: "convert", area: "method", title: "Convert and verify", detail: "GGUF export or GGUF to MLX conversion, then a load check.", status: "ready", anchor: "train-adapter" }
          : { id: "convert", area: "method", title: "Convert and verify", detail: "GGUF export or GGUF to MLX conversion.", status: "unsupported", reason: "llama.cpp's converter is not shipped in this build.", anchor: "train-adapter" },
        { id: "threshold", area: "threshold", title: "Success threshold", detail: "The converted model loads and answers a fixed prompt like the original.", status: "ready" },
      );
      break;
    case "scratch":
      steps.push(
        { id: "data", area: "data", title: "Gather a text corpus", detail: "Raw text in a folder; pretraining a small model needs a lot more text than fine-tuning.", status: "ready", anchor: "train-pretraining" },
        trainer("Pretrain a small model", "A tiny language model and tokenizer trained on this Mac; larger runs go to a runner you control.", "train-pretraining"),
        { id: "threshold", area: "threshold", title: "Success threshold", detail: "Held-out loss keeps falling; judge it against the corpus' own held-out text, not against large models.", status: "ready" },
      );
      break;
  }
  const ready = steps.every((step) => step.status === "ready");
  const blocked = steps.filter((step) => step.status !== "ready");
  return {
    goal,
    intent,
    intentLabel: label,
    summary: ready ? `${label}: every step can run on this Mac now.` : `${label}: ${blocked.length} step${blocked.length === 1 ? "" : "s"} need${blocked.length === 1 ? "s" : ""} attention (${blocked.map((step) => `${step.title.toLowerCase()} ${step.status === "needs-download" ? "needs a download" : "is unsupported here"}`).join("; ")}).`,
    steps,
    ready,
  };
}

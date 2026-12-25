import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { admitVisionLanguageGrpo, admitVisionLanguageTraining, detectGemma4VariantFromModelId, type VlmAdmission, type VlmModelFacts } from "@orvlet/shared/train-and-export";
import { admitGemma4VisionLoraGate } from "./gemma4TrainingRecipeGate.js";

/**
 * Main's CPU-only pre-spawn check for a vision-language adapter job (row 1557,
 * specs/train-vision-language-adapters-row1557.md, "Product path"): it reads the model folder's
 * config and asset names and the dataset directory's JSONL files and runs the shared pure admission.
 * The worker repeats and extends the checks (image files, symlinks, digests) and stays the authority.
 */
async function readJson(path: string): Promise<Record<string, unknown> | undefined> {
  try {
    const value: unknown = JSON.parse(await readFile(path, "utf8"));
    return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

export async function readVisionLanguageModelFacts(modelPath: string): Promise<VlmModelFacts> {
  const names = new Set(await readdir(modelPath).catch(() => [] as string[]));
  const config = await readJson(join(modelPath, "config.json"));
  const tokenizerConfig = names.has("tokenizer_config.json") ? await readJson(join(modelPath, "tokenizer_config.json")) : undefined;
  const hasChatTemplate = names.has("chat_template.jinja") || names.has("chat_template.json") || Boolean(tokenizerConfig?.chat_template);
  const imageToken = config?.image_token_id ?? config?.image_token_index;
  return {
    modelType: typeof config?.model_type === "string" ? config.model_type : null,
    hasVisionConfig: typeof config?.vision_config === "object" && config.vision_config !== null,
    hasImageToken: typeof imageToken === "number" && Number.isInteger(imageToken),
    presentFiles: [...names],
    hasChatTemplate,
  };
}

async function readRecords(directory: string, name: string): Promise<{ records: unknown[]; problem?: string }> {
  let text: string;
  try {
    text = await readFile(join(directory, name), "utf8");
  } catch {
    return { records: [], problem: `${name} is missing or unreadable.` };
  }
  const records: unknown[] = [];
  for (const [index, line] of text.split("\n").entries()) {
    if (!line.trim()) continue;
    try {
      records.push(JSON.parse(line));
    } catch {
      return { records, problem: `${name} line ${index + 1} is not valid JSON.` };
    }
  }
  return { records };
}

export async function preflightVisionLanguage(
  modelPath: string,
  datasetDirectory: string,
  hyperparameters: unknown,
  gemma4Vision?: { readonly maxSoftTokens: number; readonly imageSoftTokenCount: number; readonly freezeVisionTower?: boolean; readonly trainableParameters?: readonly string[] },
): Promise<VlmAdmission> {
  const [model, train, evalImage, evalText] = await Promise.all([
    readVisionLanguageModelFacts(modelPath),
    readRecords(datasetDirectory, "train.jsonl"),
    readRecords(datasetDirectory, "eval-image.jsonl"),
    readRecords(datasetDirectory, "eval-text.jsonl"),
  ]);
  const admission = admitVisionLanguageTraining({
    model,
    hyperparameters,
    trainRecords: train.records,
    evalImageRecords: evalImage.records,
    evalTextRecords: evalText.records,
  });
  const gemma4Rejections: VlmAdmission["rejections"][number][] = [];
  const isGemma4 = Boolean(detectGemma4VariantFromModelId(modelPath) || model.modelType?.toLowerCase().includes("gemma4"));
  if (isGemma4 || gemma4Vision) {
    const check = admitGemma4VisionLoraGate({
      maxSoftTokens: gemma4Vision?.maxSoftTokens ?? 280,
      imageSoftTokenCount: gemma4Vision?.imageSoftTokenCount ?? 70,
      ...(gemma4Vision?.freezeVisionTower !== undefined ? { freezeVisionTower: gemma4Vision.freezeVisionTower } : { freezeVisionTower: true }),
      ...(gemma4Vision?.trainableParameters ? { trainableParameters: gemma4Vision.trainableParameters } : {}),
      assistantStartIndex: 1,
      padTokenId: 0,
      sequence: [{ id: 255_999, text: "<|image|>" }, { id: 100, text: "ok" }],
    });
    if (!check.ok) {
      gemma4Rejections.push({ code: "invalid-hyperparameters", message: `${check.code}: ${check.reason}` });
    }
  }
  const problems = [train.problem, evalImage.problem, evalText.problem].filter((value): value is string => value !== undefined);
  if (problems.length === 0 && gemma4Rejections.length === 0) return admission;
  const rejections = [
    ...admission.rejections.filter((rejection) => !(problems.length > 0 && rejection.code === "invalid-dataset" && rejection.message.endsWith("has no records."))),
    ...problems.map((message) => ({ code: "invalid-dataset" as const, message })),
    ...gemma4Rejections,
  ];
  return { admitted: false, rejections };
}

/**
 * The same pre-spawn check for a GRPO vision-language job (row 1635, specs/train-vlm-grpo-row-1635.md):
 * `train.jsonl` and `eval.jsonl` image questions with verifiable answers, the GRPO qualification list
 * and bounds. The worker repeats and extends the checks and stays the authority.
 */
export async function preflightVisionLanguageGrpo(
  modelPath: string,
  datasetDirectory: string,
  hyperparameters: unknown,
  rewardScript?: string,
): Promise<VlmAdmission> {
  const [model, train, evaluation] = await Promise.all([
    readVisionLanguageModelFacts(modelPath),
    readRecords(datasetDirectory, "train.jsonl"),
    readRecords(datasetDirectory, "eval.jsonl"),
  ]);
  const admission = admitVisionLanguageGrpo({ model, hyperparameters, trainRecords: train.records, evalRecords: evaluation.records, rewardScript });
  const problems = [train.problem, evaluation.problem].filter((value): value is string => value !== undefined);
  if (problems.length === 0) return admission;
  const rejections = [
    ...admission.rejections.filter((rejection) => !(rejection.code === "invalid-dataset" && rejection.message.endsWith("has no records."))),
    ...problems.map((message) => ({ code: "invalid-dataset" as const, message })),
  ];
  return { admitted: false, rejections };
}

/** One line per rejection, for the error Main shows before any process starts. */
export function describeVisionLanguageRejections(admission: VlmAdmission): string {
  const lines = admission.rejections.slice(0, 8).map((rejection) => `${rejection.code}: ${rejection.message}`);
  const more = admission.rejections.length - lines.length;
  return `Vision-language training was not started. ${lines.join(" ")}${more > 0 ? ` (and ${more} more)` : ""}`;
}

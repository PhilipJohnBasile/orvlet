import { z } from "zod";

/**
 * OpenAI-compatible fine-tuning API (row 2813, specs/model-studio-finetune-api-row2813.md). Pure: management requests,
 * the status mapping and the job-parameter mapping. Main serves `/v1/files` and `/v1/fine_tuning/jobs` on loopback with
 * bearer keys of its own (stored as hashes, shown once); every request becomes an ordinary Orvlet training job.
 */
export const fineTuneApiRequestSchemas = [
  z.strictObject({ op: z.literal("getFineTuneApi") }),
  z.strictObject({ op: z.literal("setFineTuneApi"), enabled: z.boolean() }),
  z.strictObject({ op: z.literal("createFineTuneApiKey"), name: z.string().trim().min(1).max(60) }),
  z.strictObject({ op: z.literal("revokeFineTuneApiKey"), id: z.string().regex(/^ftk_[0-9a-f]{16}$/u) }),
] as const;

export interface FineTuneApiView {
  readonly enabled: boolean;
  /** The loopback base URL while the server runs, for example `http://127.0.0.1:51234/v1`. */
  readonly baseUrl?: string;
  readonly keys: readonly { readonly id: string; readonly name: string; readonly createdAt: number; readonly lastUsedAt?: number }[];
  /** A key just created, shown once. */
  readonly newKey?: string;
}

export type OpenAiFineTuneStatus = "validating_files" | "queued" | "running" | "succeeded" | "failed" | "cancelled";

/** An Orvlet job state as OpenAI's `fine_tuning.job` status. */
export function openAiStatus(state: string): OpenAiFineTuneStatus {
  switch (state) {
    case "queued": return "queued";
    case "running": case "pausing": case "paused": return "running";
    case "completed": return "succeeded";
    case "stopped": return "cancelled";
    default: return "failed";
  }
}

export interface OpenAiHyperparameters { n_epochs?: number | "auto"; batch_size?: number | "auto"; learning_rate_multiplier?: number | "auto" }

/** Iterations, batch size and learning rate for an OpenAI request: epochs over the file's examples, multiplier on 1e-4. */
export function mapOpenAiHyperparameters(hp: OpenAiHyperparameters | undefined, trainExamples: number): { iterations: number; batchSize: number; learningRate: number; epochs: number } {
  const num = (value: unknown, fallback: number) => (typeof value === "number" && Number.isFinite(value) && value > 0 ? value : fallback);
  const batchSize = Math.min(16, Math.max(1, Math.round(num(hp?.batch_size, 4))));
  const epochs = Math.min(20, Math.max(1, Math.round(num(hp?.n_epochs, 3))));
  const learningRate = Math.min(0.0005, Math.max(1e-6, 1e-4 * num(hp?.learning_rate_multiplier, 1)));
  const iterations = Math.min(5000, Math.max(1, Math.ceil((epochs * Math.max(1, trainExamples)) / batchSize)));
  return { iterations, batchSize, learningRate, epochs };
}

/** OpenAI's error body. */
export function openAiError(message: string, type: string, code: string | null = null, param: string | null = null) {
  return { error: { message, type, param, code } };
}

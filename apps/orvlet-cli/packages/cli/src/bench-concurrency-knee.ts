// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// `orvlet bench --concurrency-knee` (row 3283, kneebench parity; specs/roofline-and-concurrency-bench.md):
// sweeps concurrent OpenAI-compatible streams against a user-selected local/LAN endpoint, reports
// TTFT p50/p95, ITL, aggregate tok/s, detected saturation knee, and parallel-slot/KV tuning advice,
// and optionally writes a structured JSON receipt. Never guesses ports or prints secrets.
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { parseConcurrencyLevels, type ConcurrencyKneeReceipt } from "@orvlet/shared/concurrency-knee";
import {
  renderConcurrencyKneeReport,
  runConcurrencyKneeBenchmark,
  writeConcurrencyKneeReceipt,
} from "@orvlet/services/bench/concurrencyKneeRunner";

export const CONCURRENCY_KNEE_USAGE = `Usage:
  orvlet bench --concurrency-knee --url <http://host:port/v1> [--model <model-id>]
                                  [--levels 1,2,4,8] [--prompt-tokens N] [--max-tokens N]
                                  [--key-env ENVVAR] [--output <receipt.json>] [--json]

Sweeps user-selected concurrency levels (default 1,2,4,8) against a local or LAN OpenAI-compatible
server and reports TTFT p50/p95, ITL, aggregate tok/s, detected saturation knee, and parallel-slot/KV
recommendations. Only loopback and private LAN hosts are contacted.
  --url            Required local or LAN OpenAI-compatible base URL (e.g. http://127.0.0.1:8080/v1)
  --model          Model id to request (default: first chat model reported by GET /models)
  --levels         Comma-separated concurrency sweep levels, default 1,2,4,8 (max 32)
  --prompt-tokens  Prompt length in approximate tokens, default 256
  --max-tokens     Output token cap per stream, default 64
  --key-env        Environment variable holding an optional bearer key (never printed or written)
  --output         Path to write the structured JSON receipt
  --json           Print the structured JSON receipt to stdout instead of Markdown
Exit codes: 0 at least one level measured, 1 target could not be measured, 2 usage error.
`;

export interface ConcurrencyKneeCliContext {
  readonly argv: readonly string[];
  readonly stdout: NodeJS.WritableStream;
  readonly stderr: NodeJS.WritableStream;
  readonly env: NodeJS.ProcessEnv;
  readonly cwd: string;
  readonly fetchImpl?: typeof fetch;
}

class ConcurrencyUsageError extends Error {}

function parsePositiveInt(value: string | undefined, fallback: number, flag: string, min: number, max: number): number {
  if (value === undefined) return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
    throw new ConcurrencyUsageError(`${flag} must be a whole number from ${min} to ${max}.`);
  }
  return parsed;
}

function parseConcurrencyKneeArgs(argv: readonly string[]) {
  const { values } = parseArgs({
    args: [...argv],
    options: {
      url: { type: "string" },
      model: { type: "string" },
      levels: { type: "string" },
      "prompt-tokens": { type: "string" },
      "max-tokens": { type: "string" },
      "key-env": { type: "string" },
      output: { type: "string" },
      json: { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
    strict: true,
    allowPositionals: false,
  });
  if (values.help) return { help: true as const };
  const url = values.url?.trim();
  if (!url) throw new ConcurrencyUsageError("--url is required (for example --url http://127.0.0.1:8080/v1).");
  let levels: number[];
  try {
    levels = parseConcurrencyLevels(values.levels);
  } catch (error) {
    throw new ConcurrencyUsageError(error instanceof Error ? error.message : String(error));
  }
  return {
    help: false as const,
    url,
    model: values.model?.trim() || undefined,
    levels,
    promptTokens: parsePositiveInt(values["prompt-tokens"], 256, "--prompt-tokens", 16, 32_768),
    maxTokens: parsePositiveInt(values["max-tokens"], 64, "--max-tokens", 8, 2_048),
    keyEnv: values["key-env"]?.trim() || undefined,
    output: values.output?.trim() || undefined,
    json: values.json === true,
  };
}

export async function runConcurrencyKneeCli(context: ConcurrencyKneeCliContext): Promise<number> {
  let parsed: ReturnType<typeof parseConcurrencyKneeArgs>;
  try {
    parsed = parseConcurrencyKneeArgs(context.argv);
  } catch (error) {
    if (error instanceof ConcurrencyUsageError || (error instanceof Error && "code" in error)) {
      context.stderr.write(`${error.message}\n${CONCURRENCY_KNEE_USAGE}`);
      return 2;
    }
    throw error;
  }

  if (parsed.help) {
    context.stdout.write(CONCURRENCY_KNEE_USAGE);
    return 0;
  }

  const apiKey = parsed.keyEnv ? context.env[parsed.keyEnv]?.trim() : undefined;
  if (parsed.keyEnv && !apiKey) {
    context.stderr.write(`Environment variable "${parsed.keyEnv}" is unset or empty.\n`);
    return 2;
  }

  let receipt: ConcurrencyKneeReceipt;
  try {
    receipt = await runConcurrencyKneeBenchmark({
      baseUrl: parsed.url,
      ...(parsed.model ? { model: parsed.model } : {}),
      levels: parsed.levels,
      promptTokens: parsed.promptTokens,
      maxTokens: parsed.maxTokens,
      ...(apiKey ? { apiKey } : {}),
      ...(context.fetchImpl ? { fetchImpl: context.fetchImpl } : {}),
      onProgress: (message) => context.stderr.write(`${message}\n`),
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const isUsage =
      message.includes("Invalid endpoint URL") ||
      message.includes("local or LAN servers only") ||
      message.includes("Endpoint URL must");
    context.stderr.write(`${message}\n`);
    return isUsage ? 2 : 1;
  }

  if (parsed.output) {
    const outputPath = resolve(context.cwd, parsed.output);
    await writeConcurrencyKneeReceipt(outputPath, receipt);
    context.stderr.write(`Wrote JSON receipt to ${outputPath}\n`);
  }

  context.stdout.write(
    parsed.json ? `${JSON.stringify(receipt, null, 2)}\n` : renderConcurrencyKneeReport(receipt),
  );

  const anyMeasured = receipt.levels.some((level) => level.completedStreams > 0);
  if (!anyMeasured) {
    context.stderr.write("No concurrency level completed successfully.\n");
    return 1;
  }
  return 0;
}

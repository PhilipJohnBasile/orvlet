// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// `orvlet bench compare` (ledger row 2128, specs/flint-model-library.md, "Benchmark compare"): runs the
// same pinned prompt on every local engine found on this Mac and writes a Markdown report with
// prefill, decode and peak memory. A light command: it only talks to loopback OpenAI-compatible
// servers the user already runs, writes only the report file the user names, and never starts,
// stops or installs an engine. An engine that needs a key is measured only when the user names an
// environment variable that holds it; the key is never printed, logged or written to the report.
import { writeFile } from "node:fs/promises";
import { arch, cpus, platform, release, totalmem } from "node:os";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { appBenchPrompt, appBenchPromptSHA256 } from "./engine-daemon/app-bench.js";
import {
  BENCH_ENGINE_CANDIDATES,
  compareEngines,
  type BenchEngineCandidate,
  type BenchEngineResult,
  type BenchOptions,
  type BenchRun,
} from "./bench-run.js";
import { runConcurrencyKneeCli } from "./bench-concurrency-knee.js";
import { runBenchRepoCli } from "./bench-repo-command.js";

export { BENCH_ENGINE_CANDIDATES, compareEngines, measureOnce, sampleProcessTree } from "./bench-run.js";
export type { BenchEngineCandidate, BenchEngineResult, BenchOptions, BenchRun, MemorySampler } from "./bench-run.js";
export { CONCURRENCY_KNEE_USAGE, runConcurrencyKneeCli } from "./bench-concurrency-knee.js";
export { BENCH_REPO_USAGE, runBenchRepoCli, type BenchRepoAttemptRecord } from "./bench-repo-command.js";

const USAGE = `Usage:
  orvlet bench compare [--prompt-tokens N] [--max-tokens N] [--runs N] [--output <report.md>] [--json]
                       [--engine <name>=<http://127.0.0.1:PORT/v1>]... [--model <name>=<model id>]...
                       [--key <name>=<ENVVAR>]...
  orvlet bench --concurrency-knee --url <http://host:port/v1> [--model <id>] [--levels 1,2,4,8]
                                  [--prompt-tokens N] [--max-tokens N] [--key-env <ENVVAR>]
                                  [--output <receipt.json>] [--json]
  orvlet bench repo --manifest <path> [--preset <structured-tools|minimal-shell|patch-centric>]
                    [--model <id>]... [--protected-path <relpath>]... [--attempts-file <path>]
                    [--output <path>] [--dry-run] [--json] [--cwd <dir>]
Runs the same prompt on every local engine found on this Mac (Ollama, LM Studio, llama.cpp / MLX LM,
vLLM-style servers, Osaurus, mlx-serve, rec) and reports prefill, decode and peak memory, or runs a
multi-stream concurrency-knee load sweep against a user-selected local/LAN OpenAI-compatible server.
  --prompt-tokens  prompt size, default 1024      --max-tokens  tokens to generate, default 256
  --runs           measured runs per engine, default 3 (one warm-up run is discarded)
  --engine         add a loopback server the default ports do not cover
  --model          the model to run on an engine (default: the first chat model it lists)
  --key            read an engine's bearer key from the named environment variable (never from the command line)
Only local/LAN servers are contacted. Nothing is started, stopped or installed, and keys are never printed.
Exit codes: 0 at least one engine measured, 1 none measured, 2 usage.
`;

export interface BenchCommandContext {
  readonly argv: readonly string[];
  readonly stdout: NodeJS.WritableStream;
  readonly stderr: NodeJS.WritableStream;
  readonly env: NodeJS.ProcessEnv;
  readonly cwd: string;
  readonly fetchImpl?: typeof fetch;
  readonly memorySampler?: BenchOptions["memorySampler"];
  /** Replaces the default-port candidates (tests); `--engine` additions still apply. */
  readonly candidates?: readonly BenchEngineCandidate[];
}

function isLoopback(url: URL): boolean {
  return ["127.0.0.1", "localhost", "[::1]", "::1"].includes(url.hostname) || url.hostname.endsWith(".localhost");
}

function pairs(values: readonly string[] | undefined, flag: string): Map<string, string> {
  const result = new Map<string, string>();
  for (const value of values ?? []) {
    const at = value.indexOf("=");
    if (at <= 0 || at === value.length - 1) throw new UsageError(`${flag} takes name=value, not "${value}".`);
    result.set(value.slice(0, at), value.slice(at + 1));
  }
  return result;
}

class UsageError extends Error {}

function positive(value: string | undefined, fallback: number, flag: string, max: number): number {
  if (value === undefined) return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > max) throw new UsageError(`${flag} must be a whole number from 1 to ${max}.`);
  return parsed;
}

export async function runBenchCommand(context: BenchCommandContext): Promise<number> {
  const [subcommand, ...rest] = context.argv;
  if (subcommand === undefined || subcommand === "--help" || subcommand === "-h") {
    context.stdout.write(USAGE);
    return subcommand === undefined ? 2 : 0;
  }
  if (subcommand === "--concurrency-knee" || subcommand === "concurrency-knee") {
    return runConcurrencyKneeCli({
      argv: rest,
      stdout: context.stdout,
      stderr: context.stderr,
      env: context.env,
      cwd: context.cwd,
      ...(context.fetchImpl ? { fetchImpl: context.fetchImpl } : {}),
    });
  }
  if (subcommand === "repo") {
    return runBenchRepoCli({
      argv: rest,
      stdout: context.stdout,
      stderr: context.stderr,
      cwd: context.cwd,
    });
  }
  if (subcommand !== "compare") {
    context.stderr.write(`Unknown bench command "${subcommand}".\n${USAGE}`);
    return 2;
  }
  let parsed: ReturnType<typeof parseBenchArguments>;
  try {
    parsed = parseBenchArguments(rest);
  } catch (error) {
    if (error instanceof UsageError || (error instanceof Error && "code" in error)) {
      context.stderr.write(`${error.message}\n${USAGE}`);
      return 2;
    }
    throw error;
  }
  const options: BenchOptions = {
    promptTokens: parsed.promptTokens,
    maxTokens: parsed.maxTokens,
    runs: parsed.runs,
    models: parsed.models,
    keyVariables: parsed.keyVariables,
    env: context.env,
    ...(context.fetchImpl ? { fetchImpl: context.fetchImpl } : {}),
    ...(context.memorySampler ? { memorySampler: context.memorySampler } : {}),
  };
  const results = await compareEngines([...(context.candidates ?? BENCH_ENGINE_CANDIDATES), ...parsed.extra], options, (line) => context.stderr.write(`${line}\n`));
  const report = renderBenchReport(results, options, new Date());
  if (parsed.output) {
    await writeFile(resolve(context.cwd, parsed.output), parsed.json ? `${JSON.stringify(reportJson(results, options), null, 2)}\n` : report);
    context.stdout.write(`Wrote ${resolve(context.cwd, parsed.output)}\n`);
  } else {
    context.stdout.write(parsed.json ? `${JSON.stringify(reportJson(results, options), null, 2)}\n` : report);
  }
  const measured = results.filter((result) => result.status === "measured").length;
  if (measured === 0) context.stderr.write("No local engine was measured. Start one (for example ollama serve, llama-server or rec serve) and run this again.\n");
  return measured > 0 ? 0 : 1;
}

function parseBenchArguments(argv: readonly string[]) {
  const { values } = parseArgs({
    args: [...argv],
    options: {
      "prompt-tokens": { type: "string" },
      "max-tokens": { type: "string" },
      runs: { type: "string" },
      output: { type: "string" },
      json: { type: "boolean" },
      engine: { type: "string", multiple: true },
      model: { type: "string", multiple: true },
      key: { type: "string", multiple: true },
    },
    strict: true,
    allowPositionals: false,
  });
  const extra: BenchEngineCandidate[] = [];
  for (const [name, url] of pairs(values.engine, "--engine")) {
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(url);
    } catch {
      throw new UsageError(`--engine ${name}: "${url}" is not a URL.`);
    }
    if (!isLoopback(parsedUrl)) throw new UsageError(`--engine ${name}: only loopback servers (127.0.0.1, localhost) are measured.`);
    extra.push({ id: name, name, baseUrl: url.replace(/\/+$/u, "") });
  }
  return {
    promptTokens: positive(values["prompt-tokens"], 1024, "--prompt-tokens", 131_072),
    maxTokens: positive(values["max-tokens"], 256, "--max-tokens", 8192),
    runs: positive(values.runs, 3, "--runs", 20),
    output: values.output,
    json: values.json === true,
    extra,
    models: pairs(values.model, "--model"),
    keyVariables: pairs(values.key, "--key"),
  };
}


function median(values: readonly (number | null)[]): number | null {
  const sorted = values.filter((value): value is number => value !== null).sort((a, b) => a - b);
  if (sorted.length === 0) return null;
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
}

const fixed = (value: number | null, digits = 1) => (value === null ? "n/a" : value.toFixed(digits));
const gib = (value: number | null) => (value === null ? "n/a" : `${(value / 1024 ** 3).toFixed(2)} GiB`);

interface EngineSummary {
  readonly prefillTokensPerSecond: number | null;
  readonly decodeTokensPerSecond: number | null;
  readonly firstTextMs: number | null;
  readonly peakMemoryBytes: number | null;
  readonly promptTokens: number | null;
  readonly outputTokens: number | null;
  readonly estimated: boolean;
}

function summarize(runs: readonly BenchRun[]): EngineSummary {
  return {
    prefillTokensPerSecond: median(runs.map((entry) => entry.prefillTokensPerSecond)),
    decodeTokensPerSecond: median(runs.map((entry) => entry.decodeTokensPerSecond)),
    firstTextMs: median(runs.map((entry) => entry.firstTextMs)),
    peakMemoryBytes: runs.map((entry) => entry.peakMemoryBytes).filter((value): value is number => value !== null).reduce<number | null>((max, value) => (max === null ? value : Math.max(max, value)), null),
    promptTokens: median(runs.map((entry) => entry.promptTokens)),
    outputTokens: median(runs.map((entry) => entry.outputTokens)),
    estimated: runs.some((entry) => entry.estimated),
  };
}

function reportJson(results: readonly BenchEngineResult[], options: BenchOptions) {
  return {
    object: "orvlet.benchCompare",
    promptTokens: options.promptTokens,
    maxTokens: options.maxTokens,
    runs: options.runs,
    engines: results.map((result) => ({
      id: result.candidate.id,
      name: result.candidate.name,
      baseUrl: result.candidate.baseUrl,
      model: result.model,
      status: result.status,
      ...(result.detail ? { detail: result.detail } : {}),
      ...(result.status === "measured" ? { summary: summarize(result.runs), runs: result.runs } : {}),
    })),
  };
}

/** The Markdown report. Pure; it never includes a key. */
export function renderBenchReport(results: readonly BenchEngineResult[], options: BenchOptions, at: Date): string {
  const sample = appBenchPrompt(options.promptTokens, "report");
  const pin = appBenchPromptSHA256([{ role: "user", content: sample }]);
  const lines = [
    "# Orvlet engine comparison",
    "",
    `Measured ${at.toISOString()} on ${platform()} ${release()} ${arch()}, ${cpus()[0]?.model ?? "unknown CPU"}, ${gib(totalmem())} memory.`,
    "",
    `Every engine received the same workload shape: a streamed chat turn of about ${options.promptTokens} prompt tokens (a fresh nonce each run, so no cached prefix is reused), temperature 0, at most ${options.maxTokens} new tokens, ${options.runs} measured runs after one discarded warm-up. Prompt text pin (nonce "report"): \`${pin.slice(0, 16)}\`.`,
    "",
    "| Engine | Model | Prefill tok/s | Decode tok/s | First text ms | Peak memory | Prompt / output tokens |",
    "| --- | --- | ---: | ---: | ---: | ---: | ---: |",
  ];
  for (const result of results.filter((entry) => entry.status === "measured")) {
    const summary = summarize(result.runs);
    lines.push(
      `| ${result.candidate.name} (${new URL(result.candidate.baseUrl).host}) | ${result.model} | ${fixed(summary.prefillTokensPerSecond)} | ${fixed(summary.decodeTokensPerSecond)} | ${fixed(summary.firstTextMs, 0)} | ${gib(summary.peakMemoryBytes)} | ${fixed(summary.promptTokens, 0)} / ${fixed(summary.outputTokens, 0)}${summary.estimated ? " (estimated)" : ""} |`,
    );
  }
  if (!results.some((entry) => entry.status === "measured")) lines.push("| none measured | | | | | | |");
  lines.push(
    "",
    "Prefill is prompt tokens divided by the time to the first streamed text. Decode is the new tokens after the first, divided by the time from the first to the last streamed text. Values are medians over the measured runs. Peak memory is the largest resident size of the process serving the port and everything it started, sampled every 500 ms; it can undercount memory the GPU holds outside the process's resident pages. Token counts come from each engine's reported usage; \"(estimated)\" means the engine reported none and characters / 4 was used.",
  );
  const others = results.filter((entry) => entry.status !== "measured");
  if (others.length > 0) {
    lines.push("", "## Not measured", "");
    for (const result of others) lines.push(`- ${result.candidate.name} (${result.candidate.baseUrl}): ${result.detail ?? result.status}`);
  }
  lines.push("");
  return lines.join("\n");
}

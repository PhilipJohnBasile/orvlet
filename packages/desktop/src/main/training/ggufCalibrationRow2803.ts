/**
 * GGUF calibration (specs/orvlet-engine-imatrix-quantization-row-2805.md, rows 2803 and 2805): gather a project's own agent
 * traces into the engine's trace format, measure quantization presets against the reference model with KL divergence and a
 * next-token task score, and rank per-tensor bit choices from the trace importance matrix. Everything runs on this Mac with
 * files the person chooses; nothing is uploaded and receipts carry counts, never conversation text.
 */
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { genericCalibrationText, splitCalibrationText, splitTraceFile } from "./agentTraceGatherRow2803.js";
import {
  GGUF_PRESET_BLOCK_TYPE,
  type GgufCalibrationPreset,
  type GgufCalibrationRanking,
  type GgufCalibrationReport,
  type GgufCalibrationRow,
  type GgufCalibrationSource,
  type GgufTensorTypeOverride,
} from "@orvlet/shared/train-and-export";

export interface EngineRun {
  readonly stdout: string;
  readonly milliseconds: number;
}

export interface CalibrationDeps {
  readonly engine: string;
  readonly workRoot: string;
  readonly now: () => number;
  /** Runs one engine command to completion and returns its last stdout line (the JSON receipt). */
  runEngine(args: readonly string[], timeoutMs?: number): Promise<EngineRun>;
}

function spawnEngine(engine: string, args: readonly string[], timeoutMs: number): Promise<EngineRun> {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const child = spawn(engine, [...args], { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => { stdout = `${stdout}${chunk.toString("utf8")}`.slice(-1 << 22); });
    child.stderr.on("data", (chunk: Buffer) => { stderr = `${stderr}${chunk.toString("utf8")}`.slice(-4000); });
    const timer = setTimeout(() => child.kill("SIGTERM"), timeoutMs);
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(new Error(`The Orvlet Engine could not be started: ${error.message}`));
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code !== 0) {
        const reason = stderr.trim().split("\n").slice(-2).join(" ").slice(0, 400) || `exit ${code ?? "signal"}`;
        reject(new Error(`The Orvlet Engine refused the calibration step: ${reason}`));
        return;
      }
      const last = stdout.trim().split("\n").filter(Boolean).at(-1) ?? "{}";
      try {
        JSON.parse(last);
      } catch {
        reject(new Error("The Orvlet Engine returned no calibration receipt."));
        return;
      }
      resolve({ stdout: last, milliseconds: Date.now() - started });
    });
  });
}

export function calibrationDeps(engine: string, workRoot: string, now: () => number): CalibrationDeps {
  return { engine, workRoot, now, runEngine: (args, timeoutMs = 30 * 60_000) => spawnEngine(engine, args, timeoutMs) };
}

interface QuantizeReceipt {
  outputBytes?: number;
  tensorTypes?: string[];
  milliseconds?: number;
}
interface CompareReceipt {
  milliseconds?: number;
  kl?: number;
  candidateTaskScore?: number;
  referenceTaskScore?: number;
  candidatePerplexity?: number;
  referencePerplexity?: number;
  top1Agreement?: number;
  chunks?: number;
}
interface RankReceipt {
  baseType?: string;
  upgradeType?: string;
  sourceBytes?: number;
  baseBytes?: number;
  selectedBytes?: number;
  selectedCount?: number;
  budgetPercent?: number;
  tensors?: { name: string; rank: number; bytesBase: number; bytesUpgrade: number; errorBase: number; errorUpgrade: number; gainPerByte: number; importance: number; type: string; pattern: string; selected: boolean }[];
}

function receipt<T>(run: EngineRun): T {
  return JSON.parse(run.stdout) as T;
}

/**
 * Measures each requested preset under every applicable calibration on held-out text: no matrix, the generic corpus (for
 * traces), the chosen calibration and, when asked, the trace matrix plus ranked per-tensor overrides. Returns a report whose
 * rows carry the measured file size, KL divergence from the reference model and both next-token task scores.
 */
export async function measureGgufCalibration(
  deps: CalibrationDeps,
  input: {
    modelId: string;
    modelPath: string;
    calibration: GgufCalibrationSource;
    presets: readonly GgufCalibrationPreset[];
    rank?: boolean;
    budgetPercent?: number;
    overrides?: readonly GgufTensorTypeOverride[];
    context?: number;
  },
): Promise<GgufCalibrationReport> {
  const started = deps.now();
  const context = input.context ?? 512;
  const budgetPercent = input.budgetPercent ?? 5;
  const directory = join(deps.workRoot, `measure-${randomUUID()}`);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const sourceBytes = (await stat(input.modelPath)).size;
  const rows: GgufCalibrationRow[] = [];
  const rankings: GgufCalibrationRanking[] = [];

  // The held-out text is never used to build a matrix, whichever calibration the person chose.
  let heldOutArgs: string[];
  let generalMatrix: string | undefined;
  let traceMatrix: string | undefined;
  let calibrationInfo: GgufCalibrationReport["calibration"];
  if (input.calibration.kind === "traces") {
    const split = await splitTraceFile(input.calibration.path, join(directory, "calibration.jsonl"), join(directory, "heldout.jsonl"));
    if (split.conversations === 0 || split.heldOut === 0) throw new Error("The trace file needs at least two usable conversations.");
    const genericPath = join(directory, "generic.txt");
    await writeFile(genericPath, genericCalibrationText(), { mode: 0o600 });
    calibrationInfo = { kind: "traces", conversations: split.conversations, heldOut: split.heldOut, characters: split.characters, genericCharacters: genericCalibrationText().length };
    generalMatrix = join(directory, "generic.imatrix.gguf");
    await deps.runEngine(["imatrix", "--model", input.modelPath, "--text", genericPath, "--output", generalMatrix, "--context", String(context), "--chunks", "12"]);
    traceMatrix = join(directory, "traces.imatrix.gguf");
    await deps.runEngine(["imatrix", "--model", input.modelPath, "--traces", join(directory, "calibration.jsonl"), "--output", traceMatrix, "--context", String(context), "--chunks", "12"]);
    heldOutArgs = ["--traces", join(directory, "heldout.jsonl")];
  } else if (input.calibration.kind === "text") {
    const text = await readFile(input.calibration.path, "utf8");
    if (text.trim().length < 32_000) throw new Error("The calibration text needs at least 32,000 characters so its last quarter can be held out.");
    const parts = splitCalibrationText(text);
    const calibrationPath = join(directory, "calibration.txt");
    const heldOutPath = join(directory, "heldout.txt");
    await writeFile(calibrationPath, parts.calibration, { mode: 0o600 });
    await writeFile(heldOutPath, parts.heldOut, { mode: 0o600 });
    calibrationInfo = { kind: "text", characters: parts.calibration.length };
    generalMatrix = join(directory, "calibration.imatrix.gguf");
    await deps.runEngine(["imatrix", "--model", input.modelPath, "--text", calibrationPath, "--output", generalMatrix, "--context", String(context), "--chunks", "12"]);
    heldOutArgs = ["--text", heldOutPath];
  } else {
    const genericPath = join(directory, "heldout.txt");
    await writeFile(genericPath, genericCalibrationText(), { mode: 0o600 });
    calibrationInfo = { kind: "none" };
    heldOutArgs = ["--text", genericPath];
  }
  const overrideArguments = (overrides: readonly GgufTensorTypeOverride[]) => overrides.flatMap((override) => ["--tensor-type", `${override.pattern}=${override.type}`]);
  const measure = async (preset: GgufCalibrationPreset, calibration: GgufCalibrationRow["calibration"], imatrix: string | undefined, overrides: readonly GgufTensorTypeOverride[]) => {
    const output = join(directory, `${preset}-${calibration}.gguf`);
    // The candidate file is one measurement's evidence; its numbers are in the report and it would cost gigabytes to keep,
    // so it is removed whether the comparison succeeds or fails.
    const [quantized, compared, bytes] = await (async (): Promise<[QuantizeReceipt, CompareReceipt, number]> => {
      try {
        const quantizedRun = receipt<QuantizeReceipt>(await deps.runEngine([
          "quantize", "--input", input.modelPath, "--output", output, "--type", preset.toLowerCase(), "--allow-requantize",
          ...(imatrix ? ["--imatrix", imatrix] : []),
          ...overrideArguments(overrides),
        ]));
        const outputBytes = quantizedRun.outputBytes ?? (await stat(output)).size;
        const comparedRun = receipt<CompareReceipt>(await deps.runEngine([
          "compare", "--reference", input.modelPath, "--candidate", output, ...heldOutArgs, "--context", String(context), "--chunks", "8",
        ]));
        return [quantizedRun, comparedRun, outputBytes];
      } finally {
        await rm(output, { force: true });
      }
    })();
    return {
      preset,
      calibration,
      bytes,
      ratio: bytes / sourceBytes,
      kl: compared.kl ?? 0,
      taskScore: compared.candidateTaskScore ?? 0,
      referenceTaskScore: compared.referenceTaskScore ?? 0,
      perplexity: compared.candidatePerplexity ?? 0,
      referencePerplexity: compared.referencePerplexity ?? 0,
      top1Agreement: compared.top1Agreement ?? 0,
      tensorTypes: quantized.tensorTypes ?? [],
      milliseconds: (quantized.milliseconds ?? 0) + (compared.milliseconds ?? 0),
    } satisfies GgufCalibrationRow;
  };

  {
    for (const preset of input.presets) {
      rows.push(await measure(preset, "none", undefined, []));
      if (generalMatrix) rows.push(await measure(preset, input.calibration.kind === "traces" ? "generic" : "calibration", generalMatrix, []));
      if (traceMatrix) {
        rows.push(await measure(preset, "traces", traceMatrix, []));
        if (input.rank) {
          const rankingPath = join(directory, `${preset}-ranking.json`);
          const ranked = receipt<RankReceipt>(await deps.runEngine([
            "tensor-ranks", "--model", input.modelPath, "--imatrix", traceMatrix, "--output", rankingPath,
            "--base-type", GGUF_PRESET_BLOCK_TYPE[preset], "--upgrade-type", "q6_k", "--budget-percent", String(budgetPercent),
          ]));
          const ranking: GgufCalibrationRanking = {
            baseType: ranked.baseType ?? GGUF_PRESET_BLOCK_TYPE[preset],
            upgradeType: ranked.upgradeType ?? "q6_k",
            baseBytes: ranked.baseBytes ?? 0,
            sourceBytes: ranked.sourceBytes ?? sourceBytes,
            selectedBytes: ranked.selectedBytes ?? 0,
            selectedCount: ranked.selectedCount ?? 0,
            budgetPercent: ranked.budgetPercent ?? budgetPercent,
            tensors: (ranked.tensors ?? []).map((tensor) => ({ ...tensor })),
          };
          rankings.push(ranking);
          const rankedOverrides: GgufTensorTypeOverride[] = ranking.tensors
            .filter((tensor) => tensor.selected)
            .map((tensor) => ({ pattern: tensor.pattern, type: tensor.type as GgufTensorTypeOverride["type"] }));
          rows.push(await measure(preset, "ranked", traceMatrix, [...rankedOverrides, ...(input.overrides ?? [])]));
        }
      }
    }
  }
  const report: GgufCalibrationReport = {
    modelId: input.modelId,
    context,
    sourceBytes,
    calibration: calibrationInfo,
    rows,
    rankings,
    reportPath: join(directory, "report.json"),
    milliseconds: deps.now() - started,
  };
  await writeFile(report.reportPath!, `${JSON.stringify(report, null, 2)}\n`, { mode: 0o600 });
  return report;
}

/** Row 2803: the trace gatherer lives in its own module; keep the calibration entry re-exporting it. */
export { gatherProjectTraces } from "./agentTraceGatherRow2803.js";

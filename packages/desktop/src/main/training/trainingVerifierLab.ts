// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
/**
 * Main's side of the verifier lab (rows 2796, 2797, 2798; specs/verifier-lab-surface.md). A verifier is a command that reads one
 * JSON sample on stdin and exits 0 for pass. Every call is a one-shot subprocess without a shell, with a timeout, a minimal
 * environment (no credentials, proxies or tokens) and outbound network denied by the operating system where it can be
 * (macOS sandbox-exec). Banding runs only for a verifier whose stored audit is usable and still current.
 */
import { createHash, randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import type { OrvletEngineModel } from "@orvlet/shared/orvlet-engine";
import {
  auditVerifier,
  bandSamples,
  fitCompositeVerifier,
  parseBandRows,
  parseGoldJsonl,
  quoteCommandLine,
  requireAuditedVerifier,
  selectBand,
  storedAuditSchema,
  validateThresholds,
  bandedDatasetSchema,
  type BandedDataset,
  type GoldSample,
  type StoredAudit,
  type VerifierCommand,
  type VerifierLabRequest,
  type VerifierLabResult,
} from "@orvlet/shared/train-and-export";
import { z } from "zod";
import { trainingChildEnvironment, type StartTrainingProcess } from "./trainingProcess.js";

export interface VerifierLabDeps {
  readonly startProcess: StartTrainingProcess;
  /** The training worker script; the banding scorer sits beside it. */
  readonly workerScript: string;
  readonly env: NodeJS.ProcessEnv;
  /** `{trainingRoot}/verifier-lab` */
  readonly root: string;
  readonly now: () => number;
}

const SANDBOX_EXEC = "/usr/bin/sandbox-exec";
const NO_NETWORK = "(version 1)(allow default)(deny network*)";
const SAMPLE_TIMEOUT_MS = 10_000;
const MAX_FILE_BYTES = 8 * 1024 * 1024;
const PARALLEL = 6;

const sha = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");

let networkProbe: Promise<boolean> | undefined;
/** True when verifier commands can run with network access denied by the OS. Probed once per process. */
export function networkDenial(deps: VerifierLabDeps): Promise<boolean> {
  networkProbe ??= (async () => {
    if (process.platform !== "darwin" || !existsSync(SANDBOX_EXEC)) return false;
    const child = deps.startProcess({ command: SANDBOX_EXEC, args: ["-p", NO_NETWORK, "/usr/bin/true"], env: { PATH: "/usr/bin:/bin" } });
    return (await child.exited).code === 0;
  })();
  return networkProbe;
}

/** Program and arguments to spawn, wrapped by the network-denying sandbox when available. */
export function launchArguments(argv: readonly string[], denied: boolean): { command: string; args: string[] } {
  return denied ? { command: SANDBOX_EXEC, args: ["-p", NO_NETWORK, ...argv] } : { command: argv[0]!, args: argv.slice(1) };
}

/** The environment a verifier sees: no inherited variables, a private home and temporary directory. */
export const verifierEnvironment = (scratch: string): NodeJS.ProcessEnv => ({ PATH: "/usr/bin:/bin:/usr/sbin:/sbin", LANG: "en_US.UTF-8", HOME: scratch, TMPDIR: scratch, PYTHONDONTWRITEBYTECODE: "1", PYTHONNOUSERSITE: "1" });

async function readLimited(path: string, label: string): Promise<string> {
  const info = await stat(path).catch(() => null);
  if (!info?.isFile()) throw new Error(`${label} ${path} does not exist or is not a file.`);
  if (info.size > MAX_FILE_BYTES) throw new Error(`${label} is larger than ${MAX_FILE_BYTES / 1024 / 1024} MB.`);
  return readFile(path, "utf8");
}

/** Hash of the command text, the small files its arguments name (the script) and the gold set text. */
export async function verifierFingerprint(command: readonly string[], goldText: string): Promise<string> {
  const hash = createHash("sha256").update(JSON.stringify(command)).update("\0").update(goldText);
  for (const token of command) {
    if (!token.startsWith("/")) continue;
    const info = await stat(token).catch(() => null);
    if (info?.isFile() && info.size <= 2 * 1024 * 1024) hash.update("\0").update(await readFile(token));
  }
  return hash.digest("hex");
}

/** A verifier function over a command: pass on exit 0, fail on any other exit, throws on timeout or spawn failure (an error). */
function commandVerifier(deps: VerifierLabDeps, command: VerifierCommand, scratch: string, denied: boolean, limiter: { active: number; waiters: (() => void)[] }) {
  const launch = launchArguments(command, denied);
  return async (sample: unknown): Promise<boolean> => {
    while (limiter.active >= PARALLEL) await new Promise<void>((resolve) => limiter.waiters.push(resolve));
    limiter.active++;
    try {
      const child = deps.startProcess({ command: launch.command, args: launch.args, cwd: scratch, env: verifierEnvironment(scratch) });
      child.send(JSON.stringify(sample));
      void child.stop({ graceMs: SAMPLE_TIMEOUT_MS, killMs: 1000 });
      const exit = await child.exited;
      if (exit.spawnError) throw new Error(exit.spawnError);
      if (exit.signal) throw new Error("The verifier timed out.");
      return exit.code === 0;
    } finally {
      limiter.active--;
      limiter.waiters.shift()?.();
    }
  };
}

const auditsFile = (deps: VerifierLabDeps) => join(deps.root, "audits.json");
const bandedFile = (deps: VerifierLabDeps) => join(deps.root, "banded.json");

async function readList<T>(path: string, schema: z.ZodType<T>): Promise<T[]> {
  try {
    const parsed = z.array(schema).safeParse(JSON.parse(await readFile(path, "utf8")));
    return parsed.success ? parsed.data : [];
  } catch {
    return [];
  }
}
async function writeList(path: string, items: readonly unknown[]): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${randomBytes(4).toString("hex")}.tmp`;
  await writeFile(temporary, JSON.stringify(items, null, 2), { mode: 0o600 });
  await rename(temporary, path);
}

const withScratch = async <T>(deps: VerifierLabDeps, work: (scratch: string) => Promise<T>): Promise<T> => {
  const scratch = join(deps.root, `run-${deps.now()}-${randomBytes(3).toString("hex")}`);
  await mkdir(scratch, { recursive: true, mode: 0o700 });
  try {
    return await work(scratch);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
};

const goldSamples = async (path: string): Promise<{ gold: GoldSample<unknown>[]; text: string }> => {
  const text = await readLimited(path, "The gold set");
  return { gold: parseGoldJsonl(text), text };
};
const commandName = (command: readonly string[]) => basename(command.find((token, index) => index > 0 && !token.startsWith("-")) ?? command[0]!);

/**
 * An audited verifier for a reward (Studio S-7): the stored audit must exist, its script and gold set must be unchanged, and the audit
 * must be usable (`requireAuditedVerifier`). The verify function runs the command in the lab's sandbox; `close` removes its scratch folder.
 */
export async function openAuditedVerifier(deps: VerifierLabDeps, auditId: string): Promise<{ audit: StoredAudit; networkDenied: boolean; verify: (sample: unknown) => Promise<boolean>; close: () => Promise<void> }> {
  const record = (await readList(auditsFile(deps), storedAuditSchema)).find((item) => item.id === auditId);
  if (!record) throw new Error("That verifier has no stored audit. Audit it against a gold set first.");
  const { text: goldText } = await goldSamples(record.goldPath);
  if ((await verifierFingerprint(record.command, goldText)) !== record.fingerprint) throw new Error("The verifier script or its gold set changed since it was audited. Audit it again.");
  requireAuditedVerifier(() => true, record.report);
  const networkDenied = await networkDenial(deps);
  const scratch = join(deps.root, `rl-${deps.now()}-${randomBytes(3).toString("hex")}`);
  await mkdir(scratch, { recursive: true, mode: 0o700 });
  const verify = commandVerifier(deps, record.command, scratch, networkDenied, { active: 0, waiters: [] });
  return { audit: record, networkDenied, verify, close: () => rm(scratch, { recursive: true, force: true }) };
}

async function audit(deps: VerifierLabDeps, request: Extract<VerifierLabRequest, { action: "audit" }>, denied: boolean): Promise<StoredAudit> {
  const { gold, text } = await goldSamples(request.goldPath);
  const fingerprint = await verifierFingerprint(request.command, text);
  const report = await withScratch(deps, async (scratch) =>
    auditVerifier(commandVerifier(deps, request.command, scratch, denied, { active: 0, waiters: [] }), gold, { maxFalsePositiveRate: request.maxFalsePositiveRate }, request.name ?? commandName(request.command)),
  );
  const record = storedAuditSchema.parse({
    id: sha(`${fingerprint}:${request.maxFalsePositiveRate}`).slice(0, 12),
    command: request.command,
    goldPath: request.goldPath,
    createdAt: new Date(deps.now()).toISOString(),
    fingerprint,
    report,
  });
  const others = (await readList(auditsFile(deps), storedAuditSchema)).filter((item) => item.id !== record.id);
  await writeList(auditsFile(deps), [record, ...others].slice(0, 200));
  return record;
}

async function composite(deps: VerifierLabDeps, request: Extract<VerifierLabRequest, { action: "composite" }>, denied: boolean) {
  const { gold } = await goldSamples(request.goldPath);
  return withScratch(deps, async (scratch) => {
    const limiter = { active: 0, waiters: [] as (() => void)[] };
    const checks = request.checks.map((check) => ({ name: check.name, check: commandVerifier(deps, check.command, scratch, denied, limiter) }));
    const fit = await fitCompositeVerifier(checks, gold, {
      maxFalsePositiveRate: request.maxFalsePositiveRate,
      ...(request.maxFalseNegativeRate !== undefined ? { maxFalseNegativeRate: request.maxFalseNegativeRate } : {}),
      ...(request.seed !== undefined ? { seed: request.seed } : {}),
    });
    return fit.report;
  });
}

async function band(deps: VerifierLabDeps, request: Extract<VerifierLabRequest, { action: "band" }>, python: string, models: readonly OrvletEngineModel[], denied: boolean, signal?: AbortSignal) {
  const record = (await readList(auditsFile(deps), storedAuditSchema)).find((item) => item.id === request.auditId);
  if (!record) throw new Error("That verifier has no stored audit. Audit it against a gold set first.");
  const { text: goldText } = await goldSamples(record.goldPath);
  if ((await verifierFingerprint(record.command, goldText)) !== record.fingerprint) throw new Error("The verifier script or its gold set changed since it was audited. Audit it again.");
  // Rows 2796/2798: an unusable audit refuses here, before any model is loaded.
  requireAuditedVerifier(() => true, record.report);
  const thresholds = { easyMin: request.easyMin, hardMax: request.hardMax };
  validateThresholds(thresholds);
  const model = models.find((item) => item.id === request.model);
  if (!model || model.kind !== "chat" || (model.format !== "safetensors" && model.format !== "mlx")) throw new Error(`${request.model} is not a safetensors or MLX chat model in the Library.`);
  const rows = parseBandRows(await readLimited(request.datasetPath, "The dataset"));
  const scores = await withScratch(deps, async (scratch) => {
    const rowsFile = join(scratch, "rows.jsonl");
    await writeFile(rowsFile, rows.map((row) => JSON.stringify({ id: row.id, prompt: row.prompt, expected: row.expected ?? null })).join("\n"));
    const scoresFile = join(scratch, "scores.json");
    const scorer = join(dirname(deps.workerScript), "orvlet_difficulty_band.py");
    const argv = [python, "-E", "-s", "-B", scorer, "--model", model.path, "--rows", rowsFile, "--verifier", quoteCommandLine(record.command), "--k", String(request.k), "--out", scoresFile,
      ...(request.maxTokens ? ["--max-tokens", String(request.maxTokens)] : []), ...(request.temperature !== undefined ? ["--temperature", String(request.temperature)] : []), ...(request.seed !== undefined ? ["--seed", String(request.seed)] : [])];
    const launch = launchArguments(argv, denied);
    const logFile = join(scratch, "scorer.log");
    const child = deps.startProcess({ command: launch.command, args: launch.args, cwd: scratch, env: trainingChildEnvironment(deps.env), logFile });
    const abort = () => void child.stop({ graceMs: 2000 });
    signal?.addEventListener("abort", abort, { once: true });
    const exit = await child.exited.finally(() => signal?.removeEventListener("abort", abort));
    if (exit.spawnError) throw new Error(`${python} could not be started: ${exit.spawnError}`);
    if (exit.code !== 0) throw new Error(`The scoring worker ended with exit code ${exit.code ?? exit.signal ?? "unknown"}: ${(await readFile(logFile, "utf8").catch(() => "")).trim().split("\n").slice(-3).join(" ").slice(0, 400)}`);
    const parsed = z.array(z.object({ id: z.string(), attempts: z.number().int(), passes: z.number().int() }).passthrough()).parse(JSON.parse(await readFile(scoresFile, "utf8")));
    return parsed.map(({ id, attempts, passes }) => ({ id, attempts, passes }));
  });
  const banded = bandSamples(scores, { thresholds, audit: record.report });
  const hard = selectBand(rows, banded.samples, ["hard"]);
  let outputPath = "";
  if (hard.length > 0) {
    const stem = request.datasetPath.replace(/\.jsonl?$/u, "");
    for (let index = 0; !outputPath; index++) {
      const candidate = `${stem}.hard-band${index ? `-${index + 1}` : ""}.jsonl`;
      // `wx` never overwrites an existing file, so neither the source nor an earlier band is touched.
      const written = await writeFile(candidate, `${hard.map((row) => row.raw).join("\n")}\n`, { flag: "wx", mode: 0o600 }).then(() => true, (error: NodeJS.ErrnoException) => { if (error.code === "EEXIST") return false; throw error; });
      if (written) outputPath = candidate;
    }
    const entry: BandedDataset = bandedDatasetSchema.parse({ path: outputPath, sourcePath: request.datasetPath, createdAt: new Date(deps.now()).toISOString(), sourceRows: rows.length, hardRows: hard.length });
    await writeList(bandedFile(deps), [entry, ...(await readList(bandedFile(deps), bandedDatasetSchema))].slice(0, 200));
  }
  return { report: banded.report, outputPath, sourceRows: rows.length, hardRows: hard.length };
}

export async function runVerifierLab(deps: VerifierLabDeps, request: VerifierLabRequest, context: { python: () => Promise<string>; models: () => Promise<readonly OrvletEngineModel[]>; signal?: AbortSignal }): Promise<VerifierLabResult> {
  await mkdir(deps.root, { recursive: true, mode: 0o700 });
  const denied = await networkDenial(deps);
  switch (request.action) {
    case "audit":
      return { networkDenied: denied, audit: await audit(deps, request, denied) };
    case "composite":
      return { networkDenied: denied, composite: await composite(deps, request, denied) };
    case "band":
      return { networkDenied: denied, band: await band(deps, request, await context.python(), await context.models(), denied, context.signal) };
    case "list":
      return { networkDenied: denied, audits: await readList(auditsFile(deps), storedAuditSchema), bandedDatasets: (await readList(bandedFile(deps), bandedDatasetSchema)).filter((item) => existsSync(item.path)) };
  }
}

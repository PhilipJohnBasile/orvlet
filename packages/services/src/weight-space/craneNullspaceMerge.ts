// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Local service for CRANE (arXiv:2605.14084) Constrained Reasoning Injection via Nullspace
// Editing (specs/crane-nullspace-merge.md). Reuses Orvlet's safetensors reader, canonical JSON,
// and .orvlet/weight-space Ed25519 receipt signing & offline verification.
import { spawn } from "node:child_process";
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify, type KeyObject } from "node:crypto";
import { constants } from "node:fs";
import { access, chmod, lstat, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { canonicalJson, type WeightReceiptVerification } from "@orvlet/shared/weight-space";
import { createServiceLogger } from "../logger/serviceLogger.js";
import { visitSafetensors } from "./safetensorsCheckpoint.js";

const log = createServiceLogger("crane-nullspace-merge");
const PROXY_KEYS = ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "all_proxy", "no_proxy"] as const;
const SYSTEM_PYTHON_FALLBACKS = ["/opt/homebrew/bin/python3", "/usr/local/bin/python3", "/usr/bin/python3", "/opt/anaconda3/bin/python3"] as const;
const DEFAULT_TIMEOUT_MS = 180_000;
const MAX_STDOUT_BYTES = 16 * 1024 * 1024;
const MAX_STDERR_BYTES = 8 * 1024;

export class CraneNullspaceMergeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CraneNullspaceMergeError";
  }
}

export interface CraneCalibrationTensorSpec {
  readonly activations?: readonly (readonly number[])[];
  readonly basis?: readonly (readonly number[])[];
  readonly basisVectors?: readonly (readonly number[])[];
  readonly basisMatrix?: readonly (readonly number[])[];
  readonly singularValues?: readonly number[];
  readonly eigenvalues?: readonly number[];
  readonly side?: "right" | "left";
  readonly topK?: number;
  readonly reasoningGrad?: readonly (readonly number[])[];
  readonly formatGrad?: readonly (readonly number[])[];
}

export interface CraneCalibrationSpec {
  readonly global?: CraneCalibrationTensorSpec;
  readonly tensors?: Readonly<Record<string, CraneCalibrationTensorSpec>>;
}

export interface CraneTensorDiffReport {
  readonly name: string;
  readonly dtype: string;
  readonly shape: readonly number[];
  readonly action: "crane-merged" | "preserved-verbatim";
  readonly reason?: string;
  readonly changed: number;
  readonly total: number;
  readonly l2Delta: number;
  readonly maxAbsDelta: number;
  readonly protectedRank?: number;
  readonly basisSide?: "right" | "left" | null;
  readonly damping?: { readonly min: number; readonly max: number; readonly mean: number } | null;
  readonly residualFormatNorm?: number | null;
}

export interface CraneNullspaceReceipt {
  readonly version: 1;
  readonly kind: "crane-nullspace-merge";
  readonly createdAt: string;
  readonly instruct: { readonly path: string; readonly sha256: string; readonly bytes: number };
  readonly thinking: { readonly path: string; readonly sha256: string; readonly bytes: number };
  readonly output: { readonly path: string; readonly sha256: string; readonly bytes: number };
  readonly params: {
    readonly magnitudePercentile: number;
    readonly taylorThreshold: number;
    readonly taylorSafetyWeight: number;
    readonly topK: number;
    readonly sigmoidSlope: number;
    readonly sigmoidCenter: number;
    readonly preserveEmbeddings: boolean;
  };
  readonly summary: {
    readonly tensorCount: number;
    readonly mergedTensorCount: number;
    readonly preservedTensorCount: number;
    readonly totalParameters: number;
    readonly changedParameters: number;
    readonly changedFraction: number;
    readonly l2Delta: number;
    readonly maxAbsDelta: number;
    readonly peakRssBytes: number;
  };
  readonly tensors: readonly CraneTensorDiffReport[];
  readonly receiptHash: string;
  readonly signature?: { readonly algorithm: "ed25519"; readonly publicKey: string; readonly value: string; readonly keyId: string };
}

export interface RunCraneNullspaceMergeOptions {
  readonly instructPath: string;
  readonly thinkingPath: string;
  readonly outputPath: string;
  readonly workspacePath?: string;
  readonly dataRoot?: string;
  readonly calibration?: CraneCalibrationSpec;
  readonly calibrationPath?: string;
  readonly magnitudePercentile?: number;
  readonly taylorThreshold?: number;
  readonly taylorSafetyWeight?: number;
  readonly topK?: number;
  readonly sigmoidSlope?: number;
  readonly sigmoidCenter?: number;
  readonly preserveEmbeddings?: boolean;
  readonly overwrite?: boolean;
  readonly pythonPath?: string;
  readonly workerScriptPath?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly now?: () => Date;
}

export interface RunCraneNullspaceMergeResult {
  readonly outputPath: string;
  readonly receiptPath?: string;
  readonly receipt: CraneNullspaceReceipt;
}

interface StoredSigningKey {
  version: 1;
  createdAt: string;
  publicKeyDer: string;
  privateKeyDer: string;
}

export function buildOfflineCraneEnv(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const { NODE_OPTIONS: _nodeOptions, ...rest } = baseEnv;
  const env: NodeJS.ProcessEnv = { ...rest, HF_HUB_OFFLINE: "1", TRANSFORMERS_OFFLINE: "1", HF_HUB_DISABLE_TELEMETRY: "1", PYTHONUNBUFFERED: "1" };
  for (const key of PROXY_KEYS) delete env[key];
  return env;
}

async function assertNotSymlink(path: string, label: string, mustExist: boolean): Promise<void> {
  try {
    const info = await lstat(path);
    if (info.isSymbolicLink()) throw new CraneNullspaceMergeError(`symlink-refused: ${label} cannot be a symbolic link.`);
    if (mustExist && !info.isFile()) throw new CraneNullspaceMergeError(`${label} must be a regular file.`);
  } catch (error) {
    if (error instanceof CraneNullspaceMergeError) throw error;
    if ((error as NodeJS.ErrnoException).code === "ENOENT" && !mustExist) return;
    throw new CraneNullspaceMergeError(`${label} could not be accessed: ${error instanceof Error ? error.message : String(error)}`);
  }
}

async function isExecutable(candidate: string | undefined): Promise<boolean> {
  if (!candidate || !isAbsolute(candidate)) return false;
  try {
    if (!(await stat(candidate)).isFile()) return false;
    await access(candidate, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

async function readAddonPython(dataRoot?: string): Promise<string | undefined> {
  if (!dataRoot || !isAbsolute(dataRoot)) return undefined;
  try {
    const parsed = JSON.parse(await readFile(join(dataRoot, "training", "addon.json"), "utf8")) as { python?: unknown };
    return typeof parsed.python === "string" && isAbsolute(parsed.python) ? parsed.python : undefined;
  } catch {
    return undefined;
  }
}

async function resolveCranePython(options: RunCraneNullspaceMergeOptions, env: NodeJS.ProcessEnv): Promise<string> {
  const pathEntries = (env.PATH ?? "").split(delimiter).map((s) => s.trim()).filter((s) => s.length > 0 && isAbsolute(s)).map((s) => join(s, "python3"));
  const candidates = [options.pythonPath?.trim(), env.ORVLET_CRANE_PYTHON?.trim(), env.ORVLET_TRAIN_PYTHON?.trim(), await readAddonPython(options.dataRoot), ...pathEntries, ...SYSTEM_PYTHON_FALLBACKS];
  for (const candidate of candidates) {
    if (await isExecutable(candidate)) return candidate!;
  }
  throw new CraneNullspaceMergeError("Local Python 3 interpreter for CRANE merge is unavailable.");
}

async function resolveWorkerScript(options: RunCraneNullspaceMergeOptions): Promise<string> {
  const script = options.workerScriptPath?.trim() || resolve(dirname(fileURLToPath(import.meta.url)), "orvlet_crane_merge.py");
  await access(script, constants.R_OK).catch(() => {
    throw new CraneNullspaceMergeError("CRANE merge Python worker script is missing.");
  });
  return script;
}

async function loadOrCreateWorkspaceKey(workspacePath: string): Promise<{ privateKey: KeyObject; publicKeyDer: Uint8Array }> {
  const keyFile = join(workspacePath, ".orvlet", "weight-space", "receipt-key.json");
  try {
    const stored = JSON.parse(await readFile(keyFile, "utf8")) as StoredSigningKey;
    return { privateKey: createPrivateKey({ key: Buffer.from(stored.privateKeyDer, "base64"), format: "der", type: "pkcs8" }), publicKeyDer: new Uint8Array(Buffer.from(stored.publicKeyDer, "base64")) };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const publicKeyDer = publicKey.export({ format: "der", type: "spki" });
  await mkdir(dirname(keyFile), { recursive: true, mode: 0o700 });
  const stored: StoredSigningKey = { version: 1, createdAt: new Date().toISOString(), publicKeyDer: Buffer.from(publicKeyDer).toString("base64"), privateKeyDer: Buffer.from(privateKey.export({ format: "der", type: "pkcs8" })).toString("base64") };
  await writeFile(keyFile, `${JSON.stringify(stored, null, 2)}\n`, { mode: 0o600 });
  await chmod(keyFile, 0o600);
  return { privateKey, publicKeyDer: new Uint8Array(publicKeyDer) };
}

export function computeCraneReceiptHash(unsigned: Omit<CraneNullspaceReceipt, "receiptHash" | "signature">): string {
  return createHash("sha256").update(canonicalJson(unsigned)).digest("hex");
}

function archiveStamp(at: Date): string {
  return at.toISOString().replace(/[-:]/gu, "").replace(/\.\d{3}Z$/u, "Z");
}

async function runIsolatedWorker(python: string, args: readonly string[], env: NodeJS.ProcessEnv, timeoutMs: number, signal?: AbortSignal): Promise<string> {
  if (signal?.aborted) throw new CraneNullspaceMergeError("CRANE nullspace merge was cancelled.");
  return new Promise<string>((resolveOut, rejectOut) => {
    const child = spawn(python, ["-I", ...args], { env: buildOfflineCraneEnv(env), stdio: ["ignore", "pipe", "pipe"], shell: false, detached: process.platform !== "win32" });
    let stdout = "";
    let stdoutBytes = 0;
    let stderrTail = "";
    let settled = false;
    let timedOut = false;
    const killGroup = (sig: NodeJS.Signals) => {
      try { if (child.pid && process.platform !== "win32") process.kill(-child.pid, sig); else child.kill(sig); } catch { /* exited */ }
    };
    const finish = (err: Error | null, out?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      if (err) rejectOut(err); else resolveOut(out ?? "");
    };
    const onAbort = () => { killGroup("SIGTERM"); setTimeout(() => killGroup("SIGKILL"), 300).unref(); finish(new CraneNullspaceMergeError("CRANE nullspace merge was cancelled.")); };
    const timer = setTimeout(() => { timedOut = true; killGroup("SIGTERM"); setTimeout(() => killGroup("SIGKILL"), 300).unref(); }, timeoutMs);
    signal?.addEventListener("abort", onAbort, { once: true });
    child.stdout.on("data", (chunk: Buffer) => {
      stdoutBytes += chunk.byteLength;
      if (stdoutBytes > MAX_STDOUT_BYTES) { killGroup("SIGKILL"); finish(new CraneNullspaceMergeError("CRANE worker exceeded stdout limit.")); return; }
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => { stderrTail = (stderrTail + chunk.toString("utf8")).slice(-MAX_STDERR_BYTES); });
    child.on("error", (err) => finish(new CraneNullspaceMergeError(`CRANE worker failed to start: ${err.message}`)));
    child.on("close", (code, sig) => {
      if (settled) return;
      if (code === 0) return finish(null, stdout);
      let detail = stderrTail.trim();
      const line = stdout.trim().split("\n").reverse().find((l) => l.startsWith("{"));
      if (line) try { const obj = JSON.parse(line) as { error?: unknown }; if (typeof obj.error === "string") detail = obj.error; } catch { /* ignore */ }
      finish(new CraneNullspaceMergeError(`CRANE merge failed (${timedOut ? `timed out after ${timeoutMs}ms` : `exit ${String(code ?? sig ?? "unknown")}`})${detail ? `: ${detail}` : ""}`));
    });
  });
}

function validateNumericOptions(options: RunCraneNullspaceMergeOptions) {
  const magnitudePercentile = options.magnitudePercentile ?? 0;
  const taylorThreshold = options.taylorThreshold ?? 0;
  const taylorSafetyWeight = options.taylorSafetyWeight ?? 1;
  const topK = options.topK ?? 8;
  const sigmoidSlope = options.sigmoidSlope ?? 12;
  const sigmoidCenter = options.sigmoidCenter ?? 0.01;
  if (!Number.isFinite(magnitudePercentile) || magnitudePercentile < 0 || magnitudePercentile >= 100) throw new CraneNullspaceMergeError("magnitudePercentile must lie in [0, 100).");
  if (!Number.isFinite(taylorThreshold) || taylorThreshold < 0) throw new CraneNullspaceMergeError("taylorThreshold must be non-negative.");
  if (!Number.isFinite(taylorSafetyWeight) || taylorSafetyWeight < 0) throw new CraneNullspaceMergeError("taylorSafetyWeight must be non-negative.");
  if (!Number.isInteger(topK) || topK < 1) throw new CraneNullspaceMergeError("topK must be a positive integer.");
  if (!Number.isFinite(sigmoidSlope) || sigmoidSlope <= 0) throw new CraneNullspaceMergeError("sigmoidSlope must be positive.");
  if (!Number.isFinite(sigmoidCenter) || sigmoidCenter <= 0) throw new CraneNullspaceMergeError("sigmoidCenter must be positive.");
  return { magnitudePercentile, taylorThreshold, taylorSafetyWeight, topK, sigmoidSlope, sigmoidCenter };
}

/** Runs streaming CRANE nullspace merge and emits a signed SHA-256 + Ed25519 WSP diff receipt. */
export async function runCraneNullspaceMerge(options: RunCraneNullspaceMergeOptions): Promise<RunCraneNullspaceMergeResult> {
  for (const [label, path] of [["instructPath", options.instructPath], ["thinkingPath", options.thinkingPath], ["outputPath", options.outputPath]] as const) {
    if (!isAbsolute(path)) throw new CraneNullspaceMergeError(`${label} must be an absolute path.`);
    if (!path.toLowerCase().endsWith(".safetensors")) throw new CraneNullspaceMergeError(`${label} must be a .safetensors file.`);
  }
  if (options.calibration && options.calibrationPath) throw new CraneNullspaceMergeError("Provide either inline calibration or calibrationPath, not both.");
  if (options.calibrationPath && !isAbsolute(options.calibrationPath)) throw new CraneNullspaceMergeError("calibrationPath must be an absolute path.");
  if (options.workspacePath && !isAbsolute(options.workspacePath)) throw new CraneNullspaceMergeError("workspacePath must be an absolute path.");

  await assertNotSymlink(options.instructPath, "instructPath", true);
  await assertNotSymlink(options.thinkingPath, "thinkingPath", true);
  await assertNotSymlink(options.outputPath, "outputPath", false);
  if (options.calibrationPath) await assertNotSymlink(options.calibrationPath, "calibrationPath", true);

  const numeric = validateNumericOptions(options);
  const env = options.env ?? process.env;
  const python = await resolveCranePython(options, env);
  const workerScript = await resolveWorkerScript(options);
  const instructSource = await visitSafetensors(options.instructPath, async () => {});
  const thinkingSource = await visitSafetensors(options.thinkingPath, async () => {});

  let tempCalDir: string | undefined;
  let calibrationArg = options.calibrationPath;
  try {
    if (options.calibration) {
      tempCalDir = await mkdtemp(join(tmpdir(), "orvlet-crane-cal-"));
      calibrationArg = join(tempCalDir, "calibration.json");
      await writeFile(calibrationArg, JSON.stringify(options.calibration), { mode: 0o600 });
    }
    const args = [
      workerScript, "--instruct", options.instructPath, "--thinking", options.thinkingPath, "--output", options.outputPath,
      "--magnitude-percentile", String(numeric.magnitudePercentile), "--taylor-threshold", String(numeric.taylorThreshold),
      "--taylor-safety-weight", String(numeric.taylorSafetyWeight), "--top-k", String(numeric.topK),
      "--sigmoid-slope", String(numeric.sigmoidSlope), "--sigmoid-center", String(numeric.sigmoidCenter),
      ...(calibrationArg ? ["--calibration", calibrationArg] : []),
      ...(options.preserveEmbeddings === false ? ["--no-preserve-embeddings"] : []),
      ...(options.overwrite ? ["--overwrite"] : []),
    ];
    const stdout = await runIsolatedWorker(python, args, env, options.timeoutMs ?? DEFAULT_TIMEOUT_MS, options.signal);
    const jsonLine = stdout.trim().split("\n").reverse().find((line) => line.startsWith("{"));
    if (!jsonLine) throw new CraneNullspaceMergeError("CRANE worker returned no JSON output.");
    const parsed = JSON.parse(jsonLine) as Partial<CraneNullspaceReceipt> & { ok?: boolean; error?: string };
    if (!parsed.ok || !parsed.instruct || !parsed.thinking || !parsed.output || !parsed.params || !parsed.summary || !parsed.tensors) {
      throw new CraneNullspaceMergeError(parsed.error || "CRANE worker returned an incomplete report.");
    }
    await instructSource.assertUnchanged();
    await thinkingSource.assertUnchanged();

    const now = options.now ? options.now() : new Date();
    const unsigned: Omit<CraneNullspaceReceipt, "receiptHash" | "signature"> = {
      version: 1, kind: "crane-nullspace-merge", createdAt: now.toISOString(),
      instruct: parsed.instruct, thinking: parsed.thinking, output: parsed.output,
      params: parsed.params, summary: parsed.summary, tensors: parsed.tensors,
    };
    const receiptHash = computeCraneReceiptHash(unsigned);
    let receipt: CraneNullspaceReceipt = { ...unsigned, receiptHash };
    let receiptPath: string | undefined;

    if (options.workspacePath) {
      const { privateKey, publicKeyDer } = await loadOrCreateWorkspaceKey(options.workspacePath);
      const sigValue = sign(null, Buffer.from(receiptHash, "hex"), privateKey);
      const keyId = createHash("sha256").update(publicKeyDer).digest("hex").slice(0, 16);
      receipt = { ...unsigned, receiptHash, signature: { algorithm: "ed25519", publicKey: Buffer.from(publicKeyDer).toString("base64"), value: sigValue.toString("base64"), keyId } };
      const receiptsDir = join(options.workspacePath, ".orvlet", "weight-space", "receipts");
      await mkdir(receiptsDir, { recursive: true, mode: 0o700 });
      receiptPath = join(receiptsDir, `${archiveStamp(now)}-crane-merge.json`);
      await writeFile(receiptPath, `${JSON.stringify(receipt, null, 2)}\n`, { mode: 0o600 });
    }
    log.info(`Completed CRANE nullspace merge (${parsed.summary.mergedTensorCount}/${parsed.summary.tensorCount} tensors edited, L2 delta ${parsed.summary.l2Delta.toFixed(6)})`);
    return { outputPath: options.outputPath, ...(receiptPath ? { receiptPath } : {}), receipt };
  } finally {
    if (tempCalDir) await rm(tempCalDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

/** Verifies a persisted CRANE nullspace merge WSP diff receipt completely offline. */
export async function verifyCraneNullspaceReceipt(receiptPath: string): Promise<WeightReceiptVerification> {
  if (!isAbsolute(receiptPath)) return { ok: false, error: "The receipt path must be an absolute path." };
  let receipt: CraneNullspaceReceipt;
  try {
    await assertNotSymlink(receiptPath, "receiptPath", true);
    receipt = JSON.parse(await readFile(receiptPath, "utf8")) as CraneNullspaceReceipt;
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : "The receipt could not be read." };
  }
  if (receipt.version !== 1 || receipt.kind !== "crane-nullspace-merge" || typeof receipt.receiptHash !== "string") {
    return { ok: false, error: "This file is not a valid CRANE nullspace merge receipt." };
  }
  const { receiptHash: storedHash, signature, ...unsigned } = receipt;
  if (computeCraneReceiptHash(unsigned) !== storedHash) {
    return { ok: false, ...(signature ? { keyId: signature.keyId } : {}), error: "The receipt content does not match its SHA-256 hash." };
  }
  if (!signature) return { ok: true, receiptHash: storedHash };
  try {
    const publicKey = createPublicKey({ key: Buffer.from(signature.publicKey, "base64"), format: "der", type: "spki" });
    const valid = verify(null, Buffer.from(storedHash, "hex"), publicKey, Buffer.from(signature.value, "base64"));
    return valid ? { ok: true, keyId: signature.keyId, receiptHash: storedHash } : { ok: false, keyId: signature.keyId, error: "The Ed25519 signature does not match the receipt." };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : "The receipt signature could not be verified." };
  }
}

/**
 * Process and file side of the Godot headless playtest lane (specs/game-engine-playtest-loop.md,
 * "Godot headless lane"). Binary resolution never executes anything and never downloads or installs
 * an engine: when no binary exists the loop reports `binary-not-found`. Runs reuse the bounded
 * process-group runner; edits are checkpointed and hash-preconditioned through the pure contract.
 */
import { createHash } from "node:crypto";
import { mkdir, readFile, realpath, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  checkEditPrecondition,
  detectGameProject,
  editIdempotencyKey,
  gameEditOperationSchema,
  isProtectedEnginePath,
  isSupportedEngineVersion,
  playtestBudgetSchema,
  verifyRepair,
  type EvidenceKind,
  type GameEngineKind,
  type GameEditOperation,
  type PlaytestBudget,
  type PlaytestRunState,
  type ProjectDetection,
} from "./game-engine-playtest.js";
import {
  GODOT_PLAYTEST_RUNNER_FILE,
  GODOT_PLAYTEST_RUNNER_SOURCE,
  godotEngineSeries,
  godotPlaytestArgs,
  godotVersionArgs,
  parseGodotPlaytestOutput,
  parseGodotVersionOutput,
  type GodotPlaytestOutput,
} from "./godot-playtest.js";
import { runMobileDeviceCommand } from "./mobile-devices-node.js";
import { realPathStaysInside } from "./node/realPathContainment.js";

import { resolveGodotBinary, type GodotBinaryResolution } from "./godot-binary-resolve.js";
export { resolveGodotBinary, type GodotBinaryResolution };

const MAX_OUTPUT_BYTES = 256 * 1024;

/** Runs `godot --version` once, bounded. An unparseable or failing probe is a refusal, not a guess. */
export async function probeGodotVersion(
  binaryPath: string,
  options: { env?: NodeJS.ProcessEnv; signal?: AbortSignal } = {},
): Promise<{ ok: true; version: string } | { ok: false; reason: "probe-failed"; detail: string }> {
  const result = await runMobileDeviceCommand(binaryPath, godotVersionArgs(), {
    timeoutMs: 10_000,
    maxStdoutBytes: 4_096,
    ...(options.env ? { env: options.env } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
  });
  const version =
    result.exitCode === 0 ? parseGodotVersionOutput(result.stdout.toString("utf8")) : undefined;
  return version
    ? { ok: true, version }
    : {
        ok: false,
        reason: "probe-failed",
        detail:
          result.spawnError ?? (result.stderr.trim().slice(0, 200) || "godot --version failed."),
      };
}

export interface GodotPlaytestRunObservation {
  runId: string;
  state: PlaytestRunState;
  exitCode: number | null;
  output: GodotPlaytestOutput;
  observedDefectIds: string[];
  evidence: EvidenceKind[];
  spawnError?: string;
}

/**
 * One bounded headless playtest. An exit with parsed defects or script errors is a `completed`
 * run with observations; an unparseable failure is `crashed`; the budget bounds the wall clock.
 */
export async function runGodotPlaytestOnce(options: {
  binaryPath: string;
  projectRoot: string;
  runId: string;
  budget: PlaytestBudget;
  /** Absolute path of the instrumentation runner (written outside the project). */
  runnerScriptPath: string;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
}): Promise<GodotPlaytestRunObservation> {
  const result = await runMobileDeviceCommand(
    options.binaryPath,
    godotPlaytestArgs(options.projectRoot, options.budget, options.runnerScriptPath),
    {
      timeoutMs: options.budget.seconds * 1_000 + 250,
      maxStdoutBytes: MAX_OUTPUT_BYTES,
      maxStderrBytes: MAX_OUTPUT_BYTES,
      ...(options.env ? { env: options.env } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
    },
  );
  const output = parseGodotPlaytestOutput(result.stdout.toString("utf8"), result.stderr);
  const observed = output.playtestOk || output.defects.length > 0 || output.scriptErrors.length > 0;
  const state: PlaytestRunState = result.cancelled
    ? "cancelled"
    : result.timedOut
      ? "timed-out"
      : result.exitCode === 0 || observed
        ? "completed"
        : "crashed";
  const observation: GodotPlaytestRunObservation = {
    runId: options.runId,
    state,
    exitCode: result.exitCode,
    output,
    observedDefectIds: output.defects.map((defect) => defect.defectId),
    evidence: state === "completed" && observed ? ["playtest-observed"] : [],
  };
  if (result.spawnError) observation.spawnError = result.spawnError;
  return observation;
}

function sha256Hex(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export type GodotRepairEditResult =
  | {
      applied: true;
      idempotencyKey: string;
      beforeSha256: string;
      afterSha256: string;
      checkpointPath: string;
    }
  | {
      applied: false;
      reason:
        | "invalid-operation"
        | "protected-path"
        | "missing-file"
        | "stale"
        | "escapes-root"
        | "duplicate";
      idempotencyKey: string;
    };

/**
 * Applies one bounded repair edit: schema and protected-path refusal, symlink containment, the
 * hash precondition, a recovery checkpoint of the prior bytes keyed by run ID, then an atomic
 * rename. A repeated idempotency key is a recorded no-op (`duplicate`).
 */
export async function applyGodotRepairEdit(options: {
  projectRoot: string;
  checkpointDir: string;
  runId: string;
  operation: GameEditOperation;
  newContent: string;
  appliedKeys?: Set<string>;
}): Promise<GodotRepairEditResult> {
  const key = editIdempotencyKey(options.runId, options.operation.index);
  const parsed = gameEditOperationSchema.safeParse(options.operation);
  if (!parsed.success) return { applied: false, reason: "invalid-operation", idempotencyKey: key };
  if (isProtectedEnginePath(parsed.data.path))
    return { applied: false, reason: "protected-path", idempotencyKey: key };
  if (options.appliedKeys?.has(key))
    return { applied: false, reason: "duplicate", idempotencyKey: key };
  const realRoot = await realpath(options.projectRoot).catch(() => undefined);
  if (!realRoot) return { applied: false, reason: "missing-file", idempotencyKey: key };
  const target = join(realRoot, parsed.data.path);
  const current = await readFile(target).catch(() => undefined);
  if (current === undefined) return { applied: false, reason: "missing-file", idempotencyKey: key };
  if (!(await realPathStaysInside(realRoot, target)))
    return { applied: false, reason: "escapes-root", idempotencyKey: key };
  const beforeSha256 = sha256Hex(current);
  const precondition = checkEditPrecondition(parsed.data, beforeSha256);
  if (!precondition.ok) return { applied: false, reason: precondition.reason, idempotencyKey: key };
  const runCheckpointDir = join(options.checkpointDir, options.runId);
  await mkdir(runCheckpointDir, { recursive: true });
  const checkpointPath = join(runCheckpointDir, `${parsed.data.index}.before`);
  await writeFile(checkpointPath, current);
  const next = Buffer.from(options.newContent, "utf8");
  const tempPath = join(dirname(target), `.orvlet-playtest-${parsed.data.index}.tmp`);
  await writeFile(tempPath, next);
  await rename(tempPath, target);
  options.appliedKeys?.add(key);
  return {
    applied: true,
    idempotencyKey: key,
    beforeSha256,
    afterSha256: sha256Hex(next),
    checkpointPath,
  };
}

export type GodotPlaytestLoopStatus =
  | "binary-not-found"
  | "project-refused"
  | "unsupported-version"
  | "engine-version-mismatch"
  | "playtest-failed"
  | "no-defect"
  | "defect-observed"
  | "repair-not-approved"
  | "edit-refused"
  | "repair-verified"
  | "repair-unverified";

export interface GodotPlaytestLoopResult {
  status: GodotPlaytestLoopStatus;
  detail: string;
  binary?: { path: string; source: "explicit" | "env" | "path"; version: string };
  detection?: ProjectDetection;
  runs: GodotPlaytestRunObservation[];
  edit?: GodotRepairEditResult;
  verification?: { ok: boolean; reason?: string };
}

/** The engine marker files of a selected project root (only these are read for detection). */
export async function readMarkerFiles(projectRoot: string): Promise<Record<string, string>> {
  const files: Record<string, string> = {};
  for (const marker of ["project.godot", "ProjectSettings/ProjectVersion.txt"]) {
    const text = await readFile(join(projectRoot, marker), "utf8").catch(() => undefined);
    if (text !== undefined) files[marker] = text;
  }
  return files;
}

/**
 * Writes the instrumentation runner into the run's private folder (never into the project) and
 * returns its absolute path.
 */
export async function writeGodotPlaytestRunner(checkpointDir: string): Promise<string> {
  const dir = join(checkpointDir, "runner");
  await mkdir(dir, { recursive: true });
  const path = join(await realpath(dir), GODOT_PLAYTEST_RUNNER_FILE);
  await writeFile(path, GODOT_PLAYTEST_RUNNER_SOURCE, "utf8");
  return path;
}

/**
 * The full loop: resolve and probe the binary, detect the project, run the bounded playtest,
 * optionally apply one approved bounded repair edit, then repeat the identical playtest and
 * verify the repair through the pure contract. Without a binary the result is `binary-not-found`
 * and nothing runs or changes.
 */
export async function runGodotPlaytestRepairLoop(options: {
  projectRoot: string;
  checkpointDir: string;
  supportedVersions: Readonly<Record<GameEngineKind, readonly string[]>>;
  budget: PlaytestBudget;
  runIdPrefix: string;
  repair?: { operation: GameEditOperation; newContent: string; approved: boolean };
  explicitBinaryPath?: string;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
}): Promise<GodotPlaytestLoopResult> {
  const budget = playtestBudgetSchema.parse(options.budget);
  const resolution = await resolveGodotBinary({
    ...(options.explicitBinaryPath ? { explicitPath: options.explicitBinaryPath } : {}),
    ...(options.env ? { env: options.env } : {}),
  });
  if (!resolution.ok) return { status: "binary-not-found", detail: resolution.detail, runs: [] };
  const detection = detectGameProject(
    await readMarkerFiles(options.projectRoot),
    options.supportedVersions,
  );
  if (!detection.ok)
    return { status: "project-refused", detail: detection.detail, detection, runs: [] };
  if (detection.engine !== "godot") {
    return {
      status: "project-refused",
      detail: "This lane runs Godot projects only; Unity has no executed lane yet.",
      detection,
      runs: [],
    };
  }
  const processOptions = {
    ...(options.env ? { env: options.env } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
  };
  const probe = await probeGodotVersion(resolution.path, processOptions);
  if (!probe.ok)
    return { status: "unsupported-version", detail: probe.detail, detection, runs: [] };
  const series = godotEngineSeries(probe.version);
  if (!series || !isSupportedEngineVersion(series, options.supportedVersions.godot)) {
    return {
      status: "unsupported-version",
      detail: `Godot ${probe.version} is not in the adapter's supported list.`,
      detection,
      runs: [],
    };
  }
  if (series !== detection.engineVersion) {
    return {
      status: "engine-version-mismatch",
      detail: `The project was made with Godot ${detection.engineVersion}; the binary is Godot ${probe.version}. Nothing was run.`,
      detection,
      runs: [],
    };
  }
  const runnerScriptPath = await writeGodotPlaytestRunner(options.checkpointDir);
  const binary = { path: resolution.path, source: resolution.source, version: probe.version };
  const firstRunId = `${options.runIdPrefix}-1`;
  const first = await runGodotPlaytestOnce({
    binaryPath: resolution.path,
    projectRoot: options.projectRoot,
    runId: firstRunId,
    budget,
    runnerScriptPath,
    ...processOptions,
  });
  const runs = [first];
  const stop = (status: GodotPlaytestLoopStatus, detail: string): GodotPlaytestLoopResult => ({
    status,
    detail,
    binary,
    detection,
    runs,
  });
  if (first.state !== "completed") {
    return stop("playtest-failed", `The first playtest ended ${first.state}; no edit was applied.`);
  }
  if (first.observedDefectIds.length === 0 && first.output.scriptErrors.length === 0) {
    return stop("no-defect", "The bounded playtest observed no defect.");
  }
  if (!options.repair) {
    return stop("defect-observed", "A defect was observed and no repair was proposed.");
  }
  if (options.signal?.aborted) {
    return stop("playtest-failed", "The loop was cancelled before the repair; no edit was applied.");
  }
  if (!options.repair.approved) {
    return stop("repair-not-approved", "The proposed repair was not approved; no file was changed.");
  }
  const edit = await applyGodotRepairEdit({
    projectRoot: options.projectRoot,
    checkpointDir: options.checkpointDir,
    runId: firstRunId,
    operation: options.repair.operation,
    newContent: options.repair.newContent,
  });
  if (!edit.applied) {
    return {
      status: "edit-refused",
      detail: `The repair edit was refused: ${edit.reason}.`,
      binary,
      detection,
      runs,
      edit,
    };
  }
  const secondRunId = `${options.runIdPrefix}-2`;
  const second = await runGodotPlaytestOnce({
    binaryPath: resolution.path,
    projectRoot: options.projectRoot,
    runId: secondRunId,
    budget,
    runnerScriptPath,
    ...processOptions,
  });
  runs.push(second);
  const defectId = first.observedDefectIds[0] ?? "script-error";
  const check = verifyRepair(
    {
      defectId,
      repairRunId: secondRunId,
      originalRunId: firstRunId,
      seed: budget.seed,
      beforeSha256: edit.beforeSha256,
      afterSha256: edit.afterSha256,
    },
    {
      runId: second.runId,
      seed: budget.seed,
      state: second.state,
      observedDefectIds: second.observedDefectIds,
      evidence: second.evidence,
    },
  );
  const verification: { ok: boolean; reason?: string } = check.ok
    ? { ok: true }
    : { ok: false, reason: check.reason };
  return {
    status: check.ok ? "repair-verified" : "repair-unverified",
    detail: check.ok
      ? "The repeat playtest no longer observes the defect."
      : `The repair is not verified: ${check.reason}.`,
    binary,
    detection,
    runs,
    edit,
    verification,
  };
}

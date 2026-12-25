/**
 * Game-engine scene editing and bounded playtest contract (specs/game-engine-playtest-loop.md).
 * Pure: no I/O, no processes. Project detection works on a list of root-relative marker paths the
 * Local Host has already read; the adapters, checkpoints and processes live in the Local Host and Main.
 */
import { z } from "zod";

export const GAME_ENGINE_KINDS = ["unity", "godot"] as const;
export type GameEngineKind = (typeof GAME_ENGINE_KINDS)[number];

/** Budget bounds. A run that asks for more than these is refused, not clamped. */
export const PLAYTEST_MAX_SECONDS = 600;
export const PLAYTEST_MAX_INPUT_EVENTS = 5_000;
export const PLAYTEST_MAX_FRAMES = 200_000;

export const PLAYTEST_RUN_STATES = [
  "queued",
  "starting",
  "running",
  "completed",
  "cancelled",
  "crashed",
  "timed-out",
  "interrupted",
] as const;
export type PlaytestRunState = (typeof PLAYTEST_RUN_STATES)[number];

const ACTIVE_STATES: ReadonlySet<PlaytestRunState> = new Set(["queued", "starting", "running"]);
const TERMINAL_STATES: ReadonlySet<PlaytestRunState> = new Set([
  "completed",
  "cancelled",
  "crashed",
  "timed-out",
  "interrupted",
]);

export const EVIDENCE_KINDS = [
  "compile",
  "unit-test",
  "playtest-observed",
  "visual",
  "playability",
  "performance",
] as const;
export type EvidenceKind = (typeof EVIDENCE_KINDS)[number];

/** Only these kinds can satisfy a playtest gate. Compile and unit-test success never do. */
const PLAYTEST_EVIDENCE: ReadonlySet<EvidenceKind> = new Set([
  "playtest-observed",
  "visual",
  "playability",
  "performance",
]);

export type ProjectDetection =
  | { ok: true; engine: GameEngineKind; markerPath: string; engineVersion: string }
  | { ok: false; reason: "no-engine-marker" | "ambiguous-engine" | "unsupported-version"; detail: string };

/**
 * Marker file and the fields that carry the editor or engine version, tried in order. For Godot the
 * `config/features` list carries the engine version ("4.2"); `config_version` is a file-format
 * version (5 for Godot 4 projects) and is only the fallback for projects without a features list.
 */
const ENGINE_MARKERS: Record<GameEngineKind, { path: string; versionPatterns: readonly RegExp[] }> = {
  unity: {
    path: "ProjectSettings/ProjectVersion.txt",
    versionPatterns: [/^m_EditorVersion:\s*([0-9]+\.[0-9]+\.[0-9a-z.]+)\s*$/mu],
  },
  godot: {
    path: "project.godot",
    versionPatterns: [
      /^config\/features\s*=\s*PackedStringArray\([^)\n]*"([0-9]+\.[0-9]+(?:\.[0-9]+)?)"/mu,
      /^config_version\s*=\s*([0-9]+)\s*$/mu,
    ],
  },
};

/**
 * Checks whether an engine version matches a declared adapter manifest entry: either an exact
 * member (e.g. `"4.4"`, `"4.8"`, `"6000.0.23f1"`) or an explicit `<major>.<minor>+` floor entry
 * (e.g. `"4.8+"`, matching any `<major>.<vMinor>[.<patch>]` with the same major and `vMinor >= minor`).
 */
export function isSupportedEngineVersion(
  version: string,
  supportedList: readonly string[],
): boolean {
  if (!version) return false;
  if (supportedList.includes(version)) return true;
  const parsed = /^([0-9]+)\.([0-9]+)(?:\.[0-9]+)?$/u.exec(version);
  if (!parsed) return false;
  const major = Number.parseInt(parsed[1]!, 10);
  const minor = Number.parseInt(parsed[2]!, 10);
  for (const entry of supportedList) {
    const range = /^([0-9]+)\.([0-9]+)\+$/u.exec(entry);
    if (!range) continue;
    const minMajor = Number.parseInt(range[1]!, 10);
    const minMinor = Number.parseInt(range[2]!, 10);
    if (major === minMajor && minor >= minMinor) return true;
  }
  return false;
}

/**
 * Detects the engine from root-relative marker contents. `files` maps each root-relative path that
 * exists to its UTF-8 text (only the marker files are read by the caller). `supportedVersions` is the
 * adapter manifest's exact list per engine; an unknown version is refused, never guessed.
 */
export function detectGameProject(
  files: Readonly<Record<string, string>>,
  supportedVersions: Readonly<Record<GameEngineKind, readonly string[]>>,
): ProjectDetection {
  const found = GAME_ENGINE_KINDS.filter((engine) => Object.hasOwn(files, ENGINE_MARKERS[engine].path));
  if (found.length === 0) {
    return { ok: false, reason: "no-engine-marker", detail: "No Unity or Godot project marker in the selected root." };
  }
  if (found.length > 1) {
    return { ok: false, reason: "ambiguous-engine", detail: "Both Unity and Godot markers are present." };
  }
  const engine = found[0] as GameEngineKind;
  const marker = ENGINE_MARKERS[engine];
  const markerText = files[marker.path] ?? "";
  const engineVersion = marker.versionPatterns.map((pattern) => pattern.exec(markerText)?.[1]).find(Boolean) ?? "";
  if (!engineVersion || !isSupportedEngineVersion(engineVersion, supportedVersions[engine])) {
    return {
      ok: false,
      reason: "unsupported-version",
      detail: engineVersion
        ? `${engine} version ${engineVersion} is not in the adapter's supported list.`
        : `${engine} version could not be read from ${marker.path}.`,
    };
  }
  return { ok: true, engine, markerPath: marker.path, engineVersion };
}

/**
 * Root-relative path check. Rejects absolute paths, drive letters, backslashes, NUL bytes, empty
 * segments, `.` and `..` segments. Symlink resolution is the Local Host's job and is not repeated here.
 */
export function validateRootRelativePath(path: string): { ok: true } | { ok: false; reason: string } {
  if (path.length === 0 || path.length > 1024) return { ok: false, reason: "length" };
  if (path.includes("\0")) return { ok: false, reason: "nul-byte" };
  if (path.includes("\\")) return { ok: false, reason: "backslash" };
  if (path.startsWith("/") || /^[A-Za-z]:/u.test(path)) return { ok: false, reason: "absolute" };
  for (const segment of path.split("/")) {
    if (segment === "" || segment === "." || segment === "..") return { ok: false, reason: "segment" };
  }
  return { ok: true };
}

export const sha256HexSchema = z.string().regex(/^[0-9a-f]{64}$/u, "Expected a lowercase SHA-256 hex digest.");

export const gameEditOperationSchema = z
  .object({
    kind: z.enum(["scene-patch", "script-replace"]),
    path: z.string().min(1).max(1024),
    expectedSha256: sha256HexSchema,
    /** Index within the run; together with the run ID it forms the idempotency key. */
    index: z.number().int().min(0).max(100_000),
  })
  .strict()
  .superRefine((value, ctx) => {
    const check = validateRootRelativePath(value.path);
    if (!check.ok) ctx.addIssue({ code: "custom", path: ["path"], message: `Invalid path: ${check.reason}.` });
    // Engine metadata, project settings and asset metadata are never rewritten by a script edit.
    if (value.kind === "script-replace" && isProtectedEnginePath(value.path)) {
      ctx.addIssue({ code: "custom", path: ["path"], message: "Engine metadata is not editable by script-replace." });
    }
  });
export type GameEditOperation = z.infer<typeof gameEditOperationSchema>;

export function isProtectedEnginePath(path: string): boolean {
  return (
    path === "project.godot" ||
    path.startsWith("ProjectSettings/") ||
    path.endsWith(".meta") ||
    path.startsWith(".godot/") ||
    path.startsWith("Library/")
  );
}

/** Refuses an edit when the file changed since the agent read it. The user's external edits win. */
export function checkEditPrecondition(
  operation: Pick<GameEditOperation, "expectedSha256">,
  currentSha256: string | null,
): { ok: true } | { ok: false; reason: "missing-file" | "stale" } {
  if (currentSha256 === null) return { ok: false, reason: "missing-file" };
  return currentSha256 === operation.expectedSha256 ? { ok: true } : { ok: false, reason: "stale" };
}

export const playtestBudgetSchema = z
  .object({
    seconds: z.number().int().min(1).max(PLAYTEST_MAX_SECONDS),
    inputEvents: z.number().int().min(1).max(PLAYTEST_MAX_INPUT_EVENTS),
    frames: z.number().int().min(1).max(PLAYTEST_MAX_FRAMES),
    seed: z.number().int().min(0).max(2_147_483_647),
    /** Network access is off unless a later, separately approved budget says otherwise. */
    networkAllowed: z.literal(false).default(false),
  })
  .strict();
export type PlaytestBudget = z.infer<typeof playtestBudgetSchema>;

export const playtestRunRecordSchema = z
  .object({
    runId: z.string().min(1).max(128),
    projectKey: z.string().min(1).max(1024),
    engine: z.enum(GAME_ENGINE_KINDS),
    engineVersion: z.string().min(1).max(64),
    state: z.enum(PLAYTEST_RUN_STATES),
    budget: playtestBudgetSchema,
    startedAt: z.string().datetime().optional(),
    endedAt: z.string().datetime().optional(),
  })
  .strict();
export type PlaytestRunRecord = z.infer<typeof playtestRunRecordSchema>;

/** One playtest per project at a time. Returns the active run that blocks the admission, if any. */
export function admitPlaytestRun(
  projectKey: string,
  active: readonly Pick<PlaytestRunRecord, "projectKey" | "runId" | "state">[],
): { ok: true } | { ok: false; reason: "project-busy"; blockingRunId: string } {
  const blocker = active.find((run) => run.projectKey === projectKey && ACTIVE_STATES.has(run.state));
  return blocker ? { ok: false, reason: "project-busy", blockingRunId: blocker.runId } : { ok: true };
}

export function isActiveRunState(state: PlaytestRunState): boolean {
  return ACTIVE_STATES.has(state);
}

export function isTerminalRunState(state: PlaytestRunState): boolean {
  return TERMINAL_STATES.has(state);
}

/**
 * Restart reconciliation: a run that was starting or running has no live owner after a restart, so
 * it becomes `interrupted`. Its edits are never replayed; a new run must be started by the user.
 */
export function reconcileRunAfterRestart(run: PlaytestRunRecord): PlaytestRunRecord {
  if (run.state === "starting" || run.state === "running" || run.state === "queued") {
    return { ...run, state: "interrupted" };
  }
  return run;
}

/** Cancellation is final: a cancelled or terminal run accepts no further transition. */
export function transitionRunState(
  current: PlaytestRunState,
  next: PlaytestRunState,
): { ok: true; state: PlaytestRunState } | { ok: false; reason: "terminal" | "invalid" } {
  if (isTerminalRunState(current)) return { ok: false, reason: "terminal" };
  const allowed: Record<PlaytestRunState, readonly PlaytestRunState[]> = {
    queued: ["starting", "cancelled", "interrupted"],
    starting: ["running", "crashed", "cancelled", "interrupted"],
    running: ["completed", "crashed", "cancelled", "timed-out", "interrupted"],
    completed: [],
    cancelled: [],
    crashed: [],
    "timed-out": [],
    interrupted: [],
  };
  return allowed[current].includes(next) ? { ok: true, state: next } : { ok: false, reason: "invalid" };
}

/** Idempotency key for one edit. A repeated delivery with the same key is a recorded no-op. */
export function editIdempotencyKey(runId: string, index: number): string {
  return `${runId}#${index}`;
}

export const defectRecordSchema = z
  .object({
    defectId: z.string().min(1).max(128),
    observedRunId: z.string().min(1).max(128),
    symptom: z.string().min(1).max(2000),
    seed: z.number().int().min(0).max(2_147_483_647),
    eventIndex: z.number().int().min(0),
    evidence: z.enum(EVIDENCE_KINDS),
    affectedPath: z.string().min(1).max(1024),
  })
  .strict();
export type DefectRecord = z.infer<typeof defectRecordSchema>;

/** A defect is reproducible only when a repeat run with the same seed observes it again. */
export function defectReproduction(
  defect: DefectRecord,
  repeatRuns: readonly { runId: string; seed: number; state: PlaytestRunState; observedDefectIds: readonly string[] }[],
): "reproduced" | "observed-once" {
  const repeated = repeatRuns.some(
    (run) =>
      run.runId !== defect.observedRunId &&
      run.seed === defect.seed &&
      run.state === "completed" &&
      run.observedDefectIds.includes(defect.defectId),
  );
  return repeated ? "reproduced" : "observed-once";
}

export const repairVerificationSchema = z
  .object({
    defectId: z.string().min(1).max(128),
    repairRunId: z.string().min(1).max(128),
    originalRunId: z.string().min(1).max(128),
    seed: z.number().int().min(0).max(2_147_483_647),
    /** Hashes of the touched files before and after the repair (proves an actual change). */
    beforeSha256: sha256HexSchema,
    afterSha256: sha256HexSchema,
  })
  .strict();
export type RepairVerification = z.infer<typeof repairVerificationSchema>;

/**
 * A repair is verified only when a later completed run with the same seed does not observe the
 * defect, the run is not the original one, and the file content actually changed. Compile or unit-test
 * success alone never verifies a repair.
 */
export function verifyRepair(
  repair: RepairVerification,
  repairRun: { runId: string; seed: number; state: PlaytestRunState; observedDefectIds: readonly string[]; evidence: readonly EvidenceKind[] },
): { ok: true } | { ok: false; reason: string } {
  if (repair.repairRunId === repair.originalRunId || repairRun.runId !== repair.repairRunId) {
    return { ok: false, reason: "not-a-repeat-run" };
  }
  if (repairRun.seed !== repair.seed) return { ok: false, reason: "seed-mismatch" };
  if (repairRun.state !== "completed") return { ok: false, reason: "run-not-completed" };
  if (repair.beforeSha256 === repair.afterSha256) return { ok: false, reason: "no-content-change" };
  if (repairRun.observedDefectIds.includes(repair.defectId)) return { ok: false, reason: "defect-still-observed" };
  if (!repairRun.evidence.some((kind) => PLAYTEST_EVIDENCE.has(kind))) {
    return { ok: false, reason: "no-playtest-evidence" };
  }
  return { ok: true };
}

/** Gates count only playtest-grade evidence. Compile, unit-test and empty sets never satisfy one. */
export function playtestGateSatisfied(evidence: readonly EvidenceKind[]): boolean {
  return evidence.some((kind) => PLAYTEST_EVIDENCE.has(kind));
}

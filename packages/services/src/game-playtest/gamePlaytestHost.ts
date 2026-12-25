// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// The Godot playtest-and-repair loop on the Local Host that owns the workspace
// (specs/game-engine-playtest-loop.md, "In the app", row 1529). Step by step, so the user approves
// the repair in the interface between the failing and the repeat playtest: start (detect, probe,
// first bounded headless run), propose a repair (a replacement script, read once), decide (only an
// approval applies it, with the hash precondition and a checkpoint, then the identical repeat run
// verifies it), cancel. Every Godot process runs with HOME in the session's private folder. A
// session left running when the Host stopped becomes `interrupted` and is never replayed.
import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, readdir, readFile, realpath, rename, writeFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import {
  detectGameProject,
  gameEditOperationSchema,
  isProtectedEnginePath,
  isSupportedEngineVersion,
  playtestBudgetSchema,
  verifyRepair,
  type PlaytestBudget,
} from "@orvlet/shared/game-engine-playtest";
import {
  GAME_PLAYTEST_ADAPTER_MANIFEST,
  GAME_PLAYTEST_DEFAULT_BUDGET,
  GAME_PLAYTEST_MAX_PROPOSAL_BYTES,
  gamePlaytestRequestSchema,
  type GamePlaytestResponse,
  type GamePlaytestRunView,
  type GamePlaytestSession,
} from "@orvlet/shared/game-playtest-service";
import { godotEngineSeries } from "@orvlet/shared/godot-playtest";
import {
  applyGodotRepairEdit,
  probeGodotVersion,
  readMarkerFiles,
  resolveGodotBinary,
  runGodotPlaytestOnce,
  writeGodotPlaytestRunner,
  type GodotPlaytestRunObservation,
} from "@orvlet/shared/godot-playtest-node";
import { realPathStaysInside } from "@orvlet/shared/node";
import type { IArtifactService } from "../artifacts/artifact.js";
import type { DesignTaskWorkspaceCheck } from "../artifacts/designDocuments.js";

const SESSION_ID = /^gp-[a-f0-9]{8}$/u;
const SUPPORTED = GAME_PLAYTEST_ADAPTER_MANIFEST.supported;

export interface GamePlaytestOptions {
  /** `<data>/game-playtest/v1`. */
  rootDir: () => string;
  /** The Host environment the engine's PATH, TMPDIR, LANG and ORVLET_GODOT_PATH come from. */
  env?: () => NodeJS.ProcessEnv;
  now?: () => string;
}

interface Scope {
  taskId: string;
  workspacePath: string;
  workspaceIdentity?: string;
}

const sha256 = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");

async function writeAtomic(path: string, data: string): Promise<void> {
  const temporary = `${path}.${process.pid}.${randomUUID().slice(0, 6)}.tmp`;
  await writeFile(temporary, data, "utf8");
  await rename(temporary, path);
}

function runView(observation: GodotPlaytestRunObservation, startedAt: string, endedAt: string): GamePlaytestRunView {
  return {
    runId: observation.runId,
    state: observation.state,
    exitCode: observation.exitCode,
    inputEvents: observation.output.inputEvents.slice(0, 1_000),
    defects: observation.output.defects.slice(0, 100),
    scriptErrors: observation.output.scriptErrors.slice(0, 100),
    playtestOk: observation.output.playtestOk,
    ...(observation.output.framesObserved !== undefined ? { framesObserved: observation.output.framesObserved } : {}),
    evidence: observation.evidence,
    startedAt,
    endedAt,
  };
}

export function createGamePlaytest(isTaskWorkspace: DesignTaskWorkspaceCheck, options: GamePlaytestOptions) {
  const now = options.now ?? (() => new Date().toISOString());
  const env = options.env ?? (() => process.env);
  /** Running sessions: id → its abort controller. Memory only. */
  const running = new Map<string, AbortController>();
  /** Project roots with a running session (one at a time per project). */
  const busyProjects = new Set<string>();
  const locks = new Map<string, Promise<unknown>>();
  let reconciled: Promise<void> | null = null;

  const serial = <T>(key: string, work: () => Promise<T>): Promise<T> => {
    const previous = locks.get(key) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(work);
    locks.set(key, next);
    void next.then(
      () => locks.get(key) === next && locks.delete(key),
      () => locks.get(key) === next && locks.delete(key),
    );
    return next;
  };
  const sessionDir = (id: string) => {
    if (!SESSION_ID.test(id)) throw new Error("That playtest session id is not valid.");
    return join(options.rootDir(), id);
  };
  const save = async (session: GamePlaytestSession) => {
    session.updatedAt = now();
    await mkdir(sessionDir(session.id), { recursive: true });
    await writeAtomic(join(sessionDir(session.id), "session.json"), `${JSON.stringify(session, null, 2)}\n`);
    return session;
  };
  const load = async (id: string): Promise<GamePlaytestSession> => {
    const raw = await readFile(join(sessionDir(id), "session.json"), "utf8").catch(() => {
      throw new Error(`There is no playtest session ${id}.`);
    });
    return JSON.parse(raw) as GamePlaytestSession;
  };
  /** Sessions a stopped Host left running become `interrupted`; nothing is resumed or replayed. */
  const reconcile = () =>
    (reconciled ??= (async () => {
      const entries = await readdir(options.rootDir(), { withFileTypes: true }).catch(() => []);
      for (const entry of entries) {
        if (!entry.isDirectory() || !SESSION_ID.test(entry.name) || running.has(entry.name)) continue;
        const session = await load(entry.name).catch(() => null);
        if (session && (session.state === "first-run" || session.state === "repeat-run")) {
          session.state = "interrupted";
          session.detail = "Orvlet stopped while this playtest ran. Its edits are not replayed; start a new playtest.";
          await save(session);
        }
      }
    })());
  const engineEnv = (id: string): NodeJS.ProcessEnv => {
    const source = env();
    return {
      ...(source.PATH ? { PATH: source.PATH } : {}),
      ...(source.TMPDIR ? { TMPDIR: source.TMPDIR } : {}),
      LANG: source.LANG ?? "en_US.UTF-8",
      HOME: join(sessionDir(id), "home"),
    };
  };
  const workspaceKey = (scope: Scope) => scope.workspaceIdentity?.trim() || scope.workspacePath;

  const admit = async (params: Scope): Promise<string> => {
    if (typeof params?.taskId !== "string" || typeof params.workspacePath !== "string" || !isAbsolute(params.workspacePath)) {
      throw new Error("The game playtest needs a task and a project folder.");
    }
    const info = await lstat(params.workspacePath).catch(() => null);
    if (!info?.isDirectory()) throw new Error(`The folder ${params.workspacePath} does not exist.`);
    const identity = typeof params.workspaceIdentity === "string" && params.workspaceIdentity.trim() ? params.workspaceIdentity : undefined;
    if (!(await isTaskWorkspace({ taskId: params.taskId, workspacePath: params.workspacePath, ...(identity ? { workspaceIdentity: identity } : {}) }))) {
      throw new Error("This task does not belong to that project.");
    }
    return realpath(params.workspacePath);
  };
  const owned = async (scope: Scope, id: string) => {
    const session = await load(id);
    if (session.workspace !== workspaceKey(scope)) throw new Error("That playtest belongs to another project.");
    return session;
  };

  /** One bounded headless run; the session records it whatever its outcome. */
  const playtest = async (session: GamePlaytestSession, runId: string, runnerScriptPath: string): Promise<GodotPlaytestRunObservation> => {
    const controller = new AbortController();
    running.set(session.id, controller);
    const startedAt = now();
    try {
      const observation = await runGodotPlaytestOnce({
        binaryPath: session.binary!.path,
        projectRoot: session.projectRoot,
        runId,
        budget: session.budget,
        runnerScriptPath,
        env: engineEnv(session.id),
        signal: controller.signal,
      });
      session.runs.push(runView(observation, startedAt, now()));
      return observation;
    } finally {
      running.delete(session.id);
    }
  };

  const start = async (scope: Scope, root: string, request: { projectRoot: string; binaryPath?: string | undefined; budget?: Omit<PlaytestBudget, "networkAllowed"> | undefined }) => {
    const projectRoot = await realpath(request.projectRoot).catch(() => null);
    if (!projectRoot || !(projectRoot === root || (await realPathStaysInside(root, projectRoot)))) {
      throw new Error("Choose a game project inside this task's project folder.");
    }
    if (busyProjects.has(projectRoot)) throw new Error("A playtest of this game project is already running.");
    const budget = playtestBudgetSchema.parse({ ...GAME_PLAYTEST_DEFAULT_BUDGET, ...request.budget, networkAllowed: false });
    busyProjects.add(projectRoot);
    try {
      const session: GamePlaytestSession = {
        id: `gp-${randomUUID().replace(/-/gu, "").slice(0, 8)}`,
        taskId: scope.taskId,
        workspace: workspaceKey(scope),
        projectRoot,
        createdAt: now(),
        updatedAt: now(),
        state: "first-run",
        detail: "Checking the engine and the project.",
        budget,
        runs: [],
      };
      await mkdir(join(sessionDir(session.id), "home"), { recursive: true });
      const refuse = async (detail: string) => {
        session.state = "refused";
        session.detail = detail;
        return save(session);
      };
      await save(session);
      const source = env();
      const resolution = await resolveGodotBinary({
        ...(request.binaryPath ? { explicitPath: request.binaryPath } : {}),
        env: {
          PATH: source.PATH,
          ...(source.HOME ? { HOME: source.HOME } : {}),
          ...(source.ORVLET_GODOT_PATH ? { ORVLET_GODOT_PATH: source.ORVLET_GODOT_PATH } : {}),
        },
        searchAppBundles: Boolean(source.HOME),
      });
      if (!resolution.ok) return refuse(resolution.detail);
      const detection = detectGameProject(await readMarkerFiles(projectRoot), SUPPORTED);
      session.detection = detection;
      if (!detection.ok) return refuse(detection.detail);
      if (detection.engine !== "godot") return refuse("This lane runs Godot projects only; Unity has no executed lane yet.");
      const probe = await probeGodotVersion(resolution.path, { env: engineEnv(session.id) });
      if (!probe.ok) return refuse(`The Godot binary did not report its version: ${probe.detail}`);
      const series = godotEngineSeries(probe.version);
      if (!series || !isSupportedEngineVersion(series, SUPPORTED.godot)) return refuse(`Godot ${probe.version} is not in the adapter's supported list (${SUPPORTED.godot.join(", ")}).`);
      if (series !== detection.engineVersion) {
        return refuse(`The project was made with Godot ${detection.engineVersion}; the binary is Godot ${probe.version}. Nothing was run.`);
      }
      session.binary = { path: resolution.path, source: resolution.source, version: probe.version };
      session.detail = "Running the bounded headless playtest.";
      await save(session);
      const runner = await writeGodotPlaytestRunner(join(sessionDir(session.id), "checkpoints"));
      const first = await playtest(session, `${session.id}-1`, runner);
      if (first.state === "cancelled") {
        session.state = "cancelled";
        session.detail = "The playtest was cancelled; no edit was applied.";
      } else if (first.state !== "completed") {
        session.state = "playtest-failed";
        session.detail = `The playtest ended ${first.state}; no edit was applied.`;
      } else if (first.observedDefectIds.length === 0 && first.output.scriptErrors.length === 0) {
        session.state = "no-defect";
        session.detail = "The bounded playtest observed no defect.";
      } else {
        session.state = "defect-observed";
        session.detail = first.observedDefectIds.length
          ? `Observed ${first.observedDefectIds.join(", ")}. Propose a repair to review it.`
          : "The playtest reported script errors. Propose a repair to review it.";
      }
      return save(session);
    } finally {
      busyProjects.delete(projectRoot);
    }
  };

  const propose = async (session: GamePlaytestSession, request: { path: string; replacementFile: string }) => {
    if (session.state !== "defect-observed" && session.state !== "repair-rejected") {
      throw new Error("A repair can be proposed only after a playtest observed a defect.");
    }
    const path = request.path.replace(/^res:\/\//u, "");
    if (isProtectedEnginePath(path)) throw new Error("Engine metadata and project settings are never rewritten by a repair.");
    const target = join(session.projectRoot, path);
    if (!(await realPathStaysInside(session.projectRoot, target))) throw new Error("The script must be inside the game project.");
    const current = await readFile(target).catch(() => null);
    if (!current) throw new Error(`The project has no file ${path}.`);
    const info = await lstat(request.replacementFile).catch(() => null);
    if (!info?.isFile()) throw new Error("The replacement file does not exist.");
    if (info.size > GAME_PLAYTEST_MAX_PROPOSAL_BYTES) throw new Error("The replacement file is larger than 256 KiB.");
    const replacement = await readFile(request.replacementFile, "utf8");
    const beforeSha256 = sha256(current);
    const operation = gameEditOperationSchema.safeParse({ kind: "script-replace", path, expectedSha256: beforeSha256, index: 0 });
    if (!operation.success) throw new Error(operation.error.issues[0]?.message ?? "That repair is not a valid edit.");
    const afterSha256 = sha256(replacement);
    if (afterSha256 === beforeSha256) throw new Error("The replacement is identical to the current script.");
    session.proposal = {
      path,
      replacementFile: request.replacementFile,
      beforeSha256,
      afterSha256,
      before: current.toString("utf8").slice(0, GAME_PLAYTEST_MAX_PROPOSAL_BYTES),
      after: replacement,
      proposedAt: now(),
    };
    delete session.edit;
    delete session.verification;
    session.state = "awaiting-approval";
    session.detail = `Review the repair of ${path}. Nothing changes until you approve it.`;
    return save(session);
  };

  const decide = async (session: GamePlaytestSession, approve: boolean) => {
    if (session.state !== "awaiting-approval" || !session.proposal || !session.binary) throw new Error("No repair is waiting for a decision.");
    const proposal = session.proposal;
    if (approve && busyProjects.has(session.projectRoot)) throw new Error("A playtest of this game project is already running.");
    proposal.decision = { approved: approve, at: now() };
    if (!approve) {
      session.state = "repair-rejected";
      session.detail = "The repair was rejected; no file was changed.";
      return save(session);
    }
    const firstRunId = session.runs[0]?.runId ?? `${session.id}-1`;
    const checkpoints = join(sessionDir(session.id), "checkpoints");
    const edit = await applyGodotRepairEdit({
      projectRoot: session.projectRoot,
      checkpointDir: checkpoints,
      runId: firstRunId,
      operation: { kind: "script-replace", path: proposal.path, expectedSha256: proposal.beforeSha256, index: 0 },
      newContent: proposal.after,
    });
    session.edit = edit.applied
      ? { applied: true, idempotencyKey: edit.idempotencyKey, beforeSha256: edit.beforeSha256, afterSha256: edit.afterSha256, checkpointPath: edit.checkpointPath }
      : { applied: false, reason: edit.reason, idempotencyKey: edit.idempotencyKey };
    if (!edit.applied) {
      session.state = "edit-refused";
      session.detail = edit.reason === "stale" ? "The script changed since the proposal; your edits were kept and nothing was applied." : `The repair was refused: ${edit.reason}.`;
      return save(session);
    }
    session.state = "repeat-run";
    session.detail = "Repair applied. Running the same playtest again.";
    await save(session);
    const runner = await writeGodotPlaytestRunner(checkpoints);
    busyProjects.add(session.projectRoot);
    let repeat: GodotPlaytestRunObservation;
    try {
      repeat = await playtest(session, `${session.id}-2`, runner);
    } finally {
      busyProjects.delete(session.projectRoot);
    }
    const first = session.runs[0];
    const defectId = first?.defects[0]?.defectId ?? "script-error";
    const check = verifyRepair(
      { defectId, repairRunId: repeat.runId, originalRunId: firstRunId, seed: session.budget.seed, beforeSha256: edit.beforeSha256, afterSha256: edit.afterSha256 },
      { runId: repeat.runId, seed: session.budget.seed, state: repeat.state, observedDefectIds: repeat.observedDefectIds, evidence: repeat.evidence },
    );
    session.verification = check.ok ? { ok: true } : { ok: false, reason: check.reason };
    if (repeat.state === "cancelled") {
      session.state = "cancelled";
      session.detail = "The repeat playtest was cancelled; the applied repair is not verified.";
    } else {
      session.state = check.ok ? "repair-verified" : "repair-unverified";
      session.detail = check.ok ? "The repeat playtest no longer observes the defect." : `The repair is not verified: ${check.reason}.`;
    }
    return save(session);
  };

  const handle = async (params: Scope & { request: unknown }): Promise<GamePlaytestResponse> => {
    const root = await admit(params);
    const parsed = gamePlaytestRequestSchema.safeParse(params.request);
    if (!parsed.success) throw new Error(`The game playtest request is not valid: ${parsed.error.issues[0]?.path.join(".") ?? ""} ${parsed.error.issues[0]?.message ?? ""}`.trim());
    await reconcile();
    const request = parsed.data;
    switch (request.kind) {
      case "status": {
        const source = env();
        const resolution = await resolveGodotBinary({
          ...(request.binaryPath ? { explicitPath: request.binaryPath } : {}),
          env: {
            PATH: source.PATH,
            ...(source.HOME ? { HOME: source.HOME } : {}),
            ...(source.ORVLET_GODOT_PATH ? { ORVLET_GODOT_PATH: source.ORVLET_GODOT_PATH } : {}),
          },
          searchAppBundles: Boolean(source.HOME),
        });
        return {
          kind: "status",
          binary: resolution.ok ? { ok: true, path: resolution.path, source: resolution.source } : { ok: false, detail: resolution.detail },
          supported: SUPPORTED,
        };
      }
      case "list": {
        const entries = await readdir(options.rootDir(), { withFileTypes: true }).catch(() => []);
        const sessions: GamePlaytestSession[] = [];
        for (const entry of entries) {
          if (!entry.isDirectory() || !SESSION_ID.test(entry.name)) continue;
          const session = await load(entry.name).catch(() => null);
          if (session && session.workspace === workspaceKey(params)) sessions.push(session);
        }
        return { kind: "sessions", sessions: sessions.sort((a, b) => b.createdAt.localeCompare(a.createdAt)) };
      }
      case "read":
        return { kind: "session", session: await owned(params, request.sessionId) };
      case "start":
        return { kind: "session", session: await start(params, root, request) };
      case "proposeRepair":
        return serial(`session:${request.sessionId}`, async () => ({ kind: "session", session: await propose(await owned(params, request.sessionId), request) }));
      case "decideRepair":
        return serial(`session:${request.sessionId}`, async () => ({ kind: "session", session: await decide(await owned(params, request.sessionId), request.approve) }));
      case "cancel": {
        await owned(params, request.sessionId);
        const controller = running.get(request.sessionId);
        controller?.abort();
        return { kind: "cancelled", cancelled: controller !== undefined };
      }
    }
  };
  return { handle };
}

/** Adds the game playtest to an artifact service (specs/game-engine-playtest-loop.md, "In the app"). */
export function withGamePlaytest(service: IArtifactService, isTaskWorkspace: DesignTaskWorkspaceCheck, options: GamePlaytestOptions): IArtifactService {
  const playtest = createGamePlaytest(isTaskWorkspace, options);
  return { ...service, gamePlaytest: (params) => playtest.handle(params) };
}


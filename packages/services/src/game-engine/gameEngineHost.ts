// SPDX-License-Identifier: Apache-2.0
/* eslint-disable max-lines -- one Local Host service owns every validated game-engine request; splitting the switch would spread the admission and save rules. */
// Copyright 2026 Orvlet contributors.
// The Local Host's game engine mode (specs/game-engine-mode.md, rows 2845, 2848, 2849, 2876, 2879,
// 2883, 2887). One validated request reaches the Host that owns the workspace; the Host creates the
// project, builds it with the local TypeScript toolchain, checks the target's hardware limits, serves
// the playable preview on loopback, records replays, stores save media and writes run logs.
import { randomBytes, randomUUID } from "node:crypto";
import { watch, type FSWatcher } from "node:fs";
import { cp, lstat, mkdir, readFile, realpath, readdir, rm, stat, writeFile } from "node:fs/promises";
import { join, relative } from "node:path";
import {
  GAME_TARGETS,
  GAME_HARDWARE_PROFILES,
  gameAccessibilitySchema,
  gameEngineRequestSchema,
  gamePlaytestReportSchema,
  gameReplaySchema,
  saveBackendForTarget,
  saveCapacityBytes,
  hardwareProfile,
  type GameEngineResponse,
  type GamePerformanceSample,
  type GamePlaytestReport,
  type GameProject,
  type GamePortMatrix,
  type GameRunRecord,
} from "@orvlet/shared/game-engine-mode";
import type { IArtifactService } from "../artifacts/artifact.js";
import type { DesignTaskWorkspaceCheck } from "../artifacts/designDocuments.js";
import { gameEngineDesignDocument } from "@orvlet/shared/game-engine-template-project";
import { exportStaticSite, buildProject, checkProject, listReplayRecords, verifyReplays, writeReplayRecord } from "./gameEngineBuild.js";
import { generateGameAssets, readGameAssets } from "./gameEngineAssets.js";
import { startEditorServer, readProjectLevel, writeProjectLevel, type EditorServer } from "./gameEngineEditor.js";
import { exportIosSimulatorApp, runIosSimulatorSelfTest } from "./gameEngineIos.js";
import { exportTvosSimulatorApp } from "./gameEngineTvos.js";
import { exportAndroidApk, runAndroidEmulatorSelfTest } from "./gameEngineAndroid.js";
import { exportNativeApp, nativeExportDestination, runNativeSelfTest } from "./gameEngineNative.js";
import { buildReleaseKit, buildStoreKit } from "./gameEngineKits.js";
import { runNetplayCheck } from "./gameEngineNetplay.js";
import { runNetplaySession } from "./gameEngineNetplaySession.js";
import { previewUrl, startPreview, type PreviewCallbacks, type PreviewServer } from "./gameEnginePreview.js";
import { runDebuggerCapture } from "../game-studio/debuggerHost.js";
import { startEngineEditorServer, type EngineEditorServer } from "../game-studio/engineEditor.js";
import { resolveInside } from "../game-studio/emulatorTools.js";
import {
  PROJECT_DESIGN,
  appendLog,
  admitWorkspace,
  detectToolchains,
  listProjects,
  loadProject,
  persistRunRecord,
  projectDirectory,
  readLog,
  readSaveEnvelope,
  saveProject,
  scaffoldProject,
  sha256,
  slugify,
  switchApuForProfile,
  targetRecord,
  writeAtomic,
  writeSaveEnvelope,
  type GameEngineOptions,
  type Scope,
} from "./gameEngineStore.js";

interface ActiveRun {
  preview: PreviewServer;
  projectRoot: string;
  project: GameProject;
  run: GameRunRecord;
  generation: number;
  buildId: string | null;
  watcher: FSWatcher[];
  timer: NodeJS.Timeout | null;
  lastStateWrite: number;
}

const RUN_ID = /^run-[a-f0-9]{8}$/u;

export function createGameEngine(isTaskWorkspace: DesignTaskWorkspaceCheck, options: GameEngineOptions) {
  const now = options.now ?? (() => new Date().toISOString());
  const env = options.env ?? (() => process.env);
  const active = new Map<string, ActiveRun>();
  const editors = new Map<string, EditorServer>();
  const engineEditors = new Map<string, EngineEditorServer>();
  const locks = new Map<string, Promise<unknown>>();
  const running = (projectId: string) => active.get(projectId);

  const closeEditor = async (projectId: string): Promise<void> => {
    const editor = editors.get(projectId);
    if (!editor) return;
    editors.delete(projectId);
    await editor.close().catch(() => undefined);
  };

  const closeEngineEditor = async (projectId: string): Promise<void> => {
    const editor = engineEditors.get(projectId);
    if (!editor) return;
    engineEditors.delete(projectId);
    await editor.close().catch(() => undefined);
  };

  const buildNative = async (root: string, project: GameProject): Promise<{ path: string; bytes: number; signed: boolean }> => {
    const lastBuild = project.builds.at(-1);
    if (!lastBuild?.ok) throw new Error("Build the game before exporting a macOS app.");
    const destination = nativeExportDestination(root, project);
    const exported = await exportNativeApp({ dist: join(root, "dist"), ...destination });
    project.nativePath = exported.path;
    await saveProject(root, project, now);
    return exported;
  };

  const latestPlaytest = async (root: string): Promise<{ report: GamePlaytestReport; videoPath: string } | null> => {
    const folder = join(root, ".orvlet/game/playtests");
    const entries = await readdir(folder, { withFileTypes: true }).catch(() => []);
    const reports: { report: GamePlaytestReport; videoPath: string }[] = [];
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const raw = await readFile(join(folder, entry.name, "report.json"), "utf8").catch(() => null);
      if (!raw) continue;
      const parsed = gamePlaytestReportSchema.safeParse(JSON.parse(raw));
      if (parsed.success) reports.push({ report: parsed.data, videoPath: join(folder, entry.name, parsed.data.video.path.split("/").at(-1) ?? "gameplay.webm") });
    }
    return reports.sort((a, b) => b.report.endedAt.localeCompare(a.report.endedAt))[0] ?? null;
  };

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

  const projectPath = async (workspace: string, projectId: string): Promise<{ root: string; project: GameProject }> => {
    for (const entry of await readdir(join(workspace, "game"), { withFileTypes: true }).catch(() => [])) {
      if (!entry.isDirectory()) continue;
      const root = join(workspace, "game", entry.name);
      const project = await loadProject(root).catch(() => null);
      if (project?.id !== projectId) continue;
      const resolved = await projectDirectory(workspace, project);
      return { root: resolved, project };
    }
    throw new Error(`There is no game project ${projectId} in this workspace.`);
  };

  const reconcile = async (root: string, project: GameProject): Promise<GameProject> => {
    const last = project.lastRun;
    if (!last || running(project.id) || (last.state !== "running" && last.state !== "starting")) return project;
    last.state = "interrupted";
    last.endedAt = now();
    await appendLog(last.logPath, `[${now()}] Orvlet stopped while this run was active. The run is marked interrupted and is not replayed.`);
    return saveProject(root, project, now);
  };

  const startRun = async (root: string, project: GameProject, renderer: "auto" | "webgpu" | "webgl2" = "auto"): Promise<{ project: GameProject; run: GameRunRecord; url: string }> => {
    if (running(project.id)) throw new Error("This game is already running. Stop it before starting another run.");
    const lastBuild = project.builds.at(-1);
    if (!lastBuild?.ok) throw new Error("Build the game before playing it.");
    const runId = `run-${randomUUID().replace(/-/gu, "").slice(0, 8)}`;
    const folder = join(root, ".orvlet/game/runs", runId);
    const logPath = join(folder, "run.log");
    await mkdir(folder, { recursive: true });
    await appendLog(logPath, `[${now()}] run ${runId} starting target=${project.target} build=${lastBuild.id}`);
    const backend = saveBackendForTarget(project.target, project.hardwareProfile);
    const capacity = saveCapacityBytes(backend, hardwareProfile(project.hardwareProfile));
    const run: GameRunRecord = {
      runId,
      projectId: project.id,
      target: project.target,
      state: "starting",
      startedAt: now(),
      endedAt: null,
      generation: 1,
      buildId: lastBuild.id,
      renderer: null,
      frames: null,
      fps: null,
      score: null,
      mods: [],
      replayIds: [],
      logPath,
      url: null,
    };
    const record: ActiveRun = { preview: null as unknown as PreviewServer, projectRoot: root, project, run, generation: 1, buildId: lastBuild.id, watcher: [], timer: null, lastStateWrite: 0 };
    const callbacks: PreviewCallbacks = {
      log: async (payload) => {
        await appendLog(logPath, `[${now()}] ${payload.level.toUpperCase()} ${payload.message}${payload.stack ? `\n${payload.stack}` : ""}`);
        if (payload.crash) {
          record.run.state = "crashed";
          record.run.endedAt = now();
          await persistRunRecord(root, record.run);
          record.project.lastRun = record.run;
          await saveProject(root, record.project, now);
        }
      },
      state: async (payload) => {
        if (typeof payload.frames === "number") record.run.frames = payload.frames;
        if (typeof payload.fps === "number") record.run.fps = payload.fps;
        if (typeof payload.score === "number") record.run.score = payload.score;
        if (typeof payload.renderer === "string" || payload.renderer === null) record.run.renderer = payload.renderer;
        if (Array.isArray(payload.mods)) record.run.mods = payload.mods;
        if (Date.now() - record.lastStateWrite > 1000) {
          record.lastStateWrite = Date.now();
          await persistRunRecord(root, record.run);
        }
      },
      save: async (body) => {
        const envelope = await writeSaveEnvelope(root, record.project, body.slot, body.backend, Buffer.from(body.bytesBase64, "base64"), body.stateDigest, now);
        await appendLog(logPath, `[${now()}] save ${envelope.slot} (${envelope.backend}, ${envelope.bytesBase64.length} base64 bytes)`);
        return { ok: true, save: envelope };
      },
      load: async (slot) => ({ save: await readSaveEnvelope(root, record.project, slot) }),
      playtest: async (body) => {
        const shaped = body.report as Record<string, unknown>;
        const id = typeof shaped.id === "string" ? shaped.id : `playtest-${Date.now().toString(36)}`;
        const folder = join(root, ".orvlet/game/playtests", id);
        await mkdir(folder, { recursive: true });
        const videoPath = join(folder, "gameplay.webm");
        await writeFile(videoPath, Buffer.from(body.videoBase64, "base64"));
        const video = (shaped.video ?? {}) as Record<string, unknown>;
        const parsed = gamePlaytestReportSchema.safeParse({
          ...shaped,
          projectId: record.project.id,
          video: { ...video, path: `.orvlet/game/playtests/${id}/gameplay.webm`, bytes: (await stat(videoPath)).size },
        });
        if (!parsed.success) {
          await appendLog(logPath, `[${now()}] playtest report refused: ${parsed.error.issues[0]?.message ?? "invalid"}`);
          return { ok: false, message: parsed.error.issues[0]?.message ?? "invalid playtest report" };
        }
        await writeFile(join(folder, "report.json"), `${JSON.stringify(parsed.data, null, 2)}\n`, "utf8");
        await appendLog(logPath, `[${now()}] playtest ${id} saved: cleared=${parsed.data.cleared} score=${parsed.data.score}/${parsed.data.gemsTotal} findings=${parsed.data.findings.length} videoBytes=${parsed.data.video.bytes}`);
        record.project.updatedAt = now();
        await saveProject(root, record.project, now);
        return { ok: true, report: parsed.data };
      },
      replay: async (body) => {
        if (body.frames !== body.digests.length) throw new Error("A replay needs one digest per frame.");
        const name = slugify(body.name).slice(0, 40) || "run";
        const id = `replay-${name}-${randomBytes(3).toString("hex")}`;
        const parsed = gameReplaySchema.safeParse({
          version: 1,
          id,
          projectId: record.project.id,
          target: record.project.target,
          createdAt: now(),
          seed: body.seed,
          frames: body.frames,
          inputs: body.inputs,
          digests: body.digests,
          engineSha256: sha256(await readFile(join(root, "dist/core.mjs")).catch(() => Buffer.alloc(0))),
          mods: body.mods,
          ...(body.startBytes ? { startBytes: body.startBytes } : {}),
        });
        if (!parsed.success) {
          await appendLog(logPath, `[${now()}] replay refused: ${parsed.error.issues[0]?.message ?? "invalid recording"}`);
          return { ok: false, replayId: "" };
        }
        await writeReplayRecord(root, parsed.data);
        record.run.replayIds = [...new Set([...record.run.replayIds, id])].slice(-200);
        await persistRunRecord(root, record.run);
        record.project.lastRun = record.run;
        await saveProject(root, record.project, now);
        await appendLog(logPath, `[${now()}] replay ${id} recorded (${body.frames} frames)`);
        return { ok: true, replayId: id };
      },
      version: () => ({ generation: record.generation, buildId: record.buildId }),
    };
    const preview = await startPreview(join(root, "dist"), callbacks);
    record.preview = preview;
    const url = previewUrl(preview, {
      seed: 7,
      backend,
      capacity,
      mods: project.mods.length > 0,
      crt: false,
      renderer,
      ...(project.accessibility ? { accessibility: { palette: project.accessibility.palette, speed: project.accessibility.speed, captions: project.accessibility.captions, remap: project.accessibility.remap } } : {}),
      coop: project.localCoop === true,
    });
    run.state = "running";
    run.url = url;
    record.project.lastRun = run;
    await persistRunRecord(root, run);
    await saveProject(root, project, now);
    const rebuild = () => {
      if (record.timer) clearTimeout(record.timer);
      record.timer = setTimeout(async () => {
        try {
          await appendLog(logPath, `[${now()}] source edit detected; rebuilding and relaunching`);
          const outcome = await buildProject(root, record.project, options, "edit");
          record.project.builds.push(outcome.build);
          await saveProject(root, record.project, now);
          if (outcome.ok) {
            record.generation += 1;
            record.run.generation = record.generation;
            record.buildId = outcome.build.id;
            record.run.buildId = outcome.build.id;
            await appendLog(logPath, `[${now()}] rebuild ${outcome.build.id} ready; the running page reloads it`);
          } else {
            await appendLog(logPath, `[${now()}] rebuild failed: ${outcome.build.message}`);
          }
        } catch (error) {
          await appendLog(logPath, `[${now()}] rebuild failed: ${error instanceof Error ? error.message : String(error)}`);
        }
      }, 600);
    };
    for (const folderName of ["src", "assets", "mods"]) record.watcher.push(watch(join(root, folderName), { recursive: true }, rebuild));
    record.watcher.push(watch(join(root, "index.html"), rebuild));
    active.set(project.id, record);
    await appendLog(logPath, `[${now()}] preview ${url}`);
    return { project: record.project, run, url };
  };

  const stopRun = async (root: string, project: GameProject, runId?: string): Promise<{ run: GameRunRecord; project: GameProject; replays: string[] }> => {
    const record = running(project.id);
    if (!record) throw new Error("This game is not running.");
    if (runId && record.run.runId !== runId) throw new Error("That run is not the active one; an earlier handle is refused.");
    if (record.timer) clearTimeout(record.timer);
    for (const watcher of record.watcher) watcher.close();
    await record.preview.close().catch(() => undefined);
    record.run.state = record.run.state === "crashed" ? "crashed" : "stopped";
    record.run.endedAt = now();
    await persistRunRecord(root, record.run);
    record.project.lastRun = record.run;
    await saveProject(root, record.project, now);
    await appendLog(record.run.logPath, `[${now()}] run ${record.run.runId} ${record.run.state}`);
    active.delete(project.id);
    return { run: record.run, project: record.project, replays: record.run.replayIds };
  };

  const portDesign = async (workspace: string, sourceRoot: string, source: GameProject, targets: readonly GameProject["target"][], toolchains: Awaited<ReturnType<typeof detectToolchains>>): Promise<GamePortMatrix> => {
    const id = `port-${Date.now().toString(36)}`;
    const entries: GamePortMatrix["targets"] = [];
    for (const targetId of new Set(targets)) {
      const target = GAME_TARGETS.find((entry) => entry.id === targetId);
      if (!target) continue;
      if (targetId === source.target) {
        entries.push({
          target: target.id,
          label: target.label,
          projectId: source.id,
          folder: source.folder,
          buildId: source.builds.at(-1)?.id ?? null,
          buildOk: source.builds.at(-1)?.ok ?? false,
          nativePath: source.nativePath ?? null,
          fidelity: target.fidelity,
          keeps: ["the same engine core and fixed 60 Hz simulation", "the same generated atlas and level file", "the same sound-chip driver and tracker", "the same accessibility settings and save record"],
          adapts: [`${target.shape.graphics} presentation`, `${target.shape.input} input`, `${target.shape.packaging} packaging`],
          notes: "This target is the source project, already built and playable.",
        });
        continue;
      }
      const slug = `${slugify(source.name)}-${target.id}`;
      const folder = `game/${slug}`;
      const variantRoot = join(workspace, folder);
      await rm(variantRoot, { recursive: true, force: true });
      await mkdir(variantRoot, { recursive: true });
      for (const name of ["src", "assets", "mods", "editor"]) await cp(join(sourceRoot, name), join(variantRoot, name), { recursive: true, errorOnExist: false }).catch(() => undefined);
      for (const name of ["index.html", "tsconfig.json", "README.md"]) await cp(join(sourceRoot, name), join(variantRoot, name)).catch(() => undefined);
      const profileId = target.family === "console" ? "gameboy-dmg" : "none";
      const variant = structuredClone(source);
      variant.id = `g-${randomUUID().replace(/-/gu, "").slice(0, 8)}`;
      variant.name = `${source.name} (${target.label})`;
      variant.folder = folder;
      variant.target = target.id;
      variant.hardwareProfile = profileId;
      variant.targetRecord = targetRecord(target, toolchains, now());
      variant.createdAt = now();
      variant.updatedAt = now();
      variant.builds = [];
      variant.saves = [];
      variant.lastRun = null;
      delete variant.nativePath;
      const design = gameEngineDesignDocument({
        name: variant.name,
        targetLabel: target.label,
        graphics: target.shape.graphics,
        input: target.shape.input,
        packaging: target.shape.packaging,
        frameBudgetMs: target.shape.frameBudgetMs,
        memoryBudgetMb: target.shape.memoryBudgetMb,
        language: target.family === "web" || target.family === "console" ? "TypeScript (hand-written, local type stripper)" : "Swift",
        createdBy: now(),
      });
      await writeAtomic(join(variantRoot, PROJECT_DESIGN), design);
      variant.designPath = PROJECT_DESIGN;
      variant.designSha256 = sha256(design);
      await saveProject(variantRoot, variant, now);
      const outcome = await buildProject(variantRoot, variant, options);
      variant.builds.push(outcome.build);
      let nativePath: string | null = null;
      if (outcome.ok && target.id === "ios-simulator") {
        try {
          const slug = slugify(variant.name);
          const exported = await exportIosSimulatorApp({ dist: join(variantRoot, "dist"), destination: join(variantRoot, "export", `${slug}-iOS`), appName: variant.name.replace(/[^A-Za-z0-9 _.-]/gu, "").slice(0, 60) || "Game", identifier: `local.orvlet.game.${variant.id}` });
          variant.nativePath = exported.path;
          nativePath = exported.path;
        } catch (error) {
          outcome.build.ok = false;
          outcome.build.message = `${outcome.build.message} iOS Simulator export failed: ${error instanceof Error ? error.message : String(error)}`;
        }
      }
      if (outcome.ok && target.id === "android") {
        try {
          const slug = slugify(variant.name);
          const exported = await exportAndroidApk({ dist: join(variantRoot, "dist"), destination: join(variantRoot, "export", `${slug}-Android`), appName: variant.name.replace(/[^A-Za-z0-9 _.-]/gu, "").slice(0, 60) || "Game", packageName: `local.orvlet.game.p${variant.id.replace(/[^a-z0-9]/giu, "").toLowerCase().slice(0, 24) || "game"}` });
          variant.nativePath = exported.path;
          nativePath = exported.path;
        } catch (error) {
          outcome.build.ok = false;
          outcome.build.message = `${outcome.build.message} Android export failed: ${error instanceof Error ? error.message : String(error)}`;
        }
      }
      if (outcome.ok && target.id === "appletv") {
        try {
          const slug = slugify(variant.name);
          const exported = await exportTvosSimulatorApp({ dist: join(variantRoot, "dist"), destination: join(variantRoot, "export", `${slug}-tvOS`), appName: variant.name.replace(/[^A-Za-z0-9 _.-]/gu, "").slice(0, 60) || "Game", identifier: `local.orvlet.game.${variant.id}.tv` });
          variant.nativePath = exported.path;
          nativePath = exported.path;
        } catch (error) {
          outcome.build.ok = false;
          outcome.build.message = `${outcome.build.message} tvOS Simulator export failed: ${error instanceof Error ? error.message : String(error)}`;
        }
      }
      if (outcome.ok && target.id === "macos-native") {
        try {
          const exported = await exportNativeApp({ dist: join(variantRoot, "dist"), ...nativeExportDestination(variantRoot, variant) });
          variant.nativePath = exported.path;
          nativePath = exported.path;
        } catch (error) {
          outcome.build.ok = false;
          outcome.build.message = `${outcome.build.message} Native export failed: ${error instanceof Error ? error.message : String(error)}`;
        }
      }
      await saveProject(variantRoot, variant, now);
      entries.push({
        target: target.id,
        label: target.label,
        projectId: variant.id,
        folder,
        buildId: outcome.build.id,
        buildOk: outcome.build.ok,
        nativePath,
        fidelity: target.fidelity,
        keeps: ["the same engine core and fixed 60 Hz simulation", "the same generated atlas and level file", "the same sound-chip driver and tracker", "the same accessibility settings and save record"],
        adapts: [`${target.shape.graphics} presentation`, `${target.shape.input} input`, `${target.shape.packaging} packaging`],
        notes: outcome.build.ok ? `Built for ${target.label}; ${nativePath ? "the standalone app self-test path is available" : "plays in the app's browser pane"}.` : outcome.build.message,
      });
    }
    return {
      version: 1,
      id,
      createdAt: now(),
      design: { name: source.name, sourceProjectId: source.id, designSha256: source.designSha256, levelDigest: source.levelDigest ?? 0 },
      targets: entries,
    };
  };

  const handle = async (params: Scope & { request: unknown }): Promise<GameEngineResponse> => {
    const workspace = await admitWorkspace(params, isTaskWorkspace);
    const parsed = gameEngineRequestSchema.safeParse(params.request);
    if (!parsed.success) throw new Error(`The game engine request is not valid: ${parsed.error.issues[0]?.path.join(".") ?? ""} ${parsed.error.issues[0]?.message ?? ""}`.trim());
    const request = parsed.data;
    const toolchains = await detectToolchains(env());
    switch (request.kind) {
      case "status":
      case "toolchains": {
        const projects: GameProject[] = [];
        for (const project of await listProjects(workspace)) {
          const root = await projectDirectory(workspace, project);
          projects.push(await reconcile(root, project));
        }
        return request.kind === "toolchains" ? { kind: "toolchains", toolchains } : { kind: "status", projects, toolchains };
      }
      case "list":
        return { kind: "projects", projects: await listProjects(workspace) };
      case "create": {
        const target = GAME_TARGETS.find((entry) => entry.id === request.target);
        if (!target) throw new Error(`Unknown target ${request.target}.`);
        const profileId = request.hardwareProfile ?? (target.family === "console" ? "gameboy-dmg" : "none");
        const profile = GAME_HARDWARE_PROFILES.find((entry) => entry.id === profileId);
        if (!profile) throw new Error(`Unknown hardware profile ${profileId}.`);
        await mkdir(join(workspace, "game"), { recursive: true });
        const gameFolder = await realpath(join(workspace, "game"));
        if (!(gameFolder === workspace || gameFolder.startsWith(`${workspace}/`))) throw new Error("The game folder is outside this task's project folder.");
        const base = slugify(request.name);
        let folder = `game/${base}`;
        for (let attempt = 2; attempt < 200; attempt += 1) {
          const exists = await lstat(join(workspace, folder)).catch(() => null);
          if (!exists) break;
          folder = `game/${base}-${attempt}`;
        }
        const root = join(workspace, folder);
        await mkdir(root, { recursive: true });
        const project = await scaffoldProject({ root, name: request.name.trim(), target, toolchains, now: now(), hardwareProfile: profile.id });
        project.folder = folder;
        project.hardwareProfile = profile.id;
        await saveProject(root, project, now);
        return { kind: "project", project };
      }
      case "read": {
        const { root, project } = await projectPath(workspace, request.projectId);
        return { kind: "project", project: await reconcile(root, project) };
      }
      case "selectTarget": {
        const { root, project } = await projectPath(workspace, request.projectId);
        const target = GAME_TARGETS.find((entry) => entry.id === request.target);
        if (!target) throw new Error(`Unknown target ${request.target}.`);
        const profileId = request.hardwareProfile ?? (target.family === "console" ? "gameboy-dmg" : "none");
        if (!GAME_HARDWARE_PROFILES.some((entry) => entry.id === profileId)) throw new Error(`Unknown hardware profile ${profileId}.`);
        const previousProfile = project.hardwareProfile;
        project.target = target.id;
        project.hardwareProfile = profileId;
        if (previousProfile !== profileId) await switchApuForProfile(root, previousProfile, profileId);
        project.targetRecord = targetRecord(target, toolchains, now());
        const design = gameEngineDesignDocument({
          name: project.name,
          targetLabel: target.label,
          graphics: target.shape.graphics,
          input: target.shape.input,
          packaging: target.shape.packaging,
          frameBudgetMs: target.shape.frameBudgetMs,
          memoryBudgetMb: target.shape.memoryBudgetMb,
          language: target.family === "web" || target.family === "console" ? "TypeScript (hand-written, local type stripper)" : "Swift",
          createdBy: now(),
        });
        await writeAtomic(join(root, PROJECT_DESIGN), design);
        project.designSha256 = sha256(design);
        return { kind: "project", project: await saveProject(root, project, now) };
      }
      case "check": {
        const { root, project } = await projectPath(workspace, request.projectId);
        return { kind: "check", result: await checkProject(root, await reconcile(root, project)) };
      }
      case "build":
        return serial(`build:${request.projectId}`, async () => {
          const { root, project } = await projectPath(workspace, request.projectId);
          if (running(project.id)) throw new Error("Stop the running game before building it.");
          if (project.target === "macos-native") {
            const outcome = await buildProject(root, await reconcile(root, project), options);
            project.builds.push(outcome.build);
            if (outcome.ok && outcome.build.ok) {
              const exported = await buildNative(root, project);
              outcome.build.message = `${outcome.build.message} Standalone macOS app: ${exported.path}.`;
            }
            const stored = await saveProject(root, project, now);
            return { kind: "build", result: outcome.build, project: stored };
          }
          const outcome = await buildProject(root, await reconcile(root, project), options);
          project.builds.push(outcome.build);
          const stored = await saveProject(root, project, now);
          return { kind: "build", result: outcome.build, project: stored };
        });
      case "play":
        return serial(`play:${request.projectId}`, async () => {
          const { root, project } = await projectPath(workspace, request.projectId);
          const current = await reconcile(root, project);
          if (current.target === "macos-native") {
            if (!current.nativePath) throw new Error("Build the game before playing it.");
            const runId = `run-${randomUUID().replace(/-/gu, "").slice(0, 8)}`;
            const folder = join(root, ".orvlet/game/runs", runId);
            const logPath = join(folder, "run.log");
            await mkdir(folder, { recursive: true });
            await appendLog(logPath, `[${now()}] native run ${runId} starting ${current.nativePath}`);
            const test = await runNativeSelfTest(current.nativePath, folder);
            const run: GameRunRecord = {
              runId,
              projectId: current.id,
              target: current.target,
              state: "stopped",
              startedAt: now(),
              endedAt: now(),
              generation: 1,
              buildId: current.builds.at(-1)?.id ?? null,
              renderer: test.result.renderer,
              frames: test.result.frames,
              fps: test.result.fps,
              score: typeof test.result.status.score === "number" ? test.result.status.score : null,
              mods: [],
              replayIds: [],
              logPath,
              url: null,
            };
            await appendLog(logPath, `[${now()}] native self-test: frames=${test.result.frames} renderer=${test.result.renderer} fps=${test.result.fps}`);
            await persistRunRecord(root, run);
            current.lastRun = run;
            const stored = await saveProject(root, current, now);
            return { kind: "play", view: { run, url: null, native: { path: current.nativePath, frames: test.result.frames, renderer: test.result.renderer, fps: test.result.fps, selfTestPath: test.path } }, project: stored };
          }
          const started = await startRun(root, current, request.renderer ?? "auto");
          return { kind: "play", view: { run: started.run, url: started.url }, project: started.project };
        });
      case "stop": {
        const { root, project } = await projectPath(workspace, request.projectId);
        const stopped = await stopRun(root, project, request.runId);
        return { kind: "stopped", run: stopped.run, project: stopped.project, replays: stopped.replays };
      }
      case "listReplays": {
        const { root, project } = await projectPath(workspace, request.projectId);
        await reconcile(root, project);
        return { kind: "replays", replays: await listReplayRecords(root), results: [] };
      }
      case "runReplays": {
        const { root, project } = await projectPath(workspace, request.projectId);
        await reconcile(root, project);
        const replays = await listReplayRecords(root);
        const results = await verifyReplays(join(root, "dist"), replays);
        return { kind: "replays", replays, results };
      }
      case "export": {
        const { root, project } = await projectPath(workspace, request.projectId);
        await reconcile(root, project);
        const exported = await exportStaticSite(root, slugify(project.name));
        return { kind: "export", path: exported.path, files: exported.files };
      }
      case "readSave": {
        const { root, project } = await projectPath(workspace, request.projectId);
        return { kind: "save", save: await readSaveEnvelope(root, await reconcile(root, project), request.slot) };
      }
      case "writeSave": {
        return serial(`save:${request.projectId}`, async () => {
          const { root, project } = await projectPath(workspace, request.projectId);
          const backend = saveBackendForTarget(project.target, project.hardwareProfile);
          const envelope = await writeSaveEnvelope(root, project, request.slot, backend, Buffer.from(request.bytesBase64, "base64"), request.stateDigest, now);
          const reloaded = await projectPath(workspace, request.projectId);
          return { kind: "saved", save: envelope, project: reloaded.project };
        });
      }
      case "setMods": {
        return serial(`mods:${request.projectId}`, async () => {
          const { root, project } = await projectPath(workspace, request.projectId);
          project.mods = request.enabled ? ["example-boost"] : [];
          return { kind: "project", project: await saveProject(root, project, now) };
        });
      }
      case "readLog": {
        const { root, project } = await projectPath(workspace, request.projectId);
        await reconcile(root, project);
        const runId = request.runId ?? project.lastRun?.runId;
        if (!runId || !RUN_ID.test(runId)) throw new Error("There is no run log yet.");
        const path = join(root, ".orvlet/game/runs", runId, "run.log");
        return { kind: "log", runId, path, text: await readLog(path) };
      }
      case "generateAssets": {
        return serial(`assets:${request.projectId}`, async () => {
          const { root, project } = await projectPath(workspace, request.projectId);
          const profile = hardwareProfile(project.hardwareProfile);
          const source = request.source ?? "procedural-local";
          let painter: ((prompt: string, width: number, height: number) => Promise<Uint8Array>) | undefined;
          if (source === "engine-image-model") {
            const engine = options.generateImage;
            if (!engine) throw new Error("No local image model is chosen for the Orvlet Engine. Choose one in Settings, Model library, Use for images, then generate art again.");
            const model = options.imageModel ? await options.imageModel() : "local";
            if (!model) throw new Error("No local image model is chosen for the Orvlet Engine.");
            painter = async (prompt, width, height) => {
              const result = await engine({ prompt, size: "256x256", count: 1, responseFormat: "b64_json", seed: request.seed });
              const png = result.images[0]?.png;
              if (!png || png.length === 0) throw new Error("The local image model returned no PNG.");
              const { decodePngToRgba, resizeRgba } = await import("./gameEngineAssets.js");
              return resizeRgba(decodePngToRgba(png), width, height).data;
            };
          }
          const generated = await generateGameAssets(root, { profile, seed: request.seed ?? 7, source, ...(painter ? { painter } : {}) });
          project.assetSource = generated.manifest.source;
          await saveProject(root, project, now);
          return { kind: "assets", manifest: generated.manifest, files: generated.files };
        });
      }
      case "assets": {
        const { root } = await projectPath(workspace, request.projectId);
        return { kind: "assets", manifest: await readGameAssets(root), files: [] };
      }
      case "editor": {
        const { root, project } = await projectPath(workspace, request.projectId);
        await closeEditor(project.id);
        const editor = await startEditorServer(root);
        editors.set(project.id, editor);
        const level = await readProjectLevel(root);
        return { kind: "editor", view: { url: editor.url, ...level } };
      }
      case "closeEditor": {
        await closeEditor(request.projectId);
        return { kind: "editorClosed" };
      }
      case "saveLevel": {
        return serial(`level:${request.projectId}`, async () => {
          const { root, project } = await projectPath(workspace, request.projectId);
          const digest = await writeProjectLevel(root, request.level);
          project.levelDigest = digest;
          await saveProject(root, project, now);
          return { kind: "level", level: request.level, digest };
        });
      }
      case "readLevel": {
        const { root } = await projectPath(workspace, request.projectId);
        return { kind: "level", ...(await readProjectLevel(root)) };
      }
      case "setAccessibility": {
        const { root, project } = await projectPath(workspace, request.projectId);
        project.accessibility = gameAccessibilitySchema.parse(request.accessibility);
        return { kind: "project", project: await saveProject(root, project, now) };
      }
      case "savePlaytest": {
        return serial(`playtest:${request.projectId}`, async () => {
          const { root, project } = await projectPath(workspace, request.projectId);
          const id = request.report.id;
          const folder = join(root, ".orvlet/game/playtests", id);
          await mkdir(folder, { recursive: true });
          const videoPath = join(folder, "gameplay.webm");
          await writeFile(videoPath, Buffer.from(request.videoBase64, "base64"));
          const report = gamePlaytestReportSchema.parse({
            ...request.report,
            projectId: project.id,
            video: { ...request.report.video, path: `.orvlet/game/playtests/${id}/gameplay.webm`, bytes: (await stat(videoPath)).size },
          });
          await writeFile(join(folder, "report.json"), `${JSON.stringify(report, null, 2)}\n`, "utf8");
          await appendLog(join(root, ".orvlet/game/playtest.log"), `[${now()}] ${id} strategy=${report.strategy} frames=${report.frames} cleared=${report.cleared} score=${report.score}/${report.gemsTotal} findings=${report.findings.length} videoBytes=${report.video.bytes}`);
          return { kind: "playtest", report, path: folder };
        });
      }
      case "listPlaytests": {
        const { root } = await projectPath(workspace, request.projectId);
        const folder = join(root, ".orvlet/game/playtests");
        const reports: GamePlaytestReport[] = [];
        for (const entry of await readdir(folder, { withFileTypes: true }).catch(() => [])) {
          if (!entry.isDirectory()) continue;
          const raw = await readFile(join(folder, entry.name, "report.json"), "utf8").catch(() => null);
          if (!raw) continue;
          const parsed = gamePlaytestReportSchema.safeParse(JSON.parse(raw));
          if (parsed.success) reports.push(parsed.data);
        }
        return { kind: "playtests", reports: reports.sort((a, b) => b.endedAt.localeCompare(a.endedAt)) };
      }
      case "exportNative": {
        return serial(`native:${request.projectId}`, async () => {
          const { root, project } = await projectPath(workspace, request.projectId);
          const exported = await buildNative(root, project);
          const test = await runNativeSelfTest(exported.path, join(root, ".orvlet/game/native-tests"));
          await appendLog(join(root, ".orvlet/game/native.log"), `[${now()}] exported ${exported.path} (${exported.bytes} bytes) self-test frames=${test.result.frames} renderer=${test.result.renderer}`);
          return { kind: "native", path: exported.path, bytes: exported.bytes, signed: exported.signed, selfTest: { frames: test.result.frames, renderer: test.result.renderer, fps: test.result.fps, path: test.path } };
        });
      }
      case "exportIos": {
        return serial(`ios:${request.projectId}`, async () => {
          const { root, project } = await projectPath(workspace, request.projectId);
          const lastBuild = project.builds.at(-1);
          if (!lastBuild?.ok) throw new Error("Build the game before exporting an iOS Simulator app.");
          const slug = slugify(project.name);
          const appName = project.name.replace(/[^A-Za-z0-9 _.-]/gu, "").slice(0, 60) || "Game";
          const identifier = `local.orvlet.game.${project.id}`;
          const exported = await exportIosSimulatorApp({ dist: join(root, "dist"), destination: join(root, "export", `${slug}-iOS`), appName, identifier });
          project.nativePath = exported.path;
          await saveProject(root, project, now);
          const run = await runIosSimulatorSelfTest({ appPath: exported.path, identifier, deviceName: request.deviceName ?? "orvlet-game-ios", outDir: join(root, ".orvlet/game/ios-tests"), createFamily: "iOS" });
          await appendLog(join(root, ".orvlet/game/native.log"), `[${now()}] exported ${exported.path} to ${run.device} self-test frames=${run.frames} renderer=${run.renderer}`);
          return { kind: "ios", path: exported.path, signed: exported.signed, device: run.device, udid: run.udid, selfTest: { frames: run.frames, renderer: run.renderer, fps: run.fps, path: join(root, ".orvlet/game/ios-tests/ios-self-test.json") }, screenshot: run.screenshot };
        });
      }
      case "exportTvos": {
        return serial(`tvos:${request.projectId}`, async () => {
          const { root, project } = await projectPath(workspace, request.projectId);
          const lastBuild = project.builds.at(-1);
          if (!lastBuild?.ok) throw new Error("Build the game before exporting a tvOS Simulator app.");
          const slug = slugify(project.name);
          const appName = project.name.replace(/[^A-Za-z0-9 _.-]/gu, "").slice(0, 60) || "Game";
          const identifier = `local.orvlet.game.${project.id}.tv`;
          const exported = await exportTvosSimulatorApp({ dist: join(root, "dist"), destination: join(root, "export", `${slug}-tvOS`), appName, identifier });
          const run = await runIosSimulatorSelfTest({ appPath: exported.path, identifier, deviceName: request.deviceName ?? "orvlet-game-tvos", outDir: join(root, ".orvlet/game/tvos-tests"), label: "tvos", createFamily: "tvOS" });
          await appendLog(join(root, ".orvlet/game/native.log"), `[${now()}] exported ${exported.path} to ${run.device} self-test frames=${run.frames} renderer=${run.renderer}`);
          return { kind: "tvos", path: exported.path, signed: exported.signed, device: run.device, udid: run.udid, selfTest: { frames: run.frames, renderer: run.renderer, fps: run.fps, path: join(root, ".orvlet/game/tvos-tests/tvos-self-test.json") }, screenshot: run.screenshot };
        });
      }
      case "exportAndroid": {
        return serial(`android:${request.projectId}`, async () => {
          const { root, project } = await projectPath(workspace, request.projectId);
          const lastBuild = project.builds.at(-1);
          if (!lastBuild?.ok) throw new Error("Build the game before exporting an Android app.");
          const slug = slugify(project.name);
          const appName = project.name.replace(/[^A-Za-z0-9 _.-]/gu, "").slice(0, 60) || "Game";
          const packageName = `local.orvlet.game.p${project.id.replace(/[^a-z0-9]/giu, "").toLowerCase().slice(0, 24) || "game"}`;
          const exported = await exportAndroidApk({ dist: join(root, "dist"), destination: join(root, "export", `${slug}-Android`), appName, packageName });
          const run = await runAndroidEmulatorSelfTest({ apkPath: exported.path, packageName, avd: request.avd ?? "orvlet-game-test", outDir: join(root, ".orvlet/game/android-tests") });
          await appendLog(join(root, ".orvlet/game/native.log"), `[${now()}] built ${exported.path} on ${run.avd} self-test frames=${run.frames} renderer=${run.renderer}`);
          return { kind: "android", path: exported.path, bytes: exported.bytes, packageName, avd: run.avd, screen: run.screen, selfTest: { frames: run.frames, renderer: run.renderer, fps: run.fps, path: join(root, ".orvlet/game/android-tests/android-self-test.json") }, screenshot: run.screenshot };
        });
      }
      case "savePerformance": {
        return serial(`perf:${request.projectId}`, async () => {
          const { root } = await projectPath(workspace, request.projectId);
          const folder = join(root, ".orvlet/game/performance");
          await mkdir(folder, { recursive: true });
          const sorted = [...request.sample.frameTimesMs].sort((a, b) => a - b);
          const percentile = (value: number) => sorted[Math.min(sorted.length - 1, Math.max(0, Math.round((value / 100) * (sorted.length - 1))))]!;
          const { execFile } = await import("node:child_process");
          const { promisify } = await import("node:util");
          const exec = promisify(execFile);
          const chip = await exec("/usr/sbin/sysctl", ["-n", "machdep.cpu.brand_string"]).then(({ stdout }) => stdout.trim()).catch(() => "Apple Silicon");
          const memory = await exec("/usr/sbin/sysctl", ["-n", "hw.memsize"]).then(({ stdout }) => Number.parseInt(stdout.trim(), 10)).catch(() => 0);
          const hardware = `${chip}${memory ? `, ${Math.round(memory / 1024 ** 3)} GB unified memory` : ""}`;
          const sample: GamePerformanceSample = {
            version: 1,
            renderer: request.sample.renderer,
            frames: request.sample.frames,
            targetFps: request.sample.targetFps,
            frameTimesMs: request.sample.frameTimesMs,
            p50Ms: Math.round(percentile(50) * 100) / 100,
            p95Ms: Math.round(percentile(95) * 100) / 100,
            p99Ms: Math.round(percentile(99) * 100) / 100,
            memoryBytes: request.sample.memoryBytes,
            hardware,
          };
          const graph = join(folder, "frame-time.svg");
          const width = 900;
          const height = 240;
          const max = Math.max(sample.p95Ms * 1.4, 16.7);
          const points = sample.frameTimesMs.map((value, index) => `${(index / Math.max(1, sample.frameTimesMs.length - 1)) * width},${height - (Math.min(max, value) / max) * height}`).join(" ");
          const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}"><rect width="${width}" height="${height}" fill="#0b1020"/><line x1="0" y1="${height - (16.7 / max) * height}" x2="${width}" y2="${height - (16.7 / max) * height}" stroke="#f4d35e" stroke-dasharray="6 4"/><polyline fill="none" stroke="#8bac0f" stroke-width="1" points="${points}"/><text x="8" y="18" fill="#e8eef7" font-family="monospace" font-size="12">frame time ms, p50 ${sample.p50Ms} / p95 ${sample.p95Ms} / p99 ${sample.p99Ms} - ${sample.renderer} - ${hardware}</text></svg>\n`;
          await writeFile(graph, svg, "utf8");
          const path = join(folder, `${Date.now()}-report.json`);
          await writeFile(path, `${JSON.stringify(sample, null, 2)}\n`, "utf8");
          return { kind: "performance", sample, path, graph };
        });
      }
      case "buildRelease": {
        return serial(`release:${request.projectId}`, async () => {
          const { root, project } = await projectPath(workspace, request.projectId);
          if (!project.nativePath) await buildNative(root, project);
          if (!project.builds.at(-1)?.ok) throw new Error("Build the game before making a release kit.");
          const test = await runNativeSelfTest(project.nativePath!, join(root, ".orvlet/game/native-tests"), true);
          const screenshot = test.captures[0] ? await readFile(test.captures[0]) : undefined;
          const controls = project.target === "console-style" ? "D-pad or left stick: move\nA button: jump\nStart: restart after the goal" : "Left/Right or A/D: move\nSpace/W/Up: jump\nEnter: restart after the goal";
          const kit = await buildReleaseKit(root, project, { dist: join(root, "dist"), nativePath: project.nativePath!, appName: nativeExportDestination(root, project).appName, ...(screenshot ? { screenshot } : {}), controls });
          await mkdir(join(root, ".orvlet/game"), { recursive: true });
          await writeFile(join(root, ".orvlet/game/release.json"), `${JSON.stringify(kit, null, 2)}\n`, "utf8");
          return { kind: "release", kit };
        });
      }
      case "buildStore": {
        return serial(`store:${request.projectId}`, async () => {
          const { root, project } = await projectPath(workspace, request.projectId);
          if (!project.nativePath) await buildNative(root, project);
          const latest = await latestPlaytest(root);
          const releaseRaw = await readFile(join(root, ".orvlet/game/release.json"), "utf8").catch(() => null);
          if (!releaseRaw) throw new Error("Make the physical release kit first; store packaging uses its disc image.");
          const release = JSON.parse(releaseRaw) as import("@orvlet/shared/game-engine-mode").GameReleaseKit;
          // A ROM the project built for a cartridge console (console/game.gb or console/game.gba) gets a cartridge package.
          const cartridge = await findCartridgeRom(root);
          const kit = await buildStoreKit(root, project, {
            ...(cartridge ? { cartridge } : {}),
            screenshots: request.screenshots ?? [],
            trailerPath: latest?.videoPath ?? null,
            nativePath: project.nativePath!,
            appName: nativeExportDestination(root, project).appName,
            release,
          });
          await writeFile(join(root, ".orvlet/game/store.json"), `${JSON.stringify(kit, null, 2)}\n`, "utf8");
          return { kind: "store", kit };
        });
      }
      case "port": {
        return serial(`port:${request.projectId}`, async () => {
          const { root, project } = await projectPath(workspace, request.projectId);
          const matrix = await portDesign(workspace, root, project, request.targets ?? ["web", "console-style", "macos-native"], toolchains);
          await mkdir(join(root, ".orvlet/game"), { recursive: true });
          await writeFile(join(root, ".orvlet/game/ports.json"), `${JSON.stringify(matrix, null, 2)}\n`, "utf8");
          return { kind: "ports", matrix, built: matrix.targets.map((entry) => ({ projectId: entry.projectId, target: entry.target, ok: entry.buildOk, message: entry.notes })) };
        });
      }
      case "netplay": {
        const { root } = await projectPath(workspace, request.projectId);
        const report = request.transport === "udp"
          ? await runNetplaySession(root, { frames: request.frames, latencyFrames: request.latencyFrames, lossPercent: request.lossPercent })
          : await runNetplayCheck(root, { frames: request.frames, latencyFrames: request.latencyFrames, lossPercent: request.lossPercent });
        const folder = join(root, ".orvlet/game/netplay");
        await mkdir(folder, { recursive: true });
        const path = join(folder, `${report.id}.json`);
        await writeFile(path, `${JSON.stringify(report, null, 2)}\n`, "utf8");
        return { kind: "netplay", report, path };
      }
      case "setLocalCoop": {
        const { root, project } = await projectPath(workspace, request.projectId);
        project.localCoop = request.enabled;
        return { kind: "project", project: await saveProject(root, project, now) };
      }
      case "debugger":
        return serial(`debugger:${request.projectId}`, async () => {
          const { root } = await projectPath(workspace, request.projectId);
          const view = await runDebuggerCapture({
            root,
            source: request.source,
            frames: request.frames ?? 120,
            cacheDir: join(options.rootDir(), "mgba-debug"),
            env: env(),
          });
          return { kind: "debugger", view };
        });
      case "engineEditor": {
        const { root } = await projectPath(workspace, request.projectId);
        await closeEngineEditor(request.projectId);
        const engineDir = await resolveInside({ root, cacheDir: join(options.rootDir(), "mgba-debug"), env: env() }, request.dir);
        const editor = await startEngineEditorServer(engineDir);
        engineEditors.set(request.projectId, editor);
        return { kind: "engineEditor", view: { url: editor.url, format: editor.format, levelPath: relative(root, editor.levelPath) } };
      }
      case "closeEngineEditor": {
        await closeEngineEditor(request.projectId);
        return { kind: "engineEditorClosed" };
      }
    }
  };

  return { handle, stopAll: async () => { for (const [id, record] of active) { await stopRun(record.projectRoot, record.project).catch(() => undefined); active.delete(id); } for (const id of [...editors.keys()]) await closeEditor(id); for (const id of [...engineEditors.keys()]) await closeEngineEditor(id); } };
}

/** Adds game engine mode to an artifact service (specs/game-engine-mode.md). */
export function withGameEngine(service: IArtifactService, isTaskWorkspace: DesignTaskWorkspaceCheck, options: GameEngineOptions): IArtifactService {
  const engine = createGameEngine(isTaskWorkspace, options);
  return { ...service, gameEngine: (params) => engine.handle(params) };
}

async function findCartridgeRom(root: string): Promise<{ romPath: string; platform: "game-boy" | "game-boy-advance" } | null> {
  for (const [name, platform] of [["game.gb", "game-boy"], ["game.gba", "game-boy-advance"]] as const) {
    const romPath = join(root, "console", name);
    if (await stat(romPath).then((info) => info.isFile(), () => false)) return { romPath, platform };
  }
  return null;
}

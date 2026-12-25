// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Game engine mode storage: workspace admission, the project record inside the user's folder, the
// generated engine sources, and the toolchain record for the chosen target
// (specs/game-engine-mode.md, rows 2845, 2848, 2849).
import { createHash, randomUUID } from "node:crypto";
import { appendFile, access, lstat, mkdir, readFile, readdir, realpath, rename, stat, writeFile } from "node:fs/promises";
import { constants as fsConstants } from "node:fs";
import { dirname, isAbsolute, join, sep } from "node:path";
import {
  GAME_RUN_LOG_MAX_BYTES,
  GAME_TARGETS,
  GAME_PROJECT_VERSION,
  gameProjectSchema,
  gameSaveEnvelopeSchema,
  hardwareProfile,
  saveBackendForTarget,
  saveCapacityBytes,
  type GameProject,
  type GameRunRecord,
  type GameSaveEnvelope,
  type GameTargetDefinition,
  type GameTargetRecord,
  type GameToolchainView,
} from "@orvlet/shared/game-engine-mode";
import { GAME_APU_TEMPLATE } from "@orvlet/shared/game-engine-template-apu";
import { GAME_SOUND_CHIP_IDS, gameChipTemplate, type GameSoundChipId } from "@orvlet/shared/game-engine-template-chips";
import { GAME_CORE_TEMPLATE } from "@orvlet/shared/game-engine-template-core";
import { GAME_KERNEL_C_TEMPLATE } from "@orvlet/shared/game-engine-template-kernel";
import { GAME_RENDERER_TYPE_TEMPLATE, GAME_RENDERER_WEBGL2_TEMPLATE, GAME_RENDERER_WEBGPU_TEMPLATE } from "@orvlet/shared/game-engine-template-renderers";
import { GAME_RUNTIME_TEMPLATE } from "@orvlet/shared/game-engine-template-runtime";
import {
  GAME_EDITOR_HTML_TEMPLATE,
  GAME_EDITOR_JS_TEMPLATE,
  GAME_INDEX_HTML_TEMPLATE,
  GAME_EXAMPLE_MOD_TEMPLATE,
  GAME_PROJECT_README_TEMPLATE,
  GAME_PROJECT_TSCONFIG_TEMPLATE,
  GAME_SCENE_TEMPLATE,
  gameEngineDesignDocument,
} from "@orvlet/shared/game-engine-template-project";
import { DEFAULT_GAME_ACCESSIBILITY, defaultGameLevel, levelDigest } from "@orvlet/shared/game-engine-mode";
import { realPathStaysInside } from "@orvlet/shared/node";
import type { DesignTaskWorkspaceCheck } from "../artifacts/designDocuments.js";
import { generateGameAssets } from "./gameEngineAssets.js";

export interface GameEngineOptions {
  /** `<data>/game-engine/v1`; run state lives with the project, this only holds per-Host scratch. */
  rootDir: () => string;
  env?: () => NodeJS.ProcessEnv;
  now?: () => string;
  /** The Orvlet Engine's local image model, when the user has chosen one (row 2874). */
  generateImage?: (request: { prompt: string; size: string; count: number; responseFormat: "b64_json"; seed?: number }) => Promise<{ images: readonly { png?: Uint8Array }[] }>;
  imageModel?: () => Promise<string | null>;
}

export interface Scope {
  taskId: string;
  workspacePath: string;
  workspaceIdentity?: string;
}

export const GAME_FOLDER = "game";
export const PROJECT_RECORD = ".orvlet/game/project.json";
export const PROJECT_DESIGN = ".orvlet/game/engine-design.md";

export const sha256 = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");

export async function writeAtomic(path: string, data: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.${randomUUID().slice(0, 6)}.tmp`;
  await writeFile(temporary, data, "utf8");
  await rename(temporary, path);
}

export function slugify(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "-")
    .replace(/^-+|-+$/gu, "")
    .slice(0, 48);
  return slug || "game";
}

export function workspaceKey(scope: Scope): string {
  return scope.workspaceIdentity?.trim() || scope.workspacePath;
}

/** Validates the tool request's project folder, the task ownership and the real path. */
export async function admitWorkspace(params: Scope, isTaskWorkspace: DesignTaskWorkspaceCheck): Promise<string> {
  if (typeof params?.taskId !== "string" || typeof params?.workspacePath !== "string" || !isAbsolute(params.workspacePath)) {
    throw new Error("Game engine mode needs a task and a project folder.");
  }
  const info = await lstat(params.workspacePath).catch(() => null);
  if (!info?.isDirectory()) throw new Error(`The folder ${params.workspacePath} does not exist.`);
  const identity = typeof params.workspaceIdentity === "string" && params.workspaceIdentity.trim() ? params.workspaceIdentity : undefined;
  if (!(await isTaskWorkspace({ taskId: params.taskId, workspacePath: params.workspacePath, ...(identity ? { workspaceIdentity: identity } : {}) }))) {
    throw new Error("This task does not belong to that project.");
  }
  return realpath(params.workspacePath);
}

/** The project directory, refusing a record whose folder escapes the workspace. */
export async function projectDirectory(workspace: string, project: Pick<GameProject, "folder">): Promise<string> {
  const candidate = join(workspace, project.folder);
  const resolved = await realpath(candidate).catch(() => null);
  if (!resolved || !(resolved === workspace || (await realPathStaysInside(workspace, resolved)))) {
    throw new Error("That game project is outside this task's project folder.");
  }
  return resolved;
}

export async function loadProject(root: string): Promise<GameProject> {
  const raw = await readFile(join(root, PROJECT_RECORD), "utf8").catch(() => {
    throw new Error("That folder is not a game project made by Orvlet (no .orvlet/game/project.json).");
  });
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("The game project record is not valid JSON; nothing was changed.");
  }
  const result = gameProjectSchema.safeParse(parsed);
  if (!result.success) throw new Error(`The game project record is not in a version this Orvlet understands: ${result.error.issues[0]?.message ?? "invalid"}.`);
  return result.data;
}

export async function saveProject(root: string, project: GameProject, now: () => string): Promise<GameProject> {
  project.updatedAt = now();
  project.builds = project.builds.slice(-20);
  project.saves = project.saves.slice(-50);
  await writeAtomic(join(root, PROJECT_RECORD), `${JSON.stringify(project, null, 2)}\n`);
  return project;
}

export async function listProjects(workspace: string): Promise<GameProject[]> {
  const folder = join(workspace, GAME_FOLDER);
  const entries = await readdir(folder, { withFileTypes: true }).catch(() => []);
  const projects: GameProject[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const root = join(folder, entry.name);
    const project = await loadProject(root).catch(() => null);
    if (!project) continue;
    if (!(await realPathStaysInside(workspace, root))) continue;
    projects.push(project);
  }
  return projects.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

async function findExecutable(name: string, env: NodeJS.ProcessEnv): Promise<string | null> {
  if (name.startsWith("/")) return (await access(name, fsConstants.X_OK).then(() => true, () => false)) ? name : null;
  const path = env.PATH ?? "/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin";
  for (const directory of path.split(":")) {
    if (!directory) continue;
    const candidate = join(directory, name);
    if (await access(candidate, fsConstants.X_OK).then(() => true, () => false)) return candidate;
  }
  return null;
}

/** Live toolchain detection; the record never claims a tool that is not on this Mac. */
export async function detectToolchains(env: NodeJS.ProcessEnv): Promise<GameToolchainView[]> {
  const cache = new Map<string, string | null>();
  const views: GameToolchainView[] = [];
  for (const target of GAME_TARGETS) {
    const tools: GameToolchainView["tools"] = [];
    for (const name of target.toolchain.requires) {
      if (!cache.has(name)) cache.set(name, await findExecutable(name, env));
      const found = cache.get(name) ?? null;
      tools.push({ name, path: found, found: found !== null });
    }
    views.push({ id: target.id, label: target.label, runnableHere: target.runnableHere, tools, detail: target.detail });
  }
  return views;
}

export function targetRecord(target: GameTargetDefinition, toolchains: GameToolchainView[], now: string): GameTargetRecord {
  const view = toolchains.find((entry) => entry.id === target.id);
  return {
    id: target.id,
    label: target.label,
    family: target.family,
    fidelity: target.fidelity,
    shape: { ...target.shape },
    tools: (view?.tools ?? target.toolchain.requires.map((name) => ({ name, path: null, found: false }))).map((tool) => ({ name: tool.name, path: tool.path, found: tool.found })),
    selectedAt: now,
  };
}

/** The generated sound driver for a profile's chip: the DMG APU, or one of the register-level chips. */
export function apuTemplateFor(chip: string): string {
  return (GAME_SOUND_CHIP_IDS as readonly string[]).includes(chip) ? gameChipTemplate(chip as GameSoundChipId) : GAME_APU_TEMPLATE;
}

/** Writes the generated engine, its scene manifest, the example mod, the design document and README. */
export async function scaffoldProject(params: {
  root: string;
  name: string;
  target: GameTargetDefinition;
  toolchains: GameToolchainView[];
  now: string;
  /** The hardware profile; its sound chip decides the generated `src/apu.ts` (row 2875). */
  hardwareProfile?: string;
}): Promise<GameProject> {
  await mkdir(join(params.root, "src"), { recursive: true });
  await mkdir(join(params.root, "assets"), { recursive: true });
  await mkdir(join(params.root, "editor"), { recursive: true });
  await mkdir(join(params.root, "mods"), { recursive: true });
  await mkdir(join(params.root, "dist"), { recursive: true });
  await mkdir(join(params.root, ".orvlet/game"), { recursive: true });
  const profile = hardwareProfile(params.hardwareProfile ?? (params.target.family === "console" ? "gameboy-dmg" : "none"));
  const generated = await generateGameAssets(params.root, { profile, seed: 7 });
  const level = defaultGameLevel(profile.tilePixels);
  const files: Record<string, string> = {
    "src/core.ts": GAME_CORE_TEMPLATE,
    "src/kernel.c": GAME_KERNEL_C_TEMPLATE,
    "src/main.ts": GAME_RUNTIME_TEMPLATE,
    "src/apu.ts": apuTemplateFor(profile.soundChip),
    "src/renderer-types.ts": GAME_RENDERER_TYPE_TEMPLATE,
    "src/renderer-webgl2.ts": GAME_RENDERER_WEBGL2_TEMPLATE,
    "src/renderer-webgpu.ts": GAME_RENDERER_WEBGPU_TEMPLATE,
    "assets/scene.json": GAME_SCENE_TEMPLATE,
    "editor/index.html": GAME_EDITOR_HTML_TEMPLATE,
    "editor/editor.js": GAME_EDITOR_JS_TEMPLATE,
    "mods/example-boost.mod.js": GAME_EXAMPLE_MOD_TEMPLATE,
    "index.html": GAME_INDEX_HTML_TEMPLATE,
    "tsconfig.json": GAME_PROJECT_TSCONFIG_TEMPLATE,
    "README.md": GAME_PROJECT_README_TEMPLATE,
  };
  for (const [path, content] of Object.entries(files)) await writeAtomic(join(params.root, path), content);
  const design = gameEngineDesignDocument({
    name: params.name,
    targetLabel: params.target.label,
    graphics: params.target.shape.graphics,
    input: params.target.shape.input,
    packaging: params.target.shape.packaging,
    frameBudgetMs: params.target.shape.frameBudgetMs,
    memoryBudgetMb: params.target.shape.memoryBudgetMb,
    language: params.target.family === "web" || params.target.family === "console" ? "TypeScript (hand-written, local type stripper)" : "Swift",
    createdBy: params.now,
  });
  await writeAtomic(join(params.root, PROJECT_DESIGN), design);
  const designSha256 = sha256(design);
  const id = `g-${randomUUID().replace(/-/gu, "").slice(0, 8)}`;
  const record: GameProject = {
    version: GAME_PROJECT_VERSION,
    id,
    name: params.name,
    folder: "",
    target: params.target.id,
    hardwareProfile: profile.id,
    createdAt: params.now,
    updatedAt: params.now,
    designPath: PROJECT_DESIGN,
    designSha256,
    targetRecord: targetRecord(params.target, params.toolchains, params.now),
    builds: [],
    saves: [],
    mods: [],
    lastRun: null,
    accessibility: DEFAULT_GAME_ACCESSIBILITY,
    levelDigest: levelDigest(level),
    assetSource: generated.manifest.source,
    localCoop: false,
  };
  return record;
}

/** Appends a line to a run or build log, keeping the newest 512 KiB. */
export async function appendLog(path: string, line: string): Promise<void> {
  const text = `${line.endsWith("\n") ? line : `${line}\n`}`;
  await mkdir(dirname(path), { recursive: true });
  const current = await stat(path).catch(() => null);
  if (current && current.size > GAME_RUN_LOG_MAX_BYTES) {
    const bytes = await readFile(path);
    const tail = bytes.subarray(Math.max(0, bytes.length - Math.floor(GAME_RUN_LOG_MAX_BYTES / 2)));
    await writeFile(path, tail);
  }
  await appendFile(path, text);
}

export async function readLog(path: string): Promise<string> {
  const bytes = await readFile(path).catch(() => Buffer.alloc(0));
  const text = bytes.toString("utf8");
  return text.length > GAME_RUN_LOG_MAX_BYTES ? text.slice(-GAME_RUN_LOG_MAX_BYTES) : text;
}

/** SHA-256 over the sorted relative names and bytes of a directory tree. */
export async function hashDirectory(root: string): Promise<string> {
  const entries: { path: string; data: Uint8Array }[] = [];
  const walk = async (directory: string, prefix: string) => {
    const children = await readdir(directory, { withFileTypes: true }).catch(() => []);
    for (const child of children.sort((a, b) => a.name.localeCompare(b.name))) {
      if (child.name.startsWith(".")) continue;
      const path = join(directory, child.name);
      const relative = prefix ? `${prefix}/${child.name}` : child.name;
      if (child.isDirectory()) await walk(path, relative);
      else if (child.isFile()) entries.push({ path: relative, data: await readFile(path) });
    }
  };
  await walk(root, "");
  const hash = createHash("sha256");
  for (const entry of entries) {
    hash.update(entry.path);
    hash.update("\0");
    hash.update(entry.data);
    hash.update("\0");
  }
  return hash.digest("hex");
}

/** A save is padded to the media size the target uses (cartridge SRAM, memory card, disc, file). */
export function padSave(bytes: Uint8Array, capacity: number): Uint8Array {
  if (bytes.length > capacity) throw new Error(`The save is ${bytes.length} bytes; this target's save media holds ${capacity}.`);
  const padded = new Uint8Array(capacity);
  padded.set(bytes);
  return padded;
}

export function ensureRelativePath(base: string, value: string): string {
  if (!isAbsolute(value) || value.includes("\0")) throw new Error("Expected an absolute path.");
  if (!(value === base || value.startsWith(base.endsWith(sep) ? base : `${base}${sep}`))) throw new Error("The path is outside the game project.");
  return value;
}

export async function persistRunRecord(root: string, run: GameRunRecord): Promise<void> {
  const folder = join(root, ".orvlet/game/runs", run.runId);
  await mkdir(folder, { recursive: true });
  await writeAtomic(join(folder, "run.json"), `${JSON.stringify(run, null, 2)}\n`);
  await writeAtomic(join(root, ".orvlet/game/last-run.json"), `${JSON.stringify(run, null, 2)}\n`);
}

/** Writes the save to the target's media (padded) and keeps the envelope and its digest. */
export async function writeSaveEnvelope(
  root: string,
  project: GameProject,
  slot: string,
  backend: string,
  bytes: Uint8Array,
  stateDigest: number,
  now: () => string,
): Promise<GameSaveEnvelope> {
  const chosen = saveBackendForTarget(project.target, project.hardwareProfile);
  if (backend !== chosen) throw new Error(`This target saves through ${chosen}, not ${backend}.`);
  const capacity = saveCapacityBytes(chosen, hardwareProfile(project.hardwareProfile));
  const padded = padSave(bytes, capacity);
  const folder = join(root, ".orvlet/game/saves", chosen);
  await mkdir(folder, { recursive: true });
  const safeSlot = slot.replace(/[^a-zA-Z0-9_-]/gu, "-").slice(0, 60) || "auto";
  const savedAt = now();
  const envelope: GameSaveEnvelope = { version: 1, slot: safeSlot, backend: chosen, bytesBase64: Buffer.from(padded).toString("base64"), stateDigest, savedAt };
  await writeFile(join(folder, `${safeSlot}.sav`), padded);
  await writeAtomic(join(folder, `${safeSlot}.json`), `${JSON.stringify(envelope, null, 2)}\n`);
  const digest = sha256(padded);
  project.saves = [...project.saves.filter((entry) => !(entry.slot === safeSlot && entry.backend === chosen)), { slot: safeSlot, backend: chosen, bytes: padded.length, digest, savedAt }];
  await saveProject(root, project, now);
  return envelope;
}

export async function readSaveEnvelope(root: string, project: GameProject, slot: string): Promise<GameSaveEnvelope | null> {
  const backend = saveBackendForTarget(project.target, project.hardwareProfile);
  const safeSlot = slot.replace(/[^a-zA-Z0-9_-]/gu, "-").slice(0, 60) || "auto";
  const raw = await readFile(join(root, ".orvlet/game/saves", backend, `${safeSlot}.json`), "utf8").catch(() => null);
  if (!raw) return null;
  let decoded: unknown;
  try {
    decoded = JSON.parse(raw);
  } catch {
    return null;
  }
  const parsed = gameSaveEnvelopeSchema.safeParse(decoded);
  return parsed.success ? parsed.data : null;
}

/**
 * Switching the hardware profile of an existing project gives it the new chip's driver, but only when
 * `src/apu.ts` is still exactly the generated driver of the old profile: a driver the user has edited is
 * theirs and is never overwritten (row 2875). Returns whether the file was replaced.
 */
export async function switchApuForProfile(root: string, fromProfile: string, toProfile: string): Promise<boolean> {
  const target = apuTemplateFor(hardwareProfile(toProfile).soundChip);
  const path = join(root, "src/apu.ts");
  const current = await readFile(path, "utf8").catch(() => null);
  if (current === null || current === target) return false;
  if (current !== apuTemplateFor(hardwareProfile(fromProfile).soundChip)) return false;
  await writeAtomic(path, target);
  return true;
}

// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Read-only local discovery and CLI argument assembly for open speech routes in the desktop service
// (row 2991, specs/local-speech-routes.md). Pure of UI; filesystem checks are async and offline-only.

import { readdir, readFile, stat } from "node:fs/promises";
import { homedir, totalmem } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";
import {
  OPEN_SPEECH_ASR_MODELS,
  OPEN_SPEECH_MODELS,
  detectOpenSpeechAsrConfigJson,
  detectOpenSpeechConfigJson,
  detectOpenSpeechConfigYaml,
  estimateModelFit,
  estimateOpenSpeechFit,
  openSpeechAsrModelSpec,
  openSpeechModelSpec,
  resolveOpenSpeechLicense,
  type DiscoveredOpenSpeechAsrCheckpoint,
  type DiscoveredOpenSpeechCheckpoint,
  type LocalSpeechRequest,
  type OpenSpeechAsrModelSpec,
  type OpenSpeechAsrRouteId,
  type OpenSpeechModelSpec,
  type OpenSpeechRouteId,
} from "@orvlet/shared";

const TEXT_LIMIT = 65_536;
const CHILD_DIRS = ["bigvgan", "qwen0.6bemo4-merge", "w2v-bert-2.0", "speaker_encoder", "dac", "voices", "speech_tokenizer", "codec", "backbone"] as const;

export interface OpenSpeechPathConfig {
  modelsDirectory?: string | undefined;
  orvletModelsDirectory?: string | undefined;
  voxcpm2ModelPath?: string | undefined;
  indexTtsModelPath?: string | undefined;
  indexTts2ModelPath?: string | undefined;
  zonos2ModelPath?: string | undefined;
  fishS2ProModelPath?: string | undefined;
  graniteSpeech5ModelPath?: string | undefined;
  phonon2ModelPath?: string | undefined;
  ming3AsrModelPath?: string | undefined;
}

async function isFile(path: string): Promise<boolean> {
  return Boolean((await stat(path).catch(() => null))?.isFile());
}

async function isDirectory(path: string): Promise<boolean> {
  return Boolean((await stat(path).catch(() => null))?.isDirectory());
}

async function readSmallText(path: string): Promise<string | undefined> {
  try {
    const info = await stat(path);
    if (!info.isFile()) return undefined;
    return (await readFile(path)).subarray(0, TEXT_LIMIT).toString("utf8");
  } catch {
    return undefined;
  }
}

async function sumBytes(dir: string): Promise<number> {
  let total = 0;
  for (const name of await readdir(dir).catch(() => [] as string[])) {
    const full = join(dir, name);
    const info = await stat(full).catch(() => null);
    if (info?.isFile()) total += info.size;
    else if (info?.isDirectory() && (CHILD_DIRS as readonly string[]).includes(name)) {
      for (const subName of await readdir(full).catch(() => [] as string[])) {
        const subInfo = await stat(join(full, subName)).catch(() => null);
        if (subInfo?.isFile()) total += subInfo.size;
      }
    }
  }
  return total;
}

async function hasLocalDac(modelDir: string, env: NodeJS.ProcessEnv): Promise<boolean> {
  for (const candidate of [
    join(modelDir, "dac"),
    join(dirname(modelDir), "mlx-community--descript-audio-codec-44khz"),
    join(dirname(modelDir), "descript-audio-codec-44khz"),
  ]) {
    if ((await isFile(join(candidate, "config.json"))) && (await isFile(join(candidate, "model.safetensors")))) return true;
  }
  const home = env.HOME?.trim() || homedir();
  const hubs = [
    env.HF_HUB_CACHE?.trim(),
    env.HF_HOME?.trim() ? join(env.HF_HOME.trim(), "hub") : undefined,
    join(home, ".cache", "huggingface", "hub"),
  ].filter((item): item is string => Boolean(item));
  for (const hub of hubs) {
    const snapsRoot = join(hub, "models--mlx-community--descript-audio-codec-44khz", "snapshots");
    for (const snap of await readdir(snapsRoot).catch(() => [] as string[])) {
      if ((await isFile(join(snapsRoot, snap, "config.json"))) && (await isFile(join(snapsRoot, snap, "model.safetensors")))) return true;
    }
  }
  return false;
}

async function inspectDir(
  dir: string,
  expectedRouteId: OpenSpeechRouteId | undefined,
  memoryBytes: number,
  env: NodeJS.ProcessEnv,
): Promise<DiscoveredOpenSpeechCheckpoint | null> {
  if (!(await isDirectory(dir))) return null;
  const jsonRaw = await readSmallText(join(dir, "config.json"));
  const yamlRaw = jsonRaw === undefined ? await readSmallText(join(dir, "config.yaml")) : undefined;
  let detected =
    jsonRaw !== undefined
      ? (() => {
          try {
            return detectOpenSpeechConfigJson(JSON.parse(jsonRaw));
          } catch {
            return { ok: false as const, reason: "unsupported" as const };
          }
        })()
      : yamlRaw !== undefined
        ? detectOpenSpeechConfigYaml(yamlRaw)
        : { ok: false as const, reason: "empty" as const };
  const routeId = detected.ok ? detected.routeId : expectedRouteId;
  if (!routeId || (expectedRouteId && detected.ok && detected.routeId !== expectedRouteId)) return null;
  if (!detected.ok && detected.reason === "unsupported") return null;
  const spec = openSpeechModelSpec(routeId);
  if (!spec) return null;
  for (const req of spec.requiredFiles) if (!(await isFile(join(dir, req)))) return null;
  const files = await readdir(dir).catch(() => [] as string[]);
  let hasSafetensors = false;
  for (const name of files) {
    if (name.endsWith(".safetensors") && (await isFile(join(dir, name)))) {
      hasSafetensors = true;
      break;
    }
  }
  if (!hasSafetensors) return null;

  const [weightsBytes, licenseText, readmeText] = await Promise.all([
    sumBytes(dir),
    readSmallText(join(dir, "LICENSE.txt")).then((t) => t ?? readSmallText(join(dir, "LICENSE"))),
    readSmallText(join(dir, "README.md")),
  ]);
  const license = resolveOpenSpeechLicense(spec, {
    ...(licenseText !== undefined ? { licenseText } : {}),
    ...(readmeText !== undefined ? { readmeText } : {}),
  });
  const missingDependencies: string[] = [];
  if (spec.routeId === "zonos2" && !(await hasLocalDac(dir, env))) {
    missingDependencies.push("mlx-community/descript-audio-codec-44khz (place in <model-dir>/dac, beside the model folder, or in the local Hugging Face cache)");
  }
  return {
    routeId: spec.routeId,
    name: spec.name,
    repository: spec.repository,
    installed: true,
    modelDir: dir,
    architecture: spec.architecture,
    ...(detected.ok ? { detectedArchitecture: detected.architecture } : {}),
    ...(detected.ok && detected.quantizationBits !== undefined ? { quantizationBits: detected.quantizationBits } : {}),
    sampleRate: detected.ok ? detected.sampleRate : spec.sampleRate,
    weightsBytes,
    weightsMeasured: weightsBytes > 0,
    referenceRequired: spec.referenceRequired,
    supportsZeroShot: spec.supportsZeroShot,
    supportsDeterministic: spec.supportsDeterministic,
    determinismNote: spec.determinismNote,
    license,
    memoryFit: estimateOpenSpeechFit(spec, weightsBytes, memoryBytes),
    dependencyReady: missingDependencies.length === 0,
    missingDependencies,
    summary: spec.summary,
  };
}

function emptyCheckpoint(spec: OpenSpeechModelSpec, memoryBytes: number): DiscoveredOpenSpeechCheckpoint {
  return {
    routeId: spec.routeId,
    name: spec.name,
    repository: spec.repository,
    installed: false,
    architecture: spec.architecture,
    sampleRate: spec.sampleRate,
    weightsBytes: spec.approxWeightsBytes,
    weightsMeasured: false,
    referenceRequired: spec.referenceRequired,
    supportsZeroShot: spec.supportsZeroShot,
    supportsDeterministic: spec.supportsDeterministic,
    determinismNote: spec.determinismNote,
    license: spec.license,
    memoryFit: estimateOpenSpeechFit(spec, undefined, memoryBytes),
    dependencyReady: true,
    missingDependencies: [],
    summary: spec.summary,
  };
}

export function explicitOpenSpeechPaths(config: OpenSpeechPathConfig): Partial<Record<OpenSpeechRouteId, string>> {
  return {
    ...(config.voxcpm2ModelPath ? { voxcpm2: config.voxcpm2ModelPath } : {}),
    ...(config.indexTtsModelPath ? { indextts: config.indexTtsModelPath } : {}),
    ...(config.indexTts2ModelPath ? { indextts2: config.indexTts2ModelPath } : {}),
    ...(config.zonos2ModelPath ? { zonos2: config.zonos2ModelPath } : {}),
    ...(config.fishS2ProModelPath ? { "fish-s2-pro": config.fishS2ProModelPath } : {}),
  };
}

export function explicitOpenSpeechAsrPaths(config: OpenSpeechPathConfig): Partial<Record<OpenSpeechAsrRouteId, string>> {
  return {
    ...(config.graniteSpeech5ModelPath ? { "granite-speech5": config.graniteSpeech5ModelPath } : {}),
    ...(config.phonon2ModelPath ? { phonon2: config.phonon2ModelPath } : {}),
    ...(config.ming3AsrModelPath ? { "ming3-asr": config.ming3AsrModelPath } : {}),
  };
}

async function inspectAsrDir(
  dir: string,
  spec: OpenSpeechAsrModelSpec,
  memoryBytes: number,
): Promise<DiscoveredOpenSpeechAsrCheckpoint | null> {
  if (!(await isDirectory(dir))) return null;
  const jsonRaw = await readSmallText(join(dir, "config.json"));
  if (jsonRaw === undefined) return null;
  let detected: ReturnType<typeof detectOpenSpeechAsrConfigJson>;
  try {
    detected = detectOpenSpeechAsrConfigJson(JSON.parse(jsonRaw));
  } catch {
    return null;
  }
  if (!detected.ok || detected.routeId !== spec.routeId) return null;
  for (const req of spec.requiredFiles) if (!(await isFile(join(dir, req)))) return null;
  const files = await readdir(dir).catch(() => [] as string[]);
  let hasSafetensors = false;
  for (const name of files) {
    if (name.endsWith(".safetensors") && (await isFile(join(dir, name)))) {
      hasSafetensors = true;
      break;
    }
  }
  if (!hasSafetensors) return null;
  const [weightsBytes, licenseText, readmeText] = await Promise.all([
    sumBytes(dir),
    readSmallText(join(dir, "LICENSE.txt")).then((t) => t ?? readSmallText(join(dir, "LICENSE"))),
    readSmallText(join(dir, "README.md")),
  ]);
  const license = resolveOpenSpeechLicense(spec, {
    ...(licenseText !== undefined ? { licenseText } : {}),
    ...(readmeText !== undefined ? { readmeText } : {}),
  });
  return {
    routeId: spec.routeId,
    name: spec.name,
    repository: spec.repository,
    installed: true,
    modelDir: dir,
    architecture: spec.architecture,
    sampleRate: detected.sampleRate,
    weightsBytes,
    weightsMeasured: weightsBytes > 0,
    license,
    memoryFit: estimateModelFit({
      weightsBytes: weightsBytes > 0 ? weightsBytes : spec.approxWeightsBytes,
      overheadBytes: spec.runtimeOverheadBytes,
      ...(weightsBytes > 0 ? {} : { weightsAssumed: true }),
      totalMemoryBytes: memoryBytes,
    }),
    summary: spec.summary,
    benchmarkSummary: spec.benchmarkSummary,
  };
}

function emptyAsrCheckpoint(spec: OpenSpeechAsrModelSpec, memoryBytes: number): DiscoveredOpenSpeechAsrCheckpoint {
  return {
    routeId: spec.routeId,
    name: spec.name,
    repository: spec.repository,
    installed: false,
    architecture: spec.architecture,
    sampleRate: spec.sampleRate,
    weightsBytes: spec.approxWeightsBytes,
    weightsMeasured: false,
    license: spec.license,
    memoryFit: estimateModelFit({
      weightsBytes: spec.approxWeightsBytes,
      overheadBytes: spec.runtimeOverheadBytes,
      weightsAssumed: true,
      totalMemoryBytes: memoryBytes,
    }),
    summary: spec.summary,
    benchmarkSummary: spec.benchmarkSummary,
  };
}

export function configuredOpenSpeechRoots(config: OpenSpeechPathConfig, dataRoot: string, env: NodeJS.ProcessEnv): string[] {
  const roots = new Set<string>();
  for (const candidate of [config.modelsDirectory, env.ORVLET_SPEECH_MODELS, config.orvletModelsDirectory, join(dataRoot, "models")]) {
    const trimmed = candidate?.trim();
    if (trimmed && isAbsolute(trimmed)) roots.add(trimmed);
  }
  return [...roots];
}

export async function discoverOpenSpeechInService(
  config: OpenSpeechPathConfig,
  dataRoot: string,
  env: NodeJS.ProcessEnv,
  memoryBytes = totalmem(),
): Promise<{ models: DiscoveredOpenSpeechCheckpoint[]; asrModels: DiscoveredOpenSpeechAsrCheckpoint[]; searchedDirs: string[] }> {
  const explicit = explicitOpenSpeechPaths(config);
  const explicitAsr = explicitOpenSpeechAsrPaths(config);
  const searchedDirs = configuredOpenSpeechRoots(config, dataRoot, env);
  const found = new Map<OpenSpeechRouteId, DiscoveredOpenSpeechCheckpoint>();
  const foundAsr = new Map<OpenSpeechAsrRouteId, DiscoveredOpenSpeechAsrCheckpoint>();

  for (const spec of OPEN_SPEECH_MODELS) {
    const dir = explicit[spec.routeId];
    if (dir) {
      const hit = await inspectDir(dir, spec.routeId, memoryBytes, env);
      if (hit) found.set(spec.routeId, hit);
    }
  }
  for (const spec of OPEN_SPEECH_ASR_MODELS) {
    const dir = explicitAsr[spec.routeId];
    if (dir) {
      const hit = await inspectAsrDir(dir, spec, memoryBytes);
      if (hit) foundAsr.set(spec.routeId, hit);
    }
  }
  for (const root of searchedDirs) {
    if (!(await isDirectory(root))) continue;
    const children = await readdir(root, { withFileTypes: true }).catch(() => []);
    for (const spec of OPEN_SPEECH_MODELS) {
      if (found.has(spec.routeId)) continue;
      for (const child of children) {
        if (!child.isDirectory() && !child.isSymbolicLink()) continue;
        if (spec.folderSlugs.includes(basename(child.name).toLowerCase())) {
          const hit = await inspectDir(join(root, child.name), spec.routeId, memoryBytes, env);
          if (hit) {
            found.set(spec.routeId, hit);
            break;
          }
        }
      }
    }
    for (const spec of OPEN_SPEECH_ASR_MODELS) {
      if (foundAsr.has(spec.routeId)) continue;
      for (const child of children) {
        if (!child.isDirectory() && !child.isSymbolicLink()) continue;
        if (spec.folderSlugs.includes(basename(child.name).toLowerCase())) {
          const hit = await inspectAsrDir(join(root, child.name), spec, memoryBytes);
          if (hit) {
            foundAsr.set(spec.routeId, hit);
            break;
          }
        }
      }
    }
  }
  return {
    models: OPEN_SPEECH_MODELS.map((spec) => found.get(spec.routeId) ?? emptyCheckpoint(spec, memoryBytes)),
    asrModels: OPEN_SPEECH_ASR_MODELS.map((spec) => foundAsr.get(spec.routeId) ?? emptyAsrCheckpoint(spec, memoryBytes)),
    searchedDirs,
  };
}

export async function resolveOpenSpeechModelDir(
  routeId: OpenSpeechRouteId,
  config: OpenSpeechPathConfig,
  dataRoot: string,
  env: NodeJS.ProcessEnv,
): Promise<string | undefined> {
  const explicit = explicitOpenSpeechPaths(config)[routeId];
  if (explicit) return explicit;
  const { models } = await discoverOpenSpeechInService(config, dataRoot, env);
  return models.find((entry) => entry.routeId === routeId && entry.installed)?.modelDir;
}

export async function resolveOpenSpeechAsrModelDir(
  routeId: OpenSpeechAsrRouteId,
  config: OpenSpeechPathConfig,
  dataRoot: string,
  env: NodeJS.ProcessEnv,
): Promise<string | undefined> {
  const explicit = explicitOpenSpeechAsrPaths(config)[routeId];
  if (explicit) return explicit;
  const { asrModels } = await discoverOpenSpeechInService(config, dataRoot, env);
  return asrModels.find((entry) => entry.routeId === routeId && entry.installed)?.modelDir ?? (openSpeechAsrModelSpec(routeId) ? undefined : undefined);
}

export function buildOpenSpeechCliArgs(
  request: Extract<LocalSpeechRequest, { route: OpenSpeechRouteId }>,
  modelDir: string,
  out: string,
): string[] {
  const args = ["say", "--route", request.route, "--model-dir", modelDir, "--text", request.text, "--out", out, "--json"];
  if (request.temperature !== undefined) args.push("--temperature", String(request.temperature));
  if (request.seed !== undefined) args.push("--seed", String(request.seed));
  if (request.route === "indextts" || request.route === "indextts2") {
    if (request.designedVoiceId) args.push("--designed-voice", request.designedVoiceId);
    else if (request.profileId) args.push("--profile", request.profileId);
  }
  return args;
}

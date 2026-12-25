// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Read-only local checkpoint discovery for open speech models (row 2991, specs/local-speech-routes.md).
// Inspects configured local folders (`config.json`, `config.yaml`, `LICENSE*`, `README.md`, `.safetensors`),
// checks companion checkpoints (Zonos 2's Descript Audio Codec), and estimates memory fit. Zero network calls.

import { readdir, readFile, stat } from "node:fs/promises";
import { homedir, totalmem } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join, resolve } from "node:path";
import {
  OPEN_SPEECH_MODELS,
  detectOpenSpeechConfigJson,
  detectOpenSpeechConfigYaml,
  estimateOpenSpeechFit,
  openSpeechModelSpec,
  resolveOpenSpeechLicense,
  type DetectedSpeechConfig,
  type DiscoveredOpenSpeechCheckpoint,
  type OpenSpeechModelSpec,
  type OpenSpeechRouteId,
} from "@orvlet/shared/open-speech-models";

const TEXT_READ_LIMIT = 65_536;
const CHILD_WEIGHT_DIRS = ["bigvgan", "qwen0.6bemo4-merge", "w2v-bert-2.0", "speaker_encoder", "dac", "voices", "speech_tokenizer", "codec", "backbone"] as const;

export interface SpeechDiscoveryInput {
  readonly modelsDirs?: readonly string[];
  readonly explicitPaths?: Partial<Record<OpenSpeechRouteId, string>>;
  readonly totalMemoryBytes?: number;
  readonly env?: NodeJS.ProcessEnv;
}

export function orvletDataRoot(env: NodeJS.ProcessEnv): string {
  return env.ORVLET_STORAGE_DIR?.trim() || join(env.HOME?.trim() || homedir(), ".orvlet");
}

async function readSmallText(path: string): Promise<string | undefined> {
  try {
    const info = await stat(path);
    if (!info.isFile()) return undefined;
    const raw = await readFile(path);
    return raw.subarray(0, TEXT_READ_LIMIT).toString("utf8");
  } catch {
    return undefined;
  }
}

async function isFile(path: string): Promise<boolean> {
  return Boolean((await stat(path).catch(() => null))?.isFile());
}

async function isDirectory(path: string): Promise<boolean> {
  return Boolean((await stat(path).catch(() => null))?.isDirectory());
}

async function sumCheckpointBytes(dir: string): Promise<number> {
  let total = 0;
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isFile()) {
      total += (await stat(full).catch(() => null))?.size ?? 0;
    } else if (entry.isDirectory() && (CHILD_WEIGHT_DIRS as readonly string[]).includes(entry.name)) {
      const subEntries = await readdir(full, { withFileTypes: true }).catch(() => []);
      for (const sub of subEntries) {
        if (sub.isFile()) total += (await stat(join(full, sub.name)).catch(() => null))?.size ?? 0;
      }
    }
  }
  return total;
}

async function hasWeightsFile(dir: string): Promise<boolean> {
  const names = await readdir(dir).catch(() => [] as string[]);
  return names.some((name) => name.endsWith(".safetensors"));
}

/** Checks whether `mlx-community/descript-audio-codec-44khz` is available locally without network access. */
export async function hasLocalDescriptAudioCodec(modelDir: string, env: NodeJS.ProcessEnv = process.env): Promise<boolean> {
  const localCandidates = [
    join(modelDir, "dac"),
    join(dirname(modelDir), "mlx-community--descript-audio-codec-44khz"),
    join(dirname(modelDir), "descript-audio-codec-44khz"),
  ];
  for (const dir of localCandidates) {
    if ((await isFile(join(dir, "config.json"))) && (await isFile(join(dir, "model.safetensors")))) return true;
  }
  const home = env.HOME?.trim() || homedir();
  const hfHubDirs = [
    env.HF_HUB_CACHE?.trim(),
    env.HF_HOME?.trim() ? join(env.HF_HOME.trim(), "hub") : undefined,
    join(home, ".cache", "huggingface", "hub"),
  ].filter((item): item is string => Boolean(item));
  for (const hub of hfHubDirs) {
    const snapshotsRoot = join(hub, "models--mlx-community--descript-audio-codec-44khz", "snapshots");
    const snaps = await readdir(snapshotsRoot).catch(() => [] as string[]);
    for (const snap of snaps) {
      const snapDir = join(snapshotsRoot, snap);
      if ((await isFile(join(snapDir, "config.json"))) && (await isFile(join(snapDir, "model.safetensors")))) return true;
    }
  }
  return false;
}

/** Reads config.json or config.yaml in `dir` to detect its open speech architecture. */
export async function detectSpeechFolderConfig(dir: string): Promise<DetectedSpeechConfig> {
  const jsonText = await readSmallText(join(dir, "config.json"));
  if (jsonText !== undefined) {
    try {
      return detectOpenSpeechConfigJson(JSON.parse(jsonText));
    } catch {
      return { ok: false, reason: "unsupported", rawModelType: "invalid-json" };
    }
  }
  const yamlText = await readSmallText(join(dir, "config.yaml"));
  if (yamlText !== undefined) {
    return detectOpenSpeechConfigYaml(yamlText);
  }
  return { ok: false, reason: "empty" };
}

/** Inspects a single local folder against a known or auto-detected open speech model spec. */
export async function inspectSpeechCheckpointDir(
  dir: string,
  options: { expectedRouteId?: OpenSpeechRouteId; totalMemoryBytes?: number; env?: NodeJS.ProcessEnv } = {},
): Promise<DiscoveredOpenSpeechCheckpoint | null> {
  if (!(await isDirectory(dir))) return null;
  const detected = await detectSpeechFolderConfig(dir);
  const routeId = detected.ok ? detected.routeId : options.expectedRouteId;
  if (!routeId) return null;
  if (options.expectedRouteId && detected.ok && detected.routeId !== options.expectedRouteId) return null;
  if (!detected.ok && detected.reason === "unsupported") return null;

  const spec = openSpeechModelSpec(routeId);
  if (!spec) return null;
  for (const req of spec.requiredFiles) {
    if (!(await isFile(join(dir, req)))) return null;
  }
  if (!(await hasWeightsFile(dir))) return null;

  const [weightsBytes, licenseText, readmeText] = await Promise.all([
    sumCheckpointBytes(dir),
    readSmallText(join(dir, "LICENSE.txt")).then((t) => t ?? readSmallText(join(dir, "LICENSE"))),
    readSmallText(join(dir, "README.md")),
  ]);
  const license = resolveOpenSpeechLicense(spec, {
    ...(licenseText !== undefined ? { licenseText } : {}),
    ...(readmeText !== undefined ? { readmeText } : {}),
  });
  const missingDependencies: string[] = [];
  if (spec.routeId === "zonos2") {
    const hasDac = await hasLocalDescriptAudioCodec(dir, options.env);
    if (!hasDac) {
      missingDependencies.push(
        "mlx-community/descript-audio-codec-44khz (place in <model-dir>/dac, beside the model folder as mlx-community--descript-audio-codec-44khz, or in the local Hugging Face cache)",
      );
    }
  }
  const memoryBytes = options.totalMemoryBytes ?? totalmem();
  const sampleRate = detected.ok ? detected.sampleRate : spec.sampleRate;
  const quantBits = detected.ok ? detected.quantizationBits : undefined;
  return {
    routeId: spec.routeId,
    name: spec.name,
    repository: spec.repository,
    installed: true,
    modelDir: dir,
    architecture: spec.architecture,
    ...(detected.ok ? { detectedArchitecture: detected.architecture } : {}),
    ...(quantBits !== undefined ? { quantizationBits: quantBits } : {}),
    sampleRate,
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

function notInstalledEntry(spec: OpenSpeechModelSpec, totalMemoryBytes: number): DiscoveredOpenSpeechCheckpoint {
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
    memoryFit: estimateOpenSpeechFit(spec, undefined, totalMemoryBytes),
    dependencyReady: true,
    missingDependencies: [],
    summary: spec.summary,
  };
}

/** Collects configured model directories and explicit per-route paths from CLI flags, env, and saved settings. */
export async function resolveSpeechDiscoveryConfig(options: {
  modelsDir?: string | undefined;
  cwd: string;
  env: NodeJS.ProcessEnv;
}): Promise<{ modelsDirs: string[]; explicitPaths: Partial<Record<OpenSpeechRouteId, string>> }> {
  const dirs = new Set<string>();
  const addRawDirs = (raw: string | undefined) => {
    if (!raw) return;
    for (const part of raw.split(delimiter)) {
      const trimmed = part.trim();
      if (trimmed) dirs.add(resolve(options.cwd, trimmed));
    }
  };
  addRawDirs(options.modelsDir);
  addRawDirs(options.env.ORVLET_SPEECH_MODELS);
  addRawDirs(options.env.ORVLET_ENGINE_TEST_MODELS_DIRECTORY);

  const dataRoot = orvletDataRoot(options.env);
  const explicitPaths: Partial<Record<OpenSpeechRouteId, string>> = {};
  const settingsRaw =
    (await readSmallText(join(dataRoot, "settings.json"))) ??
    (await readSmallText(join(dataRoot, "v2", "settings.json")));
  if (settingsRaw) {
    try {
      const settings = JSON.parse(settingsRaw) as Record<string, unknown>;
      for (const key of ["localSpeechModelsDirectory", "orvletModelsDirectory"] as const) {
        const val = settings[key];
        if (typeof val === "string" && isAbsolute(val.trim())) dirs.add(val.trim());
      }
      const pathMap: readonly [OpenSpeechRouteId, string][] = [
        ["voxcpm2", "localSpeechVoxcpm2ModelPath"],
        ["indextts", "localSpeechIndexTtsModelPath"],
        ["indextts2", "localSpeechIndexTts2ModelPath"],
        ["zonos2", "localSpeechZonos2ModelPath"],
        ["fish-s2-pro", "localSpeechFishS2ProModelPath"],
      ];
      for (const [routeId, settingKey] of pathMap) {
        const val = settings[settingKey];
        if (typeof val === "string" && isAbsolute(val.trim())) explicitPaths[routeId] = val.trim();
      }
    } catch {
      // Ignore malformed settings file.
    }
  }
  const defaultModels = join(dataRoot, "models");
  if (await isDirectory(defaultModels)) dirs.add(defaultModels);
  return { modelsDirs: [...dirs], explicitPaths };
}

/** Auto-discovers all 5 open speech model variants across configured local model folders. */
export async function discoverOpenSpeechModels(input: SpeechDiscoveryInput = {}): Promise<DiscoveredOpenSpeechCheckpoint[]> {
  const memoryBytes = input.totalMemoryBytes ?? totalmem();
  const env = input.env ?? process.env;
  const found = new Map<OpenSpeechRouteId, DiscoveredOpenSpeechCheckpoint>();

  for (const spec of OPEN_SPEECH_MODELS) {
    const explicit = input.explicitPaths?.[spec.routeId];
    if (explicit) {
      const hit = await inspectSpeechCheckpointDir(explicit, { expectedRouteId: spec.routeId, totalMemoryBytes: memoryBytes, env });
      if (hit) found.set(spec.routeId, hit);
    }
  }

  for (const root of input.modelsDirs ?? []) {
    if (found.size === OPEN_SPEECH_MODELS.length) break;
    if (!(await isDirectory(root))) continue;
    const directHit = await inspectSpeechCheckpointDir(root, { totalMemoryBytes: memoryBytes, env });
    if (directHit && !found.has(directHit.routeId)) found.set(directHit.routeId, directHit);

    const children = await readdir(root, { withFileTypes: true }).catch(() => []);
    // First pass: check well-known folder slugs so large model roots do not stat unrelated LLM folders unnecessarily.
    const slugMatched = new Set<string>();
    for (const spec of OPEN_SPEECH_MODELS) {
      if (found.has(spec.routeId)) continue;
      for (const child of children) {
        if (!child.isDirectory() && !child.isSymbolicLink()) continue;
        const lower = basename(child.name).toLowerCase();
        if (spec.folderSlugs.includes(lower)) {
          slugMatched.add(child.name);
          const hit = await inspectSpeechCheckpointDir(join(root, child.name), { expectedRouteId: spec.routeId, totalMemoryBytes: memoryBytes, env });
          if (hit) {
            found.set(spec.routeId, hit);
            break;
          }
        }
      }
    }
    // Second pass: inspect remaining folders that contain config.json or config.yaml for renamed local checkpoints.
    for (const child of children) {
      if (found.size === OPEN_SPEECH_MODELS.length) break;
      if (slugMatched.has(child.name) || (!child.isDirectory() && !child.isSymbolicLink())) continue;
      const candidateDir = join(root, child.name);
      if (!(await isFile(join(candidateDir, "config.json"))) && !(await isFile(join(candidateDir, "config.yaml")))) continue;
      const hit = await inspectSpeechCheckpointDir(candidateDir, { totalMemoryBytes: memoryBytes, env });
      if (hit && !found.has(hit.routeId)) found.set(hit.routeId, hit);
    }
  }

  return OPEN_SPEECH_MODELS.map((spec) => found.get(spec.routeId) ?? notInstalledEntry(spec, memoryBytes));
}

// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Read-only local checkpoint discovery and offline runner environment for LCO-Embedding-Omni-3B/7B
// (row #3277, specs/lco-omni-embeddings.md). Async I/O only; zero network egress.

import { createHash } from "node:crypto";
import { open, readdir, readFile, stat } from "node:fs/promises";
import { totalmem } from "node:os";
import { basename, isAbsolute, join } from "node:path";
import {
  LCO_OMNI_MODELS,
  detectLcoOmniConfigJson,
  estimateLcoOmniFit,
  lcoOmniModelSpec,
  type DiscoveredLcoOmniCheckpoint,
  type LcoOmniInputItem,
  type LcoOmniModelId,
  type LcoOmniModelSpec,
} from "@orvlet/shared";

export interface LcoOmniEmbeddingEngine {
  readonly modelId: LcoOmniModelId;
  readonly nativeDimension: number;
  readonly checkpointIdentity: string;
  embed(items: readonly LcoOmniInputItem[], signal?: AbortSignal): Promise<readonly (Float32Array | readonly number[])[]>;
  dispose?(): Promise<void> | void;
}

const TEXT_LIMIT = 262_144;
const HEADER_PREFIX_BYTES = 65_536;
const WEIGHT_EXTENSIONS = [".safetensors", ".gguf", ".bin"] as const;
const PROXY_KEYS = ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "all_proxy", "no_proxy"] as const;
const IDENTITY_METADATA_FILES = [
  "config.json",
  "model.safetensors.index.json",
  "1_Pooling/config.json",
  "modules.json",
  "tokenizer_config.json",
  "chat_template.jinja",
  "additional_chat_templates/sentence_transformers.jinja",
] as const;

export interface LcoOmniDiscoveryConfig {
  readonly modelsDirectory?: string | undefined;
  readonly orvletModelsDirectory?: string | undefined;
  readonly omni3bModelPath?: string | undefined;
  readonly omni7bModelPath?: string | undefined;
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
    return info.isFile() ? (await readFile(path)).subarray(0, TEXT_LIMIT).toString("utf8") : undefined;
  } catch {
    return undefined;
  }
}

function tryParseJson(text: string | undefined): unknown {
  if (text === undefined) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

async function readFilePrefix(path: string, limit: number): Promise<Buffer> {
  const handle = await open(path, "r");
  try {
    const buf = Buffer.allocUnsafe(limit);
    const { bytesRead } = await handle.read(buf, 0, limit, 0);
    return buf.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

async function inspectCheckpointDir(
  dir: string,
  expectedModelId: LcoOmniModelId | undefined,
  memoryBytes: number,
): Promise<DiscoveredLcoOmniCheckpoint | null> {
  if (!(await isDirectory(dir))) return null;
  const configText = await readSmallText(join(dir, "config.json"));
  if (configText === undefined) return null;
  const parsedConfig = tryParseJson(configText);
  if (parsedConfig === undefined) return null;

  const names = (await readdir(dir).catch(() => [])).sort((a, b) => a.localeCompare(b));
  const resolvedFiles: { readonly name: string; readonly size: number }[] = [];
  for (const name of names) {
    const info = await stat(join(dir, name)).catch(() => null);
    if (info?.isFile()) resolvedFiles.push({ name, size: info.size });
  }
  const rootFileNames = new Set(resolvedFiles.map((entry) => entry.name));

  const indexText = await readSmallText(join(dir, "model.safetensors.index.json"));
  const parsedIndex = tryParseJson(indexText);
  let hasCompleteWeights = resolvedFiles.some((entry) => entry.size > 0 && WEIGHT_EXTENSIONS.some((ext) => entry.name.endsWith(ext)));
  if (indexText !== undefined) {
    const weightMap = (parsedIndex && typeof parsedIndex === "object" && !Array.isArray(parsedIndex))
      ? (parsedIndex as Record<string, unknown>).weight_map
      : undefined;
    if (!weightMap || typeof weightMap !== "object" || Array.isArray(weightMap)) {
      hasCompleteWeights = false;
    } else {
      const shards = [...new Set(Object.values(weightMap).filter((v): v is string => typeof v === "string" && v.length > 0))];
      hasCompleteWeights = shards.length > 0 && shards.every((shard) => rootFileNames.has(shard));
    }
  }
  if (!hasCompleteWeights) return null;

  const hasTokenizer = (await isFile(join(dir, "tokenizer.json"))) || (await isFile(join(dir, "tokenizer_config.json")));
  const chatTemplateText = await readSmallText(join(dir, "chat_template.jinja"));
  const preprocessorText = await readSmallText(join(dir, "preprocessor_config.json"));
  const parsedPreprocessor = tryParseJson(preprocessorText);
  const hasPreprocessor = Boolean(
    parsedPreprocessor &&
      typeof parsedPreprocessor === "object" &&
      !Array.isArray(parsedPreprocessor) &&
      Object.keys(parsedPreprocessor).length > 0,
  );
  const hasChatTemplate = Boolean(chatTemplateText?.trim());
  const modulesText = await readSmallText(join(dir, "modules.json"));
  const poolingText = await readSmallText(join(dir, "1_Pooling/config.json"));

  const detected = detectLcoOmniConfigJson(parsedConfig, {
    modulesJson: tryParseJson(modulesText),
    poolingConfigJson: tryParseJson(poolingText),
    hasCompleteWeights,
    hasTokenizer,
  });
  if (!detected.ok) return null;
  if (expectedModelId && detected.modelId !== expectedModelId) return null;
  if (!hasTokenizer || !hasChatTemplate || !hasPreprocessor) return null;
  const spec = lcoOmniModelSpec(detected.modelId);
  if (!spec) return null;

  const missingDependencies: string[] = [];

  let weightsBytes = 0;
  const identityHash = createHash("sha256");
  for (const relPath of IDENTITY_METADATA_FILES) {
    const text = await readSmallText(join(dir, relPath));
    if (text !== undefined) {
      identityHash.update(`\0FILE:${relPath}\0${Buffer.byteLength(text, "utf8")}\0`, "utf8").update(text, "utf8");
    } else {
      identityHash.update(`\0ABSENT:${relPath}\0`, "utf8");
    }
  }
  for (const entry of resolvedFiles) {
    const filePath = join(dir, entry.name);
    weightsBytes += entry.size;
    identityHash.update(`\0ENTRY:${entry.name}:${entry.size}\0`, "utf8");
    if (WEIGHT_EXTENSIONS.some((ext) => entry.name.endsWith(ext))) {
      const prefix = await readFilePrefix(filePath, Math.min(entry.size, HEADER_PREFIX_BYTES)).catch(() => Buffer.alloc(0));
      identityHash.update(prefix);
    }
  }
  return {
    modelId: spec.modelId,
    name: spec.name,
    repository: spec.repository,
    installed: true,
    modelDir: dir,
    checkpointIdentity: identityHash.digest("hex"),
    nativeDimension: detected.ok ? detected.nativeDimension : spec.nativeDimension,
    supportedModalities: spec.supportedModalities,
    supportedMatryoshkaDims: spec.supportedMatryoshkaDims,
    weightsBytes,
    weightsMeasured: weightsBytes > 0,
    license: spec.license,
    memoryFit: estimateLcoOmniFit(spec, weightsBytes, memoryBytes),
    dependencyReady: missingDependencies.length === 0,
    missingDependencies,
    summary: spec.summary,
  };
}

function emptyCheckpoint(spec: LcoOmniModelSpec, memoryBytes: number): DiscoveredLcoOmniCheckpoint {
  return {
    modelId: spec.modelId,
    name: spec.name,
    repository: spec.repository,
    installed: false,
    nativeDimension: spec.nativeDimension,
    supportedModalities: spec.supportedModalities,
    supportedMatryoshkaDims: spec.supportedMatryoshkaDims,
    weightsBytes: spec.approxWeightsBytes,
    weightsMeasured: false,
    license: spec.license,
    memoryFit: estimateLcoOmniFit(spec, undefined, memoryBytes),
    dependencyReady: false,
    missingDependencies: ["local checkpoint folder"],
    summary: spec.summary,
  };
}

export function configuredLcoOmniRoots(
  config: LcoOmniDiscoveryConfig,
  dataRoot: string,
  env: NodeJS.ProcessEnv,
): string[] {
  const roots = new Set<string>();
  for (const candidate of [config.modelsDirectory, env.ORVLET_EMBEDDING_MODELS, config.orvletModelsDirectory, join(dataRoot, "models")]) {
    const trimmed = candidate?.trim();
    if (trimmed && isAbsolute(trimmed)) roots.add(trimmed);
  }
  return [...roots];
}

/** Read-only local checkpoint discovery for LCO-Embedding-Omni-3B and 7B. Zero network egress. */
export async function discoverLcoOmniCheckpoints(
  config: LcoOmniDiscoveryConfig,
  dataRoot: string,
  env: NodeJS.ProcessEnv = process.env,
  memoryBytes = totalmem(),
): Promise<{ models: DiscoveredLcoOmniCheckpoint[]; searchedDirs: string[] }> {
  const explicit: Partial<Record<LcoOmniModelId, string>> = {
    ...(config.omni3bModelPath ? { "lco-embedding-omni-3b": config.omni3bModelPath } : {}),
    ...(config.omni7bModelPath ? { "lco-embedding-omni-7b": config.omni7bModelPath } : {}),
  };
  const searchedDirs = configuredLcoOmniRoots(config, dataRoot, env);
  const found = new Map<LcoOmniModelId, DiscoveredLcoOmniCheckpoint>();

  for (const spec of LCO_OMNI_MODELS) {
    const dir = explicit[spec.modelId];
    if (dir) {
      const hit = await inspectCheckpointDir(dir, spec.modelId, memoryBytes);
      if (hit) found.set(spec.modelId, hit);
    }
  }
  for (const root of searchedDirs) {
    if (found.size === LCO_OMNI_MODELS.length || !(await isDirectory(root))) continue;
    const children = await readdir(root, { withFileTypes: true }).catch(() => []);
    for (const spec of LCO_OMNI_MODELS) {
      if (found.has(spec.modelId)) continue;
      for (const child of children) {
        if (!child.isDirectory() && !child.isSymbolicLink()) continue;
        if (!spec.folderSlugs.includes(basename(child.name).toLowerCase())) continue;
        const hit = await inspectCheckpointDir(join(root, child.name), spec.modelId, memoryBytes);
        if (hit) {
          found.set(spec.modelId, hit);
          break;
        }
      }
    }
  }
  return { models: LCO_OMNI_MODELS.map((spec) => found.get(spec.modelId) ?? emptyCheckpoint(spec, memoryBytes)), searchedDirs };
}

/** Builds an offline-enforced environment for any local LCO-Embedding-Omni helper process. */
export function buildOfflineLcoRunnerEnv(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const { NODE_OPTIONS: _nodeOptions, ...rest } = baseEnv;
  const env: NodeJS.ProcessEnv = { ...rest, HF_HUB_OFFLINE: "1", TRANSFORMERS_OFFLINE: "1", HF_HUB_DISABLE_TELEMETRY: "1" };
  for (const key of PROXY_KEYS) delete env[key];
  return env;
}

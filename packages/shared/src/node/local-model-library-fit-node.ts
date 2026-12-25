// "Fits this Mac" for the models in the model library, worked out from the library itself (specs/multi-ai-chat.md, "Suggest the
// right AI for a turn", row 3233; specs/model-library-folders.md). Each entry is a folder with its weight files and a
// `config.json`: the weights' size is the sum of the weight files' sizes (a sparse file counts at its declared size), the KV
// cache comes from the config's layers and KV dimensions, and the verdict is the library's own `estimateModelFit` against this
// Mac's physical memory with the Orvlet Engine's overhead. Results are cached per model and revision (path, size and time), so a
// suggestion does not read every folder again. Read-only: nothing is loaded, downloaded or written.
import { readdir, readFile, stat } from "node:fs/promises";
import { homedir, totalmem } from "node:os";
import { join, relative } from "node:path";
import {
  estimateModelFit,
  kvCacheBytesPerToken,
  ORVLET_ENGINE_OVERHEAD_BYTES,
  type ModelFitEstimate,
} from "../local-model-fit.js";
import { modelLibraryFoldersSchema } from "../model-library-folders.js";
import { desktopSettingsFileFromEnv } from "./offline-guard.js";

const WEIGHT_FILE = /\.(safetensors|gguf)$/iu;
const MAX_DEPTH = 3;
const MAX_ENTRIES_PER_ROOT = 2_000;
/** The context the estimate assumes when the config names a larger one: the serving window of a typical local task. */
const ASSUMED_CONTEXT_TOKENS = 8_192;

export interface LibraryModelFit {
  /** The model's id as the library lists it: a folder name in the managed Models folder, `library/<root-id>/<path>` in an added root. */
  id: string;
  title: string;
  path: string;
  weightsBytes: number;
  estimate: ModelFitEstimate;
}

const cache = new Map<string, LibraryModelFit>();

async function modelsFolders(env: NodeJS.ProcessEnv): Promise<Array<{ rootId: string | null; path: string }>> {
  const roots: Array<{ rootId: string | null; path: string }> = [
    { rootId: null, path: join(env.ORVLET_DATA_BASE_DIR?.trim() || homedir(), ".orvlet", "models") },
  ];
  try {
    const settings = JSON.parse(await readFile(desktopSettingsFileFromEnv(env), "utf8")) as { orvletModelLibraryFolders?: unknown };
    const folders = modelLibraryFoldersSchema.safeParse(settings.orvletModelLibraryFolders ?? []);
    if (folders.success) for (const folder of folders.data) roots.push({ rootId: folder.id, path: folder.path });
  } catch {
    // No settings file or an unreadable one: only the managed Models folder.
  }
  return roots;
}

/** A model folder: a `config.json` beside at least one weight file. */
async function readModelFolder(dir: string): Promise<{ weightsBytes: number; config: Record<string, unknown>; revision: string } | undefined> {
  const names = await readdir(dir).catch(() => [] as string[]);
  if (!names.includes("config.json")) return undefined;
  let weightsBytes = 0;
  let newest = 0;
  for (const name of names) {
    if (!WEIGHT_FILE.test(name)) continue;
    const info = await stat(join(dir, name)).catch(() => undefined);
    if (!info?.isFile()) continue;
    weightsBytes += info.size;
    newest = Math.max(newest, info.mtimeMs);
  }
  if (weightsBytes === 0) return undefined;
  const config = (await readFile(join(dir, "config.json"), "utf8").then((text) => JSON.parse(text) as unknown, () => undefined)) as Record<string, unknown> | undefined;
  if (!config || typeof config !== "object") return undefined;
  return { weightsBytes, config, revision: `${weightsBytes}:${newest}` };
}

const num = (value: unknown): number | undefined => (typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined);
const numOrMax = (value: unknown): number | undefined => {
  const scalar = num(value);
  if (scalar !== undefined) return scalar;
  if (!Array.isArray(value) || value.length === 0) return undefined;
  let best = 0;
  for (const item of value) {
    const n = num(item);
    if (n === undefined) return undefined;
    if (n > best) best = n;
  }
  return best > 0 ? best : undefined;
};

function fitOf(weightsBytes: number, config: Record<string, unknown>, totalMemoryBytes: number): ModelFitEstimate {
  // Text models keep their shape under `text_config` in multimodal configs.
  const shape = (typeof config.text_config === "object" && config.text_config !== null ? config.text_config : config) as Record<string, unknown>;
  const layers = num(shape.num_hidden_layers);
  const heads = numOrMax(shape.num_attention_heads) ?? numOrMax(shape.num_attention_heads_per_layer);
  const kvHeads = numOrMax(shape.num_key_value_heads) ?? heads;
  const hidden = num(shape.hidden_size);
  const keyLength = num(shape.head_dim) ?? (hidden && heads ? hidden / heads : undefined);
  let perToken = kvCacheBytesPerToken({ layers, kvHeads, keyLength });
  const modelType = typeof shape.model_type === "string" ? shape.model_type : typeof config.model_type === "string" ? config.model_type : undefined;
  const window = num(shape.max_position_embeddings);
  const assumedContext = window ? Math.min(window, ASSUMED_CONTEXT_TOKENS) : ASSUMED_CONTEXT_TOKENS;
  if (modelType === "laguna" && layers && kvHeads && keyLength) {
    const slidingWindow = num(shape.sliding_window) ?? 0;
    let slidingLayers = 0;
    if (slidingWindow > 0) {
      if (Array.isArray(shape.layer_types) && shape.layer_types.length === layers) {
        slidingLayers = shape.layer_types.filter((entry) => entry === "sliding_attention").length;
      } else {
        const period = num(shape.sliding_window_pattern) ?? 4;
        for (let il = 0; il < layers; il += 1) {
          if (il % period !== 0) slidingLayers += 1;
        }
      }
    }
    const fullLayers = layers - slidingLayers;
    const fullPerToken = fullLayers * kvHeads * keyLength * 4;
    const slidingPerCell = slidingLayers * kvHeads * keyLength * 4;
    const slidingCells = slidingWindow > 0 ? Math.min(assumedContext, slidingWindow + 512) : 0;
    const totalKv = fullPerToken * assumedContext + slidingPerCell * slidingCells;
    if (totalKv > 0) perToken = totalKv / assumedContext;
  } else if (modelType === "bailing_hybrid" && layers && heads) {
    const groupSize = num(shape.layer_group_size);
    const nope = num(shape.qk_nope_head_dim);
    const rope = num(shape.qk_rope_head_dim);
    const vDim = num(shape.v_head_dim);
    if (groupSize && groupSize > 1 && groupSize <= layers && nope && rope && vDim) {
      const completeGroups = Math.floor(layers / groupSize);
      const attentionLayers = completeGroups + (layers - completeGroups * groupSize);
      perToken = kvCacheBytesPerToken({ layers: attentionLayers, kvHeads: heads, keyLength: nope + rope, valueLength: vDim });
    }
  } else if (
    modelType !== undefined &&
    ["gemma4", "gemma4_text", "gemma4_unified", "gemma4_unified_text"].includes(modelType) &&
    layers &&
    kvHeads &&
    keyLength
  ) {
    const sharedRaw = typeof shape.num_kv_shared_layers === "number" && Number.isInteger(shape.num_kv_shared_layers) && shape.num_kv_shared_layers > 0
      ? Math.min(shape.num_kv_shared_layers, layers - 1)
      : 0;
    const ownedLayers = layers - sharedRaw;
    const layerTypes = Array.isArray(shape.layer_types) && shape.layer_types.length === layers
      ? shape.layer_types.slice(0, ownedLayers)
      : undefined;
    const slidingLayers = layerTypes ? layerTypes.filter((entry) => entry === "sliding_attention").length : 0;
    const fullLayers = ownedLayers - slidingLayers;
    const globalHeadDim = num(shape.global_head_dim) ?? keyLength;
    const globalKVHeads = num(shape.num_global_key_value_heads) ?? kvHeads;
    const slidingWindow = num(shape.sliding_window) ?? 0;
    const fullPerToken = fullLayers * globalKVHeads * globalHeadDim * 4;
    const slidingPerCell = slidingLayers * kvHeads * keyLength * 4;
    const slidingCells = slidingWindow > 0 ? Math.min(assumedContext, slidingWindow + 512) : assumedContext;
    const totalKv = fullPerToken * assumedContext + slidingPerCell * slidingCells;
    if (totalKv > 0) perToken = totalKv / assumedContext;
  }
  return estimateModelFit({
    weightsBytes,
    ...(perToken !== undefined ? { kvCacheBytesPerToken: perToken } : {}),
    contextTokens: assumedContext,
    totalMemoryBytes,
    overheadBytes: ORVLET_ENGINE_OVERHEAD_BYTES,
  });
}

/** Every model the library lists with its fit on this Mac, from the weight files and configs on disk. */
export async function readLibraryModelFits(env: NodeJS.ProcessEnv = process.env, totalMemoryBytes: number = totalmem()): Promise<LibraryModelFit[]> {
  const found: LibraryModelFit[] = [];
  for (const root of await modelsFolders(env)) {
    let seen = 0;
    const walk = async (dir: string, depth: number): Promise<void> => {
      if (seen >= MAX_ENTRIES_PER_ROOT) return;
      const folder = await readModelFolder(dir);
      if (folder) {
        seen += 1;
        const rel = relative(root.path, dir);
        const id = root.rootId === null ? (rel || dir) : `library/${root.rootId}/${rel}`.replace(/\/$/u, "");
        const key = `${dir}|${folder.revision}|${totalMemoryBytes}`;
        let entry = cache.get(key);
        if (!entry) {
          entry = { id, title: rel || dir, path: dir, weightsBytes: folder.weightsBytes, estimate: fitOf(folder.weightsBytes, folder.config, totalMemoryBytes) };
          cache.set(key, entry);
          if (cache.size > 4_000) cache.clear();
        }
        found.push(entry);
        return;
      }
      if (depth >= MAX_DEPTH) return;
      const children = await readdir(dir, { withFileTypes: true }).catch(() => []);
      for (const child of children) {
        if (child.isDirectory() && !child.name.startsWith(".")) await walk(join(dir, child.name), depth + 1);
      }
    };
    await walk(root.path, 0);
  }
  return found;
}

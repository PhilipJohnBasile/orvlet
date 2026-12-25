/**
 * Facts read from Ollama's native API for model discovery (`providerModelDiscovery.ts`): each
 * model's shape from `/api/show`, and the server's default serving context as loaded models show
 * it (specs/provider-neutral-models.md, "Local models page").
 */

import { kvCacheBytesPerToken } from "@orvlet/shared";
import { firstPositive, isRecord, readNumber, readString } from "./providerModelDiscoveryHttp.js";
import type { DiscoveredModel } from "./providerModelDiscoveryTypes.js";

export interface OllamaModelShape {
  readonly show: unknown;
  readonly info: Record<string, unknown> | undefined;
  /** The trained maximum context (`<arch>.context_length`). */
  readonly trained: number | undefined;
  /** The model's own `num_ctx` from its Modelfile parameters. */
  readonly numCtx: number | undefined;
}

export function readOllamaModelShape(show: unknown): OllamaModelShape {
  const info = isRecord(show) && isRecord(show.model_info) ? show.model_info : undefined;
  const trained = info
    ? firstPositive(
        ...Object.entries(info)
          .filter(([key]) => key.endsWith(".context_length"))
          .map(([, value]) => (typeof value === "number" ? value : undefined)),
      )
    : undefined;
  const numCtx = isRecord(show) ? parseModelfileNumber(readString(show, "parameters"), "num_ctx") : undefined;
  return { show, info, trained, numCtx };
}

/**
 * The server's default context, as a loaded model without its own num_ctx shows it (`/api/ps`
 * `context_length`) when its trained maximum did not cap it. It reflects OLLAMA_CONTEXT_LENGTH and
 * the GPU-memory tier. Undefined when no loaded model shows it.
 */
export function ollamaServerDefaultContext(
  names: readonly string[],
  shapes: readonly OllamaModelShape[],
  loadedContext: ReadonlyMap<string, number | undefined>,
): number | undefined {
  return firstPositive(
    ...names.map((name, index) => {
      const loaded = loadedContext.get(name);
      const shape = shapes[index];
      return loaded !== undefined &&
        Number.isInteger(loaded) &&
        loaded > 0 &&
        shape?.numCtx === undefined &&
        shape?.trained !== undefined &&
        loaded < shape.trained
        ? loaded
        : undefined;
    }),
  );
}

/**
 * KV cache bytes per token from Ollama's `model_info` (`<arch>.block_count`,
 * `<arch>.attention.head_count_kv`, `<arch>.attention.key_length` / `value_length`, else
 * `embedding_length / head_count`). A per-layer array of KV heads (hybrid models) is summed.
 */
export function ollamaKvCacheBytesPerToken(info: Record<string, unknown>): number | undefined {
  const arch = typeof info["general.architecture"] === "string" ? info["general.architecture"] : undefined;
  if (!arch) return undefined;
  const number = (key: string) => {
    const value = info[`${arch}.${key}`];
    return typeof value === "number" && Number.isFinite(value) ? value : undefined;
  };
  const layers = number("block_count");
  const rawKvHeads = info[`${arch}.attention.head_count_kv`];
  const heads = number("attention.head_count");
  const embedding = number("embedding_length");
  const keyLength = number("attention.key_length") ?? (embedding && heads ? embedding / heads : undefined);
  const valueLength = number("attention.value_length") ?? keyLength;
  if (Array.isArray(rawKvHeads)) {
    const perLayer = rawKvHeads.filter((value): value is number => typeof value === "number" && value > 0);
    if (perLayer.length === 0) return undefined;
    const total = perLayer.reduce((sum, value) => sum + value, 0);
    return kvCacheBytesPerToken({ layers: 1, kvHeads: total, keyLength, valueLength });
  }
  const kvHeads = typeof rawKvHeads === "number" ? rawKvHeads : heads;
  return kvCacheBytesPerToken({ layers, kvHeads, keyLength, valueLength });
}

export interface OllamaProvenance {
  /** Loaded VRAM per model (`/api/ps` `size_vram`), distinct from the total loaded size. */
  readonly vramBytes: ReadonlyMap<string, number | undefined>;
  /** Upstream model/host per model (`/api/tags` `remote_model`/`remote_host`), when remote. */
  readonly remote: ReadonlyMap<string, { model?: string; host?: string }>;
}

/**
 * The upstream host reduced to its hostname (specs/provider-neutral-models.md): scheme, port,
 * credentials and path are dropped at this boundary, so nothing downstream can keep or show them.
 * Undefined when the reported value has no usable hostname.
 */
function remoteHostLabel(raw: string | undefined): string | undefined {
  const trimmed = raw?.trim();
  if (!trimmed || trimmed.length > 512 || /\s/.test(trimmed)) return undefined;
  try {
    const hostname = new URL(trimmed.includes("://") ? trimmed : `https://${trimmed}`).hostname;
    return hostname || undefined;
  } catch {
    return undefined;
  }
}

/** The upstream model name as a plain label; undefined for whitespace-bearing or overlong values. */
function remoteModelLabel(raw: string | undefined): string | undefined {
  const trimmed = raw?.trim();
  if (!trimmed || trimmed.length > 200 || /\s/.test(trimmed)) return undefined;
  return trimmed;
}

export function readOllamaProvenance(
  entries: readonly Record<string, unknown>[],
  runningModels: readonly Record<string, unknown>[],
): OllamaProvenance {
  const vramBytes = new Map<string, number | undefined>();
  const remote = new Map<string, { model?: string; host?: string }>();
  for (const entry of entries) {
    const name = readString(entry, "name") ?? readString(entry, "model");
    const model = remoteModelLabel(readString(entry, "remote_model"));
    const host = remoteHostLabel(readString(entry, "remote_host"));
    if (name && (model || host)) remote.set(name, { model, host });
  }
  for (const model of runningModels) {
    const name = readString(model, "name") ?? readString(model, "model");
    const vram = readNumber(model, "size_vram");
    // A loaded model reports 0 when it runs entirely in system memory (CPU only).
    if (name) vramBytes.set(name, vram !== undefined && Number.isInteger(vram) && vram >= 0 ? vram : undefined);
  }
  return { vramBytes, remote };
}

/** One plain-English caveat naming every remote model, or undefined when all are local. */
export function ollamaRemoteNote(models: readonly DiscoveredModel[]): string | undefined {
  const remote = models.filter((model) => model.remoteModel || model.remoteHost);
  if (remote.length === 0) return undefined;
  const described = remote.map(
    (model) => `${model.modelId} (${model.remoteModel ?? "upstream model"} on ${model.remoteHost ?? "another Ollama host"})`,
  );
  return `Served by another host, not this Mac: ${described.join(", ")}.`;
}

function parseModelfileNumber(parameters: string | undefined, name: string): number | undefined {
  if (!parameters) return undefined;
  const match = new RegExp(`^\\s*${name}\\s+(\\d+)\\s*$`, "m").exec(parameters);
  return match ? firstPositive(Number(match[1])) : undefined;
}


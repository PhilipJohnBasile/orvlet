// Engine adapters for the unified-memory lease broker (specs/unified-memory-lease-broker.md).
// Each adapter reads what an engine holds and drains it only through the engine's own unload:
// Ollama `keep_alive: 0`, the LM Studio REST unload, the llama.cpp router unload, or the Orvlet
// Engine's model unload. Every call goes to the loopback base URL the user enrolled, once, with a
// timeout; there are no hidden retries.
import {
  MEMORY_LEASE_ORVLET_ENGINE_ID,
  type MemoryLeaseEnrollment,
  type MemoryLeaseEngineView,
  type MemoryLeaseSizeSource,
} from "@orvlet/shared/memory-lease-broker";
import type { OrvletEngineSupervisorState } from "@orvlet/shared/orvlet-engine";

const HTTP_TIMEOUT_MS = 5_000;
const UNLOAD_TIMEOUT_MS = 60_000;
/** Working-set estimate before a model has loaded: weights plus a share for context and buffers. */
const ESTIMATE_FACTOR = 1.2;

export interface ResidentModel {
  readonly model: string;
  /** The engine's own reported size, labelled as its claim. */
  readonly sizeBytes?: number;
}

export interface LeaseEngineAdapter {
  readonly id: string;
  readonly boundary: MemoryLeaseEngineView["boundary"];
  readonly unloadMethod: MemoryLeaseEngineView["unloadMethod"];
  /** Models resident now; undefined when the engine does not answer. */
  resident(): Promise<readonly ResidentModel[] | undefined>;
  /** Whether a request is running now; undefined when the engine exposes no idle signal. */
  busy(): Promise<boolean | undefined>;
  /** The model's working set before it loads, or the engine's claim when it is loaded. */
  estimate(model: string): Promise<{ sizeBytes: number; source: MemoryLeaseSizeSource } | undefined>;
  unload(model: string): Promise<void>;
  /** The engine's root process (its footprint includes every descendant, such as Ollama runners). */
  rootPid(): Promise<number | undefined>;
  sameModel(a: string, b: string): boolean;
}

export type FetchLike = typeof fetch;

async function getJson(fetchImpl: FetchLike, url: string): Promise<unknown> {
  const response = await fetchImpl(url, { signal: AbortSignal.timeout(HTTP_TIMEOUT_MS) });
  if (!response.ok) throw new Error(`${new URL(url).pathname} answered ${response.status}`);
  return response.json();
}

async function postJson(fetchImpl: FetchLike, url: string, body: unknown): Promise<unknown> {
  const response = await fetchImpl(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(UNLOAD_TIMEOUT_MS),
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`${new URL(url).pathname} answered ${response.status}`);
  try {
    return text ? JSON.parse(text) : undefined;
  } catch {
    return undefined;
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const num = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
const str = (value: unknown): string | undefined => (typeof value === "string" && value ? value : undefined);

/** `qwen3` and `qwen3:latest` name the same Ollama model. */
export function ollamaModelName(name: string): string {
  const trimmed = name.trim();
  const slash = trimmed.lastIndexOf("/");
  return trimmed.lastIndexOf(":") > slash ? trimmed : `${trimmed}:latest`;
}

export function createOllamaAdapter(
  enrollment: MemoryLeaseEnrollment,
  deps: { fetch: FetchLike; listeningPid(port: number): Promise<number | undefined> },
): LeaseEngineAdapter {
  const base = enrollment.baseUrl;
  return {
    id: enrollment.id,
    boundary: "grace-period",
    unloadMethod: enrollment.unloadMethod,
    async resident() {
      try {
        const body = await getJson(deps.fetch, `${base}/api/ps`);
        if (!isRecord(body) || !Array.isArray(body.models)) return [];
        return body.models.filter(isRecord).flatMap((entry) => {
          const model = str(entry.name) ?? str(entry.model);
          if (!model) return [];
          const size = num(entry.size);
          return [{ model, ...(size !== undefined ? { sizeBytes: size } : {}) }];
        });
      } catch {
        return undefined;
      }
    },
    async busy() {
      return undefined;
    },
    async estimate(model) {
      const resident = (await this.resident())?.find((entry) => this.sameModel(entry.model, model));
      if (resident?.sizeBytes) return { sizeBytes: resident.sizeBytes, source: "engine-claim" };
      try {
        const body = await getJson(deps.fetch, `${base}/api/tags`);
        if (!isRecord(body) || !Array.isArray(body.models)) return undefined;
        const entry = body.models.filter(isRecord).find((tag) => this.sameModel(str(tag.name) ?? "", model));
        const size = num(entry?.size);
        return size ? { sizeBytes: Math.round(size * ESTIMATE_FACTOR), source: "estimate" } : undefined;
      } catch {
        return undefined;
      }
    },
    async unload(model) {
      if (enrollment.unloadMethod !== "ollama-keep-alive") throw new Error("This engine has no unload Orvlet may call.");
      await postJson(deps.fetch, `${base}/api/generate`, { model, keep_alive: 0, stream: false });
    },
    rootPid: () => deps.listeningPid(Number(new URL(base).port)),
    sameModel: (a, b) => ollamaModelName(a) === ollamaModelName(b),
  };
}

export function createLmStudioAdapter(
  enrollment: MemoryLeaseEnrollment,
  deps: { fetch: FetchLike; listeningPid(port: number): Promise<number | undefined> },
): LeaseEngineAdapter {
  const base = enrollment.baseUrl;
  const entries = async () => {
    const body = await getJson(deps.fetch, `${base}/api/v1/models`);
    if (!isRecord(body) || !Array.isArray(body.models)) return [];
    return body.models.filter(isRecord).flatMap((entry) => {
      const key = str(entry.key);
      if (!key) return [];
      const instances = Array.isArray(entry.loaded_instances) ? entry.loaded_instances.filter(isRecord) : [];
      const size = num(entry.size_bytes);
      return [{ key, instanceIds: instances.map((instance) => str(instance.id)).filter((id): id is string => Boolean(id)), size }];
    });
  };
  const same = (a: string, b: string) => a === b || a.endsWith(`/${b}`) || b.endsWith(`/${a}`);
  return {
    id: enrollment.id,
    boundary: "grace-period",
    unloadMethod: enrollment.unloadMethod,
    async resident() {
      try {
        return (await entries())
          .filter((entry) => entry.instanceIds.length > 0)
          .map((entry) => ({ model: entry.key, ...(entry.size !== undefined ? { sizeBytes: entry.size } : {}) }));
      } catch {
        return undefined;
      }
    },
    async busy() {
      return undefined;
    },
    async estimate(model) {
      try {
        const entry = (await entries()).find((candidate) => same(candidate.key, model));
        return entry?.size ? { sizeBytes: Math.round(entry.size * ESTIMATE_FACTOR), source: "estimate" } : undefined;
      } catch {
        return undefined;
      }
    },
    async unload(model) {
      if (enrollment.unloadMethod !== "lm-studio-unload") throw new Error("This engine has no unload Orvlet may call.");
      const entry = (await entries()).find((candidate) => same(candidate.key, model));
      for (const instanceId of entry?.instanceIds.length ? entry.instanceIds : [model]) {
        await postJson(deps.fetch, `${base}/api/v1/models/unload`, { instance_id: instanceId });
      }
    },
    rootPid: () => deps.listeningPid(Number(new URL(base).port)),
    sameModel: same,
  };
}

export function createLlamaCppAdapter(
  enrollment: MemoryLeaseEnrollment,
  deps: { fetch: FetchLike; listeningPid(port: number): Promise<number | undefined> },
): LeaseEngineAdapter {
  const base = enrollment.baseUrl;
  return {
    id: enrollment.id,
    boundary: "idle-signal",
    unloadMethod: enrollment.unloadMethod,
    async resident() {
      try {
        const body = await getJson(deps.fetch, `${base}/models`);
        const data = isRecord(body) && Array.isArray(body.data) ? body.data.filter(isRecord) : [];
        return data.flatMap((entry) => {
          const id = str(entry.id);
          const status = isRecord(entry.status) ? str(entry.status.value) : undefined;
          // A single-model llama-server lists its one model without a status: it is loaded.
          return id && (status === undefined || status === "loaded" || status === "loading") ? [{ model: id }] : [];
        });
      } catch {
        return undefined;
      }
    },
    async busy() {
      try {
        const body = await getJson(deps.fetch, `${base}/slots`);
        if (!Array.isArray(body)) return undefined;
        return body.filter(isRecord).some((slot) => slot.is_processing === true);
      } catch {
        return undefined;
      }
    },
    async estimate() {
      return undefined;
    },
    async unload(model) {
      if (enrollment.unloadMethod !== "llama-cpp-router-unload") throw new Error("This engine has no unload Orvlet may call.");
      await postJson(deps.fetch, `${base}/models/unload`, { model });
    },
    rootPid: () => deps.listeningPid(Number(new URL(base).port)),
    sameModel: (a, b) => a === b,
  };
}

/** An OpenAI-compatible server: the broker can see and measure it but has no unload to call. */
export function createPlainAdapter(
  enrollment: MemoryLeaseEnrollment,
  deps: { fetch: FetchLike; listeningPid(port: number): Promise<number | undefined> },
): LeaseEngineAdapter {
  return {
    id: enrollment.id,
    boundary: "grace-period",
    unloadMethod: "none",
    resident: async () => undefined,
    busy: async () => undefined,
    estimate: async () => undefined,
    unload: async () => {
      throw new Error("This engine has no unload Orvlet may call.");
    },
    rootPid: () => deps.listeningPid(Number(new URL(enrollment.baseUrl).port)),
    sameModel: (a, b) => a === b,
  };
}

export function createEnrolledEngineAdapter(
  enrollment: MemoryLeaseEnrollment,
  deps: { fetch: FetchLike; listeningPid(port: number): Promise<number | undefined> },
): LeaseEngineAdapter {
  switch (enrollment.runtime) {
    case "ollama":
    case "mlx-serve":
      return createOllamaAdapter(enrollment, deps);
    case "lm-studio":
      return createLmStudioAdapter(enrollment, deps);
    case "llama.cpp":
      return createLlamaCppAdapter(enrollment, deps);
    case "openai-compatible":
      return createPlainAdapter(enrollment, deps);
  }
}

/** The part of Main's engine supervisor the broker uses; it never starts the engine to drain it. */
export interface OrvletEngineLeaseSupervisor {
  state(): OrvletEngineSupervisorState;
  unload(): Promise<unknown>;
  listModelsIfRunning(): Promise<readonly { id: string; sizeBytes: number }[] | undefined>;
  onStateChange(listener: (state: OrvletEngineSupervisorState) => void): () => void;
}

export function createOrvletEngineAdapter(supervisor: OrvletEngineLeaseSupervisor): LeaseEngineAdapter {
  const loaded = () => {
    const state = supervisor.state();
    return state.process === "running" ? state.status?.model : undefined;
  };
  return {
    id: MEMORY_LEASE_ORVLET_ENGINE_ID,
    boundary: "engine-turn",
    unloadMethod: "orvlet-engine-unload",
    async resident() {
      const state = supervisor.state();
      if (state.process !== "running") return [];
      const model = loaded();
      return model ? [{ model: model.id, ...(model.weightsBytes ? { sizeBytes: model.weightsBytes } : {}) }] : [];
    },
    async busy() {
      const state = supervisor.state();
      if (state.process !== "running") return false;
      return state.activity?.generating === true || state.status?.state === "loading" || state.status?.state === "busy";
    },
    async estimate(model) {
      const listing = await supervisor.listModelsIfRunning().catch(() => undefined);
      const entry = listing?.find((candidate) => candidate.id === model || candidate.id.startsWith(model));
      return entry?.sizeBytes ? { sizeBytes: Math.round(entry.sizeBytes * ESTIMATE_FACTOR), source: "estimate" } : undefined;
    },
    async unload() {
      await supervisor.unload();
    },
    async rootPid() {
      const state = supervisor.state();
      return state.process === "running" ? state.pid : undefined;
    },
    sameModel: (a, b) => a === b || a.startsWith(b) || b.startsWith(a),
  };
}

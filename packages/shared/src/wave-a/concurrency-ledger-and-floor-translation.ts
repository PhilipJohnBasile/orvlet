type Payload = Record<string, unknown>;

function options(value: unknown): Payload {
  if (value === undefined) return {};
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid template options.");
  return value as Payload;
}

/** OpenAI-compatible JSON, including Qwen/MLX template kwargs passed through an SDK extra_body. */
export function translateReasoningFloor(payload: Readonly<Payload>, autoNothink = false): Payload {
  const extra = options(payload.extra_body);
  const directTemplate = options(payload.chat_template_kwargs);
  const extraTemplate = options(extra.chat_template_kwargs);
  const containers = [payload, extra, directTemplate, extraTemplate];
  if (!autoNothink && !containers.some(node => node.enable_thinking === false)) return { ...payload };
  function floor(node: Readonly<Payload>) {
    return { ...node, ...(Object.hasOwn(node, "enable_thinking") ? { enable_thinking: false } : {}),
      reasoning_effort: "none" };
  }
  return { ...floor(payload),
    ...(payload.chat_template_kwargs === undefined ? {} : { chat_template_kwargs: floor(directTemplate) }),
    ...(payload.extra_body === undefined ? {} : { extra_body: { ...floor(extra),
      ...(extra.chat_template_kwargs === undefined ? {} : { chat_template_kwargs: floor(extraTemplate) }) } }),
  };
}

function integer(value: number, min = 0) {
  if (!Number.isSafeInteger(value) || value < min) throw new Error("Invalid integer quantity.");
  return value;
}

function identifier(value: string) {
  if (typeof value !== "string" || !value || value !== value.trim()) throw new Error("Invalid resource identity.");
  return value;
}

export interface CheckpointEstimate { readonly id: string; readonly bytes: number }

export function smallerModelSuggestions(requested: CheckpointEstimate, availableBytes: number,
  catalog: readonly CheckpointEstimate[]) {
  integer(availableBytes);
  integer(requested.bytes, 1);
  identifier(requested.id);
  if (requested.bytes <= availableBytes) return [];
  const ids = new Set<string>();
  return catalog.filter(item => {
    if (ids.has(identifier(item.id))) throw new Error("Duplicate checkpoint estimate.");
    ids.add(item.id);
    return integer(item.bytes, 1) <= availableBytes && item.id !== requested.id;
  }).sort((a, b) => b.bytes - a.bytes || (a.id < b.id ? -1 : 1));
}

export function localModelConflicts(resident: string | undefined, requested: string) {
  identifier(requested);
  return resident !== undefined && identifier(resident) !== requested;
}

export interface TurnRequest {
  readonly id: string;
  readonly engine: string;
  readonly model: string;
  readonly weights: number;
  readonly working: number;
  readonly media?: "image" | "video";
}

interface Residency {
  readonly generation: symbol;
  readonly model: string;
  readonly weights: number;
  offload: number;
  active: number;
  readonly ready: Set<"image" | "video">;
}
interface TurnLease extends TurnRequest { readonly generation: symbol }

/** One host calls admitNext until it returns undefined, and pumps again after release or cancellation. */
export class ServingMemoryLedger {
  readonly #capacity: number;
  readonly #maxBypass: number;
  readonly #engines = new Map<string, Residency>();
  readonly #running = new Map<string, TurnLease>();
  readonly #queue: { request: TurnRequest; bypassed: number }[] = [];

  constructor(capacityBytes: number, maxBypass = 3) {
    this.#capacity = integer(capacityBytes, 1);
    this.#maxBypass = integer(maxBypass);
  }

  get usedBytes() {
    let bytes = 0;
    for (const resident of this.#engines.values()) bytes += resident.weights + resident.offload;
    for (const turn of this.#running.values()) bytes += turn.working;
    return bytes;
  }

  enqueue(request: TurnRequest) {
    identifier(request.id);
    identifier(request.engine);
    identifier(request.model);
    integer(request.weights, 1);
    integer(request.working);
    if (request.weights > this.#capacity - request.working) throw new Error("Turn exceeds the available capacity.");
    if (request.media !== undefined && request.media !== "image" && request.media !== "video") throw new Error("Invalid media.");
    if (this.#running.has(request.id) || this.#queue.some(entry => entry.request.id === request.id)) {
      throw new Error("Duplicate turn.");
    }
    const resident = this.#engines.get(request.engine);
    if ((resident?.model === request.model && resident.weights !== request.weights) ||
      this.#queue.some(({ request: other }) => other.engine === request.engine && other.model === request.model &&
        other.weights !== request.weights)) throw new Error("Inconsistent resident weight estimate.");
    const ticket = Object.freeze({ ...request });
    this.#queue.push({ request: ticket, bypassed: 0 });
    return ticket;
  }

  #plan(request: TurnRequest) {
    const current = this.#engines.get(request.engine);
    const conflict = localModelConflicts(current?.model, request.model);
    if (current?.active && conflict) return undefined;
    const evict = new Set<string>();
    let free = this.#capacity - this.usedBytes;
    if (current && conflict) {
      evict.add(request.engine);
      free += current.weights + current.offload;
    }
    const required = request.working + (current && !conflict ? 0 : request.weights);
    const shrink = new Map<string, number>();
    for (const [id, resident] of this.#engines) {
      if (required <= free) break;
      if (resident.active || !resident.offload || evict.has(id)) continue;
      const bytes = Math.min(required - free, resident.offload);
      shrink.set(id, bytes);
      free += bytes;
    }
    for (const [id, resident] of this.#engines) {
      if (required <= free) break;
      if (id === request.engine || resident.active) continue;
      evict.add(id);
      free += resident.weights + resident.offload - (shrink.get(id) ?? 0);
      shrink.delete(id);
    }
    return free >= required ? { evict, shrink } : undefined;
  }

  admitNext() {
    for (const [index, entry] of this.#queue.entries()) {
      const { request } = entry;
      const plan = this.#plan(request);
      if (!plan) {
        if (entry.bypassed >= this.#maxBypass) break;
        continue;
      }
      for (let i = 0; i < index; i++) this.#queue[i]!.bypassed++;
      this.#queue.splice(index, 1);
      const evicted = [...plan.evict].map(engine => ({ engine, generation: this.#engines.get(engine)!.generation }));
      for (const engine of plan.evict) this.#engines.delete(engine);
      const shrunk = [...plan.shrink].map(([engine, bytes]) => {
        const resident = this.#engines.get(engine)!;
        resident.offload -= bytes;
        return { engine, generation: resident.generation, bytes };
      });
      const resident = this.#engines.get(request.engine) ?? {
        generation: Symbol(), model: request.model, weights: request.weights, active: 0, offload: 0,
        ready: new Set<"image" | "video">(),
      };
      resident.active++;
      this.#engines.set(request.engine, resident);
      const lease = Object.freeze({ ...request, generation: resident.generation });
      this.#running.set(lease.id, lease);
      return { lease, evicted, shrunk };
    }
    return undefined;
  }

  cancelQueued(ticket: TurnRequest) {
    const index = this.#queue.findIndex(entry => entry.request === ticket);
    if (index < 0) return false;
    this.#queue.splice(index, 1);
    return true;
  }

  resizeOffload(engine: string, generation: symbol, bytes: number) {
    integer(bytes);
    const resident = this.#engines.get(engine);
    if (!resident || resident.generation !== generation || bytes - resident.offload > this.#capacity - this.usedBytes) {
      throw new Error("Invalid engine offload reservation.");
    }
    resident.offload = bytes;
  }

  markMediaReady(lease: TurnLease) {
    if (!lease.media || this.#running.get(lease.id) !== lease) throw new Error("Stale media reload.");
    this.#engines.get(lease.engine)!.ready.add(lease.media);
  }

  canDispatch(lease: TurnLease) {
    return this.#running.get(lease.id) === lease && (!lease.media || this.#engines.get(lease.engine)!.ready.has(lease.media));
  }

  finish(lease: TurnLease) {
    if (this.#running.get(lease.id) !== lease) return false;
    this.#running.delete(lease.id);
    const resident = this.#engines.get(lease.engine)!;
    resident.active--;
    if (!resident.active) {
      // Map iteration evicts the least recently idled resident first.
      this.#engines.delete(lease.engine);
      this.#engines.set(lease.engine, resident);
    }
    return true;
  }

  releaseIdle(engine: string, generation: symbol) {
    const resident = this.#engines.get(engine);
    if (!resident || resident.generation !== generation || resident.active) return false;
    return this.#engines.delete(engine);
  }
}

export function orderParallelToolResults<T extends { readonly tool_call_id: string }>(
  callIds: readonly string[], results: readonly T[]) {
  const calls = new Set(Array.from(callIds, identifier));
  if (calls.size !== callIds.length || results.length !== calls.size) throw new Error("Ambiguous parallel tool turn.");
  const byId = new Map<string, T>();
  for (const result of results) {
    if (!calls.has(result.tool_call_id) || byId.has(result.tool_call_id)) throw new Error("Unmatched tool result.");
    byId.set(result.tool_call_id, result);
  }
  return callIds.map(id => byId.get(id)!);
}

export function clampSampling(input: { top_k?: number; top_p?: number; temperature?: number }, vocabSize: number) {
  integer(vocabSize, 1);
  function clamp(value: number, max: number) {
    if (!Number.isFinite(value)) throw new Error("Sampling parameters must be finite.");
    return Math.min(max, Math.max(0, value));
  }
  return {
    ...(input.top_k === undefined ? {} : { top_k: Math.trunc(clamp(input.top_k, vocabSize)) }),
    ...(input.top_p === undefined ? {} : { top_p: clamp(input.top_p, 1) }),
    ...(input.temperature === undefined ? {} : { temperature: clamp(input.temperature, 2) }),
  };
}

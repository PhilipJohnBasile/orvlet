// One client for cosine scoring of stored vectors (specs/native-cosine-topk-row2836.md). A native Swift helper
// (Accelerate below a size threshold, Metal above) holds a corpus resident and scores queries against it; the
// JavaScript loop is the fallback and is what runs whenever the helper is missing, failing, too small to pay off,
// or not yet loaded with this corpus. Vectors are never logged.
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { z } from "zod";
import { NATIVE_COSINE_HELPER_PATH_ENV } from "@orvlet/shared";
import { createServiceLogger } from "../logger/serviceLogger.js";
import { cosineSimilarity } from "./knowledgeRanking.js";

const log = createServiceLogger("native-cosine");

/** Rows times dimensions below which the JavaScript loop is used (measured; see the row 2836 receipt). */
export const NATIVE_COSINE_MIN_ELEMENTS = 4_000_000;
const MAX_NATIVE_BYTES = 512 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = 120_000;
const IDLE_TIMEOUT_MS = 5 * 60_000;

export type CosineVector = ArrayLike<number>;

export interface CosineHit {
  index: number;
  score: number;
}

export const jsCosine = cosineSimilarity;

export function jsCosineScores(vectors: readonly (CosineVector | undefined)[], query: CosineVector): number[] {
  return vectors.map((vector) => (vector ? jsCosine(query, vector) : 0));
}

/** Score descending, then lower index first (the order every caller already sorts by). */
export function topKOf(scores: ArrayLike<number>, k: number): CosineHit[] {
  const hits: CosineHit[] = [];
  for (let index = 0; index < scores.length; index += 1) hits.push({ index, score: scores[index]! });
  hits.sort((left, right) => right.score - left.score || left.index - right.index);
  return hits.slice(0, Math.max(0, k));
}

// ---------------------------------------------------------------------------------------------
// Helper transport

const answerSchema = z
  .object({ ok: z.boolean(), error: z.string().optional(), engine: z.string().optional(), returned: z.number().int().nonnegative().optional(), payloadBytes: z.number().int().nonnegative() })
  .passthrough();
type Answer = z.infer<typeof answerSchema>;

interface Pending {
  resolve: (value: { answer: Answer; payload: Buffer }) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

export class CosineHelperConnection {
  private buffer: Buffer = Buffer.alloc(0);
  private queue: { header: Record<string, unknown>; payload: Buffer | undefined; pending: Pending }[] = [];
  private inFlight: Pending | undefined;
  private closed = false;
  onClose: (() => void) | undefined;

  constructor(private readonly child: ChildProcessWithoutNullStreams) {
    child.stdout.on("data", (chunk: Buffer) => this.receive(chunk));
    child.stdin.on("error", () => this.fail(new Error("The cosine helper closed its input.")));
    child.on("error", (error) => this.fail(error));
    child.on("exit", () => this.fail(new Error("The cosine helper stopped.")));
    child.stderr.on("data", () => undefined);
  }

  /** The helper keeps the event loop alive only while a request is outstanding. */
  setReferenced(referenced: boolean): void {
    const handles = [this.child, this.child.stdin, this.child.stdout, this.child.stderr] as unknown as { ref?: () => void; unref?: () => void }[];
    for (const handle of handles) (referenced ? handle.ref : handle.unref)?.call(handle);
  }

  get alive(): boolean {
    return !this.closed;
  }

  request(header: Record<string, unknown>, payload?: Buffer): Promise<{ answer: Answer; payload: Buffer }> {
    if (this.closed) return Promise.reject(new Error("The cosine helper is not running."));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => this.fail(new Error("The cosine helper did not answer in time.")), REQUEST_TIMEOUT_MS);
      timer.unref();
      this.setReferenced(true);
      this.queue.push({ header, payload, pending: { resolve, reject, timer } });
      void this.pump();
    });
  }

  private async pump(): Promise<void> {
    if (this.inFlight || this.closed) return;
    const next = this.queue.shift();
    if (!next) return;
    this.inFlight = next.pending;
    const head = Buffer.from(JSON.stringify({ ...next.header, payloadBytes: next.payload?.byteLength ?? 0 }), "utf8");
    const length = Buffer.alloc(4);
    length.writeUInt32LE(head.byteLength);
    try {
      this.child.stdin.write(Buffer.concat([length, head]));
      if (next.payload && !this.child.stdin.write(next.payload)) {
        await new Promise<void>((resolve) => this.child.stdin.once("drain", () => resolve()));
      }
    } catch (error) {
      this.fail(error instanceof Error ? error : new Error(String(error)));
    }
  }

  private receive(chunk: Buffer): void {
    this.buffer = this.buffer.byteLength === 0 ? chunk : Buffer.concat([this.buffer, chunk]);
    for (;;) {
      if (this.buffer.byteLength < 4) return;
      const headerLength = this.buffer.readUInt32LE(0);
      if (headerLength === 0 || headerLength > 4096) return this.fail(new Error("The cosine helper sent an invalid frame."));
      if (this.buffer.byteLength < 4 + headerLength) return;
      let answer: Answer;
      try {
        answer = answerSchema.parse(JSON.parse(this.buffer.subarray(4, 4 + headerLength).toString("utf8")));
      } catch {
        return this.fail(new Error("The cosine helper sent an invalid answer."));
      }
      const total = 4 + headerLength + answer.payloadBytes;
      if (this.buffer.byteLength < total) return;
      const payload = Buffer.from(this.buffer.subarray(4 + headerLength, total));
      this.buffer = this.buffer.subarray(total);
      const pending = this.inFlight;
      this.inFlight = undefined;
      if (pending) {
        clearTimeout(pending.timer);
        pending.resolve({ answer, payload });
      }
      if (this.queue.length === 0) this.setReferenced(false);
      void this.pump();
    }
  }

  fail(error: Error): void {
    if (this.closed) return;
    this.closed = true;
    const waiting = [this.inFlight, ...this.queue.map((item) => item.pending)];
    this.inFlight = undefined;
    this.queue = [];
    for (const pending of waiting) {
      if (!pending) continue;
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.child.stdin.destroy();
    this.child.kill();
    this.onClose?.();
  }

  close(): void {
    this.fail(new Error("The cosine helper was closed."));
  }
}

// ---------------------------------------------------------------------------------------------
// Resident corpora

interface Resident {
  key: string;
  generation: number;
  refs: readonly unknown[];
  /** Corpus row for each caller row, -1 when the row has no usable vector. */
  rows: Int32Array;
  dim: number;
  count: number;
}

export interface NativeCosineOptions {
  helperPath?: string | undefined;
  minElements?: number;
  /** Test seam: a connection to a helper (or a fake) instead of spawning one. */
  connect?: (path: string) => Promise<CosineHelperConnection>;
  idleMs?: number;
  /** Which helper engine to request (tests and benchmarks); the helper picks by size otherwise. */
  engine?: "auto" | "accelerate" | "metal";
}

export class NativeCosine {
  private connection: Promise<CosineHelperConnection | undefined> | undefined;
  private generation = 0;
  private disabled = false;
  private keySeed = 0;
  /** Counters for the proof in specs/native-cosine-topk-row2836.md; they hold no vectors. */
  readonly stats = { nativeScores: 0, jsScores: 0, uploads: 0 };
  private idle: NodeJS.Timeout | undefined;
  private readonly residents = new WeakMap<object, Resident>();
  private readonly uploading = new WeakSet<object>();
  private readonly registry = new FinalizationRegistry<{ key: string; generation: number }>((held) => {
    if (held.generation === this.generation) void this.drop(held.key);
  });

  constructor(private readonly options: NativeCosineOptions = {}) {}

  private helperPath(): string | undefined {
    const path = this.options.helperPath ?? process.env[NATIVE_COSINE_HELPER_PATH_ENV]?.trim();
    return path || undefined;
  }

  private minElements(): number {
    const fromEnv = Number(process.env["ORVLET_COSINE_NATIVE_MIN_ELEMENTS"]);
    return this.options.minElements ?? (Number.isFinite(fromEnv) && fromEnv >= 0 && process.env["ORVLET_COSINE_NATIVE_MIN_ELEMENTS"] ? fromEnv : NATIVE_COSINE_MIN_ELEMENTS);
  }

  get available(): boolean {
    return !this.disabled && this.helperPath() !== undefined;
  }

  private async connect(): Promise<CosineHelperConnection | undefined> {
    const path = this.helperPath();
    if (!path || this.disabled) return undefined;
    this.connection ??= (async () => {
      try {
        const connection = this.options.connect ? await this.options.connect(path) : await spawnHelper(path);
        const hello = await connection.request({ op: "hello" });
        if (!hello.answer.ok) throw new Error(hello.answer.error ?? "The helper did not accept hello.");
        connection.onClose = () => {
          this.connection = undefined;
          this.generation += 1;
        };
        return connection;
      } catch (error) {
        this.disable(error);
        return undefined;
      }
    })();
    return await this.connection;
  }

  private disable(error: unknown): void {
    this.disabled = true;
    this.connection = undefined;
    log.warn(undefined, "Native cosine scoring is off; using the JavaScript loop.", { reason: error instanceof Error ? error.message : "unknown" });
  }

  private touch(connection: CosineHelperConnection): void {
    if (this.idle) clearTimeout(this.idle);
    this.idle = setTimeout(() => {
      connection.close();
    }, this.options.idleMs ?? IDLE_TIMEOUT_MS);
    this.idle.unref();
  }

  private async drop(key: string): Promise<void> {
    const connection = await this.connection;
    if (connection?.alive) await connection.request({ op: "drop", key }).catch(() => undefined);
  }

  /** Stops the helper and forgets every resident corpus. */
  close(): void {
    void this.connection?.then((connection) => connection?.close());
    this.connection = undefined;
  }

  private valid(resident: Resident | undefined, refs: readonly unknown[]): resident is Resident {
    if (!resident || resident.generation !== this.generation || resident.refs.length !== refs.length) return false;
    for (let index = 0; index < refs.length; index += 1) if (resident.refs[index] !== refs[index]) return false;
    return true;
  }

  /**
   * Cosine of `query` against each row (0 for rows without a vector or of another length). The first search of a corpus
   * answers from JavaScript and loads the helper in the background; later searches run natively.
   */
  async scores(input: { owner: object; refs: readonly unknown[]; resolve: (ref: unknown) => CosineVector | undefined; query: CosineVector }): Promise<number[]> {
    const { owner, refs, resolve, query } = input;
    const started = performance.now();
    const fallback = () => {
      this.stats.jsScores += 1;
      const out = jsCosineScores(refs.map(resolve), query);
      if (this.available && refs.length * query.length >= 1_000_000 && this.stats.jsScores <= 20) log.info(undefined, "JavaScript cosine scores answered.", { rows: refs.length, dim: query.length, ms: Math.round(performance.now() - started), nativeScores: this.stats.nativeScores, jsScores: this.stats.jsScores });
      return out;
    };
    if (!this.available || refs.length * query.length < this.minElements() || query.length === 0 || refs.length * query.length * 4 > MAX_NATIVE_BYTES) return fallback();
    const resident = this.residents.get(owner);
    if (this.valid(resident, refs)) {
      try {
        const connection = await this.connect();
        if (connection && this.valid(resident, refs)) {
          const answer = await connection.request({ op: "scores", key: resident.key, dim: query.length, engine: this.options.engine ?? "auto" }, floatBuffer(query));
          if (answer.answer.ok && answer.payload.byteLength === resident.count * 4) {
            this.touch(connection);
            this.stats.nativeScores += 1;
            if (this.stats.nativeScores <= 20) log.info(undefined, "Native cosine scores answered.", { rows: resident.count, dim: resident.dim, engine: answer.answer.engine, ms: Math.round(performance.now() - started), nativeScores: this.stats.nativeScores, jsScores: this.stats.jsScores });
            const raw = new Float32Array(answer.payload.buffer.slice(answer.payload.byteOffset, answer.payload.byteOffset + resident.count * 4));
            const out = Array.from({ length: refs.length }, () => 0);
            for (let index = 0; index < refs.length; index += 1) {
              const row = resident.rows[index]!;
              out[index] = row < 0 ? 0 : raw[row]!;
            }
            return out;
          }
          if (!answer.answer.ok) throw new Error(answer.answer.error ?? "The helper refused the query.");
        }
      } catch (error) {
        this.disable(error);
      }
      return fallback();
    }
    if (!this.uploading.has(owner)) {
      this.uploading.add(owner);
      void this.upload(owner, refs, resolve, query.length).finally(() => this.uploading.delete(owner));
    }
    return fallback();
  }

  /** Top `k` rows by cosine. Native when resident, otherwise the JavaScript loop. */
  async topK(input: { owner: object; refs: readonly unknown[]; resolve: (ref: unknown) => CosineVector | undefined; query: CosineVector; k: number }): Promise<CosineHit[]> {
    const { owner, refs, resolve, query, k } = input;
    const resident = this.residents.get(owner);
    if (this.available && this.valid(resident, refs) && refs.length * query.length >= this.minElements() && k > 0 && k <= 100_000) {
      try {
        const connection = await this.connect();
        if (connection) {
          const answer = await connection.request({ op: "topk", key: resident.key, dim: query.length, k, engine: this.options.engine ?? "auto" }, floatBuffer(query));
          if (answer.answer.ok) {
            this.touch(connection);
            const returned = answer.answer.returned ?? 0;
            if (answer.payload.byteLength === returned * 8) {
              const indices = new Uint32Array(answer.payload.buffer.slice(answer.payload.byteOffset, answer.payload.byteOffset + returned * 4));
              const values = new Float32Array(answer.payload.buffer.slice(answer.payload.byteOffset + returned * 4, answer.payload.byteOffset + returned * 8));
              const callerRow = new Int32Array(resident.count);
              for (let index = 0; index < resident.rows.length; index += 1) {
                const row = resident.rows[index]!;
                if (row >= 0) callerRow[row] = index;
              }
              const hits = Array.from(indices, (row, position) => ({ index: callerRow[row]!, score: values[position]! }));
              // Rows without a vector score 0 in JavaScript; the helper's answer is exact unless those rows could rank inside it.
              const exact = hits.length >= Math.min(k, refs.length) && (resident.count === refs.length || (hits.at(-1)?.score ?? 0) > 0);
              if (exact) return hits.slice(0, k);
              return topKOf(await this.scores(input), k);
            }
          } else {
            throw new Error(answer.answer.error ?? "The helper refused the query.");
          }
        }
      } catch (error) {
        this.disable(error);
      }
    } else if (this.available && !this.valid(resident, refs) && refs.length * query.length >= this.minElements() && !this.uploading.has(owner)) {
      this.uploading.add(owner);
      void this.upload(owner, refs, resolve, query.length).finally(() => this.uploading.delete(owner));
    }
    return topKOf(jsCosineScores(refs.map(resolve), query), k);
  }

  /** Loads a corpus now and waits for it (benchmarks and tests); `scores` and `topK` do this in the background. */
  async preload(input: { owner: object; refs: readonly unknown[]; resolve: (ref: unknown) => CosineVector | undefined; dim: number }): Promise<boolean> {
    if (!this.available) return false;
    if (this.valid(this.residents.get(input.owner), input.refs)) return true;
    await this.upload(input.owner, input.refs, input.resolve, input.dim);
    return this.valid(this.residents.get(input.owner), input.refs);
  }

  private async upload(owner: object, refs: readonly unknown[], resolve: (ref: unknown) => CosineVector | undefined, dim: number): Promise<void> {
    try {
      const rows = new Int32Array(refs.length).fill(-1);
      let count = 0;
      const data = new Float32Array(refs.length * dim);
      for (let index = 0; index < refs.length; index += 1) {
        const vector = resolve(refs[index]);
        if (!vector || vector.length !== dim) continue;
        for (let d = 0; d < dim; d += 1) data[count * dim + d] = vector[d]!;
        rows[index] = count;
        count += 1;
      }
      if (count === 0) return;
      const connection = await this.connect();
      if (!connection) return;
      const generation = this.generation;
      const key = `c${process.pid}-${(this.keySeed += 1)}`;
      const answer = await connection.request({ op: "load", key, count, dim }, Buffer.from(data.buffer, data.byteOffset, count * dim * 4));
      if (!answer.answer.ok) throw new Error(answer.answer.error ?? "The helper refused the corpus.");
      this.touch(connection);
      this.stats.uploads += 1;
      log.info(undefined, "Native cosine corpus loaded.", { rows: count, dim, uploads: this.stats.uploads });
      const replaced = this.residents.get(owner);
      this.residents.set(owner, { key, generation, refs: [...refs], rows, dim, count });
      if (replaced && replaced.generation === generation) void this.drop(replaced.key);
      this.registry.register(owner, { key, generation });
    } catch (error) {
      this.disable(error);
    }
  }
}

function floatBuffer(vector: CosineVector): Buffer {
  const floats = vector instanceof Float32Array ? vector : Float32Array.from(vector as ArrayLike<number>);
  return Buffer.from(floats.buffer, floats.byteOffset, floats.byteLength);
}

async function spawnHelper(path: string): Promise<CosineHelperConnection> {
  const { spawn } = await import("node:child_process");
  const child = spawn(path, [], { stdio: ["pipe", "pipe", "pipe"] });
  const connection = new CosineHelperConnection(child);
  connection.setReferenced(false);
  return connection;
}

let shared: NativeCosine | undefined;

/** The process-wide client every caller uses. */
export function nativeCosine(): NativeCosine {
  shared ??= new NativeCosine();
  return shared;
}

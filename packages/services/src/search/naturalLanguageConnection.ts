// Persistent stdio JSON-line connection to `orvlet-natural-language` (specs/natural-language-fallback.md).
// Split from naturalLanguageFallback.ts to stay well within repository max-lines policy.
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { z } from "zod";

export const NATURAL_LANGUAGE_PROTOCOL_VERSION = 1;
const REQUEST_TIMEOUT_MS = 15_000;
const MAX_LINE_BYTES = 16 * 1024 * 1024;

const readySchema = z.object({
  type: z.literal("ready"),
  protocolVersion: z.number().int(),
  helperVersion: z.string().optional(),
  supportedLanguages: z.array(z.string()).optional(),
  sentenceEmbeddingDimensions: z.record(z.string(), z.number().int().positive()).optional(),
});

const responseSchema = z.object({
  type: z.literal("response"),
  id: z.union([z.number().int(), z.string()]),
  ok: z.boolean(),
  result: z.record(z.string(), z.unknown()).optional(),
  error: z.object({ code: z.string(), message: z.string() }).optional(),
});

interface Pending {
  resolve(result: Record<string, unknown>): void;
  reject(error: Error): void;
  timer: NodeJS.Timeout;
  abortCleanup?: () => void;
}

export class NaturalLanguageConnection {
  private buffer = "";
  private nextId = 1;
  private readonly pending = new Map<number, Pending>();
  private closed = false;
  private readonly readyPromise: Promise<void>;

  constructor(
    private readonly child: ChildProcessWithoutNullStreams,
    private readonly onClose: () => void,
  ) {
    let readyResolve!: () => void;
    let readyReject!: (error: Error) => void;
    this.readyPromise = new Promise<void>((resolve, reject) => {
      readyResolve = resolve;
      readyReject = reject;
    });
    const readyTimer = setTimeout(() => {
      this.fail(new Error("The NaturalLanguage helper did not report ready in time."));
    }, REQUEST_TIMEOUT_MS);
    readyTimer.unref();

    let settledReady = false;
    const settleReady = (err?: Error) => {
      if (settledReady) return;
      settledReady = true;
      clearTimeout(readyTimer);
      if (err) readyReject(err);
      else readyResolve();
    };

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      this.buffer += chunk;
      if (this.buffer.length > MAX_LINE_BYTES) {
        const err = new Error("The NaturalLanguage helper exceeded the message limit.");
        settleReady(err);
        this.fail(err);
        return;
      }
      for (;;) {
        const nl = this.buffer.indexOf("\n");
        if (nl < 0) break;
        const line = this.buffer.slice(0, nl).trim();
        this.buffer = this.buffer.slice(nl + 1);
        if (!line) continue;
        let parsed: unknown;
        try {
          parsed = JSON.parse(line);
        } catch {
          const err = new Error("The NaturalLanguage helper sent non-JSON output.");
          settleReady(err);
          this.fail(err);
          return;
        }
        const ready = readySchema.safeParse(parsed);
        if (ready.success) {
          if (ready.data.protocolVersion !== NATURAL_LANGUAGE_PROTOCOL_VERSION) {
            const mismatch = new Error(`Unsupported NaturalLanguage helper protocol ${ready.data.protocolVersion}.`);
            settleReady(mismatch);
            this.fail(mismatch);
            return;
          }
          settleReady();
          continue;
        }
        const resp = responseSchema.safeParse(parsed);
        if (!resp.success || typeof resp.data.id !== "number") continue;
        const entry = this.pending.get(resp.data.id);
        if (!entry) continue;
        this.pending.delete(resp.data.id);
        clearTimeout(entry.timer);
        entry.abortCleanup?.();
        if (resp.data.ok) entry.resolve(resp.data.result ?? {});
        else entry.reject(new Error(resp.data.error?.message ?? "NaturalLanguage request failed."));
      }
    });

    child.stderr.on("data", () => undefined);
    child.stdin.on("error", () => {
      const err = new Error("The NaturalLanguage helper closed stdin.");
      settleReady(err);
      this.fail(err);
    });
    child.on("error", (error) => {
      settleReady(error);
      this.fail(error);
    });
    child.on("exit", () => {
      const err = new Error("The NaturalLanguage helper stopped.");
      settleReady(err);
      this.fail(err);
    });
  }

  get alive(): boolean {
    return !this.closed;
  }

  private setReferenced(referenced: boolean): void {
    const handles = [this.child, this.child.stdin, this.child.stdout, this.child.stderr] as unknown as Array<{
      ref?: () => void;
      unref?: () => void;
    }>;
    for (const h of handles) (referenced ? h.ref : h.unref)?.call(h);
  }

  async request(method: string, params: Record<string, unknown>, signal?: AbortSignal): Promise<Record<string, unknown>> {
    if (this.closed) throw new Error("The NaturalLanguage helper is closed.");
    if (signal?.aborted) throw new Error("NaturalLanguage request cancelled.");
    await this.readyPromise;
    if (this.closed) throw new Error("The NaturalLanguage helper is closed.");
    const id = this.nextId++;
    this.setReferenced(true);
    return new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        abortCleanup?.();
        this.updateRef();
        reject(new Error(`NaturalLanguage ${method} timed out.`));
      }, REQUEST_TIMEOUT_MS);
      timer.unref();
      const onAbort = () => {
        if (!this.pending.delete(id)) return;
        clearTimeout(timer);
        this.updateRef();
        reject(new Error("NaturalLanguage request cancelled."));
      };
      let abortCleanup: (() => void) | undefined;
      if (signal) {
        signal.addEventListener("abort", onAbort, { once: true });
        abortCleanup = () => signal.removeEventListener("abort", onAbort);
      }
      this.pending.set(id, {
        resolve: (result) => {
          this.updateRef();
          resolve(result);
        },
        reject: (error) => {
          this.updateRef();
          reject(error);
        },
        timer,
        ...(abortCleanup ? { abortCleanup } : {}),
      });
      try {
        this.child.stdin.write(`${JSON.stringify({ id, method, params })}\n`);
      } catch (error) {
        this.pending.delete(id);
        clearTimeout(timer);
        abortCleanup?.();
        this.updateRef();
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  private updateRef(): void {
    if (this.pending.size === 0 && !this.closed) this.setReferenced(false);
  }

  fail(error: Error): void {
    if (this.closed) return;
    this.closed = true;
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer);
      entry.abortCleanup?.();
      entry.reject(error);
    }
    this.pending.clear();
    try {
      this.child.kill();
    } catch {
      // Already exited.
    }
    this.onClose();
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer);
      entry.abortCleanup?.();
      entry.reject(new Error("NaturalLanguage helper disposed."));
    }
    this.pending.clear();
    try {
      this.child.stdin.end();
    } catch {
      // Ignore write-end failure.
    }
    this.onClose();
  }
}

// Monitor patterns are chosen by the model, so they are never run on the agent's own thread
// (specs/monitor-tool.md): a worker thread tests them, and a batch that takes longer than the time
// limit terminates the worker. A pattern that backtracks catastrophically therefore stops only its
// monitor, never the agent.

import { Worker } from "node:worker_threads";

/** Time one batch of lines may take before the worker is terminated. */
export const MONITOR_MATCH_TIMEOUT_MS = 1_000;

export interface LineMatch {
  /** The line matches `until`. */
  until: boolean;
  /** The line matches `until`, or `filter` (or there is no filter). */
  pass: boolean;
}

const WORKER_SOURCE = `
const { parentPort, workerData } = require("node:worker_threads");
const make = (p) => (p ? new RegExp(p.source, p.flags) : null);
const filter = make(workerData.filter);
const until = make(workerData.until);
parentPort.on("message", ({ id, lines }) => {
  const out = [];
  for (const line of lines) {
    const u = until ? until.test(line) : false;
    out.push(u ? 3 : !filter || filter.test(line) ? 1 : 0);
  }
  parentPort.postMessage({ id, out });
});
`;

const describe = (pattern: RegExp | undefined) =>
  pattern ? { source: pattern.source, flags: pattern.flags.replace(/[gy]/gu, "") } : null;

export class MonitorPatternMatcher {
  private worker: Worker | null = null;
  private nextId = 0;

  constructor(
    private readonly filter: RegExp | undefined,
    private readonly until: RegExp | undefined,
    private readonly timeoutMs = MONITOR_MATCH_TIMEOUT_MS,
  ) {}

  private start(): Worker {
    if (!this.worker) {
      this.worker = new Worker(WORKER_SOURCE, {
        eval: true,
        workerData: { filter: describe(this.filter), until: describe(this.until) },
        resourceLimits: { maxOldGenerationSizeMb: 64 },
      });
      this.worker.unref();
    }
    return this.worker;
  }

  /** Tests the lines; "timeout" when the batch took too long (the worker was terminated). */
  async match(lines: readonly string[]): Promise<LineMatch[] | "timeout"> {
    if (lines.length === 0) return [];
    if (!this.filter && !this.until) return lines.map(() => ({ until: false, pass: true }));
    const worker = this.start();
    const id = ++this.nextId;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        cleanup();
        void this.close();
        resolve("timeout");
      }, this.timeoutMs);
      const onMessage = (message: { id: number; out: number[] }) => {
        if (message.id !== id) return;
        cleanup();
        resolve(message.out.map((code) => ({ until: code === 3, pass: code !== 0 })));
      };
      const onError = () => {
        cleanup();
        void this.close();
        resolve("timeout");
      };
      const cleanup = () => {
        clearTimeout(timer);
        worker.off("message", onMessage);
        worker.off("error", onError);
      };
      worker.on("message", onMessage);
      worker.on("error", onError);
      worker.postMessage({ id, lines });
    });
  }

  async close(): Promise<void> {
    const worker = this.worker;
    this.worker = null;
    await worker?.terminate();
  }
}

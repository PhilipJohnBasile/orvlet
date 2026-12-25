// The agent runtime's port to portable sandbox environments (specs/portable-sandbox-environments.md,
// "Agent tasks"): the `SandboxEnv` tool creates the calling task's approved environment, reuses it
// or rehydrates it after loss, then runs one command in it with the lease that step returned.
import { readdir } from "node:fs/promises";
import { Writable } from "node:stream";
import type { SandboxEnvPort, SandboxEnvRunResult, SandboxEnvSummary } from "@orvlet/contracts";
import { ensureEnvironment, readApprovedManifest, taskFromSession, type SandboxEnvContext, type SandboxEnvSessionFacts } from "./lifecycle.js";
import { runInEnvironment } from "./run.js";
import { sandboxEnvPaths } from "./store.js";

/** Standard output and standard error are each kept up to this many bytes (the end is kept). */
const MAX_STREAM_BYTES = 1024 * 1024;
/** Parent links followed from a subagent session to its task. */
const MAX_TASK_DEPTH = 32;

export type SandboxEnvSessionLookup = (sessionId: string) => Promise<SandboxEnvSessionFacts | null | undefined>;

/** The root session (the task) of a session, followed through `parentID`. */
export async function rootTaskId(sessionId: string, lookup: SandboxEnvSessionLookup): Promise<string> {
  let current = sessionId;
  for (let depth = 0; depth < MAX_TASK_DEPTH; depth += 1) {
    const session = await lookup(current);
    if (!session) throw new Error(`No Local Host task with the id ${current}. Nothing was run.`);
    if (!session.parentID) return session.id;
    current = session.parentID;
  }
  throw new Error(`Session ${sessionId} is nested more than ${MAX_TASK_DEPTH} levels deep. Nothing was run.`);
}

/** Keeps the last `max` bytes written to it. */
class TailBuffer extends Writable {
  private chunks: Buffer[] = [];
  private size = 0;
  dropped = 0;

  constructor(private readonly max: number) {
    super();
  }

  override _write(chunk: Buffer | string, _encoding: BufferEncoding, callback: () => void): void {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    this.chunks.push(buffer);
    this.size += buffer.length;
    while (this.size > this.max && this.chunks.length > 0) {
      const extra = this.size - this.max;
      const first = this.chunks[0]!;
      if (first.length <= extra) {
        this.chunks.shift();
        this.size -= first.length;
        this.dropped += first.length;
      } else {
        this.chunks[0] = first.subarray(extra);
        this.size -= extra;
        this.dropped += extra;
      }
    }
    callback();
  }

  text(): string {
    const body = Buffer.concat(this.chunks).toString("utf8");
    return this.dropped > 0 ? `[${this.dropped} earlier bytes not kept]\n${body}` : body;
  }
}

async function listSummaries(context: Pick<SandboxEnvContext, "env" | "paths" | "uid" | "now" | "tasks">): Promise<SandboxEnvSummary[]> {
  const names = (await readdir(context.paths.stateRoot).catch(() => [] as string[])).sort();
  const summaries: SandboxEnvSummary[] = [];
  for (const name of names) {
    const approved = await readApprovedManifest(context, name).catch(() => undefined);
    if (!approved) continue;
    summaries.push({
      name,
      network: approved.manifest.execution.network,
      timeoutSeconds: approved.manifest.execution.resources.timeoutSeconds,
    });
  }
  return summaries;
}

export interface NodeSandboxEnvPortOptions {
  env: NodeJS.ProcessEnv;
  /** Reads a session of the runtime's session store (the Local Host's tasks). */
  lookupSession: SandboxEnvSessionLookup;
  uid?: number | null;
  now?: () => Date;
}

/**
 * The port, or undefined when no sandbox environment exists (then the tool is not registered).
 * Environments are listed once, when the app starts.
 */
export async function createNodeSandboxEnvPort(options: NodeSandboxEnvPortOptions): Promise<SandboxEnvPort | undefined> {
  const context: SandboxEnvContext = {
    env: options.env,
    paths: sandboxEnvPaths(options.env),
    uid: options.uid !== undefined ? options.uid : typeof process.getuid === "function" ? process.getuid() : null,
    now: options.now ?? (() => new Date()),
    tasks: async (taskId) => taskFromSession(taskId, await options.lookupSession(taskId)),
  };
  const summaries = await listSummaries(context);
  if (summaries.length === 0) return undefined;
  return {
    environments: () => summaries,
    async run(input): Promise<SandboxEnvRunResult> {
      if (!summaries.some((summary) => summary.name === input.environment)) {
        throw new Error(`Unknown sandbox environment "${input.environment}". Nothing was run.`);
      }
      const taskId = await rootTaskId(input.sessionId, options.lookupSession);
      const ensured = await ensureEnvironment(context, input.environment, { taskId });
      const stdout = new TailBuffer(MAX_STREAM_BYTES);
      const stderr = new TailBuffer(MAX_STREAM_BYTES);
      const outcome = await runInEnvironment(
        context,
        input.environment,
        ensured.owner.lease.id,
        ["/bin/sh", "-c", input.command],
        { stdout, stderr },
        input.signal ? { signal: input.signal } : {},
      );
      return {
        instance: ensured.action,
        leaseEpoch: ensured.owner.lease.epoch,
        effectId: outcome.effectId,
        exitCode: outcome.exitCode,
        stdout: stdout.text(),
        stderr: stderr.text(),
        timedOut: outcome.timedOut,
        stoppedProcesses: outcome.stoppedProcesses,
        lingering: outcome.lingering.map((entry) => entry.pid),
        uncertainEffects: ensured.uncertain.map((effect) => effect.effectId),
      };
    },
  };
}

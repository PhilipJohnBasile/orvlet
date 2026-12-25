// One headless agent run of an evaluation case (specs/evaluations.md, "Running"): its own process
// group behind the parent-death watchdog, the event stream written to the transcript file, and
// usage, cost and session id read from that stream.
import { spawn } from "node:child_process";
import { createWriteStream } from "node:fs";
import { mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import { createInterface } from "node:readline";
import {
  attachParentDeathWatchdog,
  withParentDeathWatchdogStdio,
  wrapWithParentDeathWatchdog,
} from "@orvlet/shared/parent-death-watchdog";

const KILL_GRACE_MS = 5_000;
const STDERR_TAIL_CHARS = 4_000;

export interface AgentCommand {
  file: string;
  args: readonly string[];
  env?: NodeJS.ProcessEnv;
}

export interface AgentStreamTotals {
  sessionId: string | null;
  inputTokens: number | null;
  outputTokens: number | null;
  totalTokens: number | null;
  /** Sum of priced requests; null when no request had a price. */
  costUsd: number | null;
  response: string | null;
  finished: boolean;
  /** Message of the last failed turn (for example "Cannot connect to API: …"). */
  lastError: string | null;
}

export interface AgentRunOutcome extends AgentStreamTotals {
  exitCode: number | null;
  timedOut: boolean;
  cancelled: boolean;
  stderrTail: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readCount(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.trunc(value) : null;
}

/** Folds one `--output-format stream-json` line into the totals. Unknown lines are ignored. */
export function accumulateAgentStreamLine(totals: AgentStreamTotals, line: string): AgentStreamTotals {
  const trimmed = line.trim();
  if (!trimmed.startsWith("{")) return totals;
  let value: unknown;
  try {
    value = JSON.parse(trimmed);
  } catch {
    return totals;
  }
  if (!isRecord(value)) return totals;
  const next = { ...totals };
  if (typeof value.sessionId === "string" && !next.sessionId) next.sessionId = value.sessionId;
  const cost = isRecord(value.payload) && isRecord(value.payload.cost) ? value.payload.cost : null;
  if (cost && typeof cost.costUsd === "number" && Number.isFinite(cost.costUsd) && cost.costUsd >= 0) {
    next.costUsd = (next.costUsd ?? 0) + cost.costUsd;
  }
  if (value.type === "turn.failed" && isRecord(value.payload) && isRecord(value.payload.error)) {
    const message = value.payload.error.message;
    if (typeof message === "string" && message.trim()) next.lastError = message.trim().slice(0, 500);
  }
  if (value.type === "result") {
    next.finished = true;
    if (typeof value.sessionId === "string") next.sessionId = value.sessionId;
    if (typeof value.response === "string") next.response = value.response;
    const usage = isRecord(value.usage) ? value.usage : {};
    const projection = isRecord(value.projection) ? value.projection : {};
    next.inputTokens = readCount(usage.inputTokens);
    next.outputTokens = readCount(usage.outputTokens);
    next.totalTokens =
      // A context projection can lag cumulative provider usage across model requests.
      readCount(usage.totalTokens) ??
      (next.inputTokens !== null && next.outputTokens !== null
        ? next.inputTokens + next.outputTokens
        : null) ??
      readCount(projection.totalTokenCount);
  }
  return next;
}

export function emptyAgentStreamTotals(): AgentStreamTotals {
  return {
    sessionId: null,
    inputTokens: null,
    outputTokens: null,
    totalTokens: null,
    costUsd: null,
    response: null,
    finished: false,
    lastError: null,
  };
}

export async function runAgentForCase(input: {
  command: AgentCommand;
  cwd: string;
  transcriptPath: string;
  timeoutMs: number;
  signal?: AbortSignal;
}): Promise<AgentRunOutcome> {
  await mkdir(dirname(input.transcriptPath), { recursive: true, mode: 0o700 });
  const transcript = createWriteStream(input.transcriptPath, { mode: 0o600 });
  const launch = wrapWithParentDeathWatchdog(input.command.file, input.command.args, {
    platform: process.platform,
  });
  const child = spawn(launch.file, [...launch.args], {
    cwd: input.cwd,
    env: input.command.env ?? process.env,
    stdio: (launch.wrapped
      ? withParentDeathWatchdogStdio(["ignore", "pipe", "pipe"])
      : ["ignore", "pipe", "pipe"]) as ["ignore", "pipe", "pipe"],
    detached: true,
    windowsHide: true,
  });
  if (launch.wrapped) attachParentDeathWatchdog(child);

  let totals = emptyAgentStreamTotals();
  let stderrTail = "";
  let timedOut = false;
  let cancelled = false;
  let killTimer: ReturnType<typeof setTimeout> | undefined;
  const signalGroup = (signal: NodeJS.Signals) => {
    try {
      if (child.pid) process.kill(-child.pid, signal);
      else child.kill(signal);
    } catch {
      // Already gone.
    }
  };
  const stop = () => {
    signalGroup("SIGTERM");
    killTimer ??= setTimeout(() => signalGroup("SIGKILL"), KILL_GRACE_MS);
    killTimer.unref();
  };
  const timeout = setTimeout(() => {
    timedOut = true;
    stop();
  }, input.timeoutMs);
  const onAbort = () => {
    cancelled = true;
    stop();
  };
  if (input.signal?.aborted) onAbort();
  else input.signal?.addEventListener("abort", onAbort, { once: true });

  const lines = createInterface({ input: child.stdout! });
  lines.on("line", (line) => {
    transcript.write(`${line}\n`);
    totals = accumulateAgentStreamLine(totals, line);
  });
  child.stderr?.on("data", (chunk: Buffer) => {
    stderrTail = (stderrTail + chunk.toString("utf8")).slice(-STDERR_TAIL_CHARS);
  });
  const exitCode = await new Promise<number | null>((resolveExit) => {
    child.once("error", (error) => {
      stderrTail = `${stderrTail}${error.message}\n`.slice(-STDERR_TAIL_CHARS);
      resolveExit(null);
    });
    child.once("close", (code) => resolveExit(code));
  });
  clearTimeout(timeout);
  if (killTimer) clearTimeout(killTimer);
  input.signal?.removeEventListener("abort", onAbort);
  // Anything the agent started in its group (tools, servers) ends with it.
  signalGroup("SIGKILL");
  await new Promise<void>((resolveClose) => transcript.end(() => resolveClose()));
  return { ...totals, exitCode, timedOut, cancelled, stderrTail };
}

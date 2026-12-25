// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// One child process per audio studio job (specs/audio-studio.md, "Jobs"): its own process group, an
// AbortSignal that stops the whole group (SIGTERM, then SIGKILL after 3 s), a bounded stderr tail,
// JSON-line events from stdout and no shell. Nothing is retried.
import { spawn } from "node:child_process";

export class AudioStudioCancelledError extends Error {
  constructor() {
    super("The job was cancelled; nothing was kept.");
    this.name = "AudioStudioCancelledError";
  }
}

export interface AudioProcessResult {
  code: number | null;
  stdout: string;
  stderr: string;
  events: Array<Record<string, unknown>>;
}

const STDOUT_LIMIT = 8 << 20;

export async function runAudioProcess(input: {
  file: string;
  args: readonly string[];
  env: Record<string, string | undefined>;
  cwd?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
  onEvent?: (event: Record<string, unknown>) => void;
}): Promise<AudioProcessResult> {
  if (input.signal?.aborted) throw new AudioStudioCancelledError();
  const child = spawn(input.file, [...input.args], {
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
    env: input.env as NodeJS.ProcessEnv,
    ...(input.cwd ? { cwd: input.cwd } : {}),
  });
  let stdout = "";
  let pending = "";
  let stderr = "";
  const events: Array<Record<string, unknown>> = [];
  let cancelled = false;
  let timedOut = false;
  const killGroup = (signal: NodeJS.Signals) => {
    if (child.pid === undefined) return;
    try {
      process.kill(-child.pid, signal);
    } catch {
      // already gone
    }
  };
  const stop = () => {
    killGroup("SIGTERM");
    setTimeout(() => killGroup("SIGKILL"), 3_000).unref();
  };
  const onAbort = () => {
    cancelled = true;
    stop();
  };
  input.signal?.addEventListener("abort", onAbort, { once: true });
  const timer = setTimeout(() => {
    timedOut = true;
    stop();
  }, input.timeoutMs ?? 30 * 60_000);
  child.stdout.on("data", (chunk: Buffer) => {
    const piece = chunk.toString("utf8");
    if (stdout.length < STDOUT_LIMIT) stdout += piece;
    pending += piece;
    let newline = pending.indexOf("\n");
    while (newline >= 0) {
      const line = pending.slice(0, newline).trim();
      pending = pending.slice(newline + 1);
      newline = pending.indexOf("\n");
      if (!line.startsWith("{")) continue;
      try {
        const event = JSON.parse(line) as Record<string, unknown>;
        if (typeof event.event === "string") {
          events.push(event);
          input.onEvent?.(event);
        }
      } catch {
        // not an event line
      }
    }
  });
  child.stderr.on("data", (chunk: Buffer) => {
    stderr = (stderr + chunk.toString("utf8")).slice(-6_000);
  });
  const code = await new Promise<number | null>((resolve, reject) => {
    child.once("error", (error) => reject(new Error(`Could not start ${input.file}: ${error.message}`)));
    child.once("close", (exit) => resolve(exit));
  }).finally(() => {
    clearTimeout(timer);
    input.signal?.removeEventListener("abort", onAbort);
    killGroup("SIGKILL");
  });
  if (cancelled) throw new AudioStudioCancelledError();
  if (timedOut) throw new Error(`${input.file} did not finish in time and was stopped.`);
  return { code, stdout, stderr, events };
}

/** The last lines of a process's stderr, for an error message. */
export function stderrTail(text: string, lines = 6): string {
  return text.trim().split("\n").slice(-lines).join("\n");
}

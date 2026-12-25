// Runs one clip (or window) of a local video-model command route (specs/movie-projects.md, "Command
// routes"): argument array, own process group, the route's environment only, timeout and cancel stop
// the group. Reads the tool's optional progress and memory lines from stderr
// (specs/video-long-windows.md, "Tool protocol").
import { spawn } from "node:child_process";
import { stat } from "node:fs/promises";
import { buildCommandArgs, type CommandRouteConfig, type CommandRouteRequest } from "@orvlet/shared/movie-command-routes";

const BASE_ENV = ["PATH", "HOME", "TMPDIR", "LANG", "LC_ALL", "USER"] as const;
const STDERR_TAIL = 4_000;

export class ToolRunError extends Error {
  constructor(
    readonly code: "cancelled" | "timeout" | "tool-failed" | "no-output",
    message: string,
  ) {
    super(message);
  }
}

export interface ToolStats {
  peakRssBytes?: number;
  peakMetalDriverBytes?: number;
}

export function toolEnvironment(route: CommandRouteConfig, source: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const name of BASE_ENV) if (source[name] !== undefined) env[name] = source[name];
  for (const name of route.passEnv) if (source[name] !== undefined) env[name] = source[name];
  return { ...env, ...route.env };
}

export async function runVideoTool(input: {
  route: CommandRouteConfig;
  request: CommandRouteRequest;
  env: NodeJS.ProcessEnv;
  cwd: string;
  signal?: AbortSignal;
  onProgress?: (step: number, steps: number) => void;
}): Promise<ToolStats> {
  const { route } = input;
  const stats: ToolStats = {};
  await new Promise<void>((resolve, reject) => {
    const child = spawn(route.executable, buildCommandArgs(route, input.request), {
      cwd: input.cwd,
      env: toolEnvironment(route, input.env),
      stdio: ["ignore", "ignore", "pipe"],
      detached: true,
    });
    let tail = "";
    let line = "";
    let reason: "cancel" | "timeout" | undefined;
    child.stderr.on("data", (chunk: Buffer) => {
      const text = chunk.toString("utf8");
      tail = (tail + text).slice(-STDERR_TAIL);
      line += text;
      const lines = line.split(/\r|\n/u);
      line = lines.pop() ?? "";
      for (const entry of lines) {
        const progress = /^ORVLET_PROGRESS (\d+) (\d+)$/u.exec(entry.trim());
        if (progress) input.onProgress?.(Number(progress[1]), Number(progress[2]));
        const reported = /^ORVLET_STATS (\{.*\})$/u.exec(entry.trim());
        if (reported) {
          try {
            const value = JSON.parse(reported[1]!) as Record<string, unknown>;
            if (typeof value.peakRssBytes === "number") stats.peakRssBytes = value.peakRssBytes;
            if (typeof value.peakMetalDriverBytes === "number") stats.peakMetalDriverBytes = value.peakMetalDriverBytes;
          } catch {
            // A malformed line is ignored; the clip itself decides success.
          }
        }
      }
    });
    const kill = (signal: NodeJS.Signals) => {
      try {
        if (child.pid) process.kill(-child.pid, signal);
      } catch {
        // the group is gone
      }
    };
    const stop = (why: "cancel" | "timeout") => {
      if (reason) return;
      reason = why;
      kill("SIGTERM");
      setTimeout(() => kill("SIGKILL"), 5_000).unref();
    };
    const timer = setTimeout(() => stop("timeout"), route.timeoutSeconds * 1_000);
    const onAbort = () => stop("cancel");
    if (input.signal?.aborted) onAbort();
    input.signal?.addEventListener("abort", onAbort, { once: true });
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(new ToolRunError("tool-failed", `${route.label} could not start: ${error.message}`));
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      input.signal?.removeEventListener("abort", onAbort);
      // A stopped tool's leftover children must not outlive the request.
      if (reason) kill("SIGKILL");
      if (reason === "cancel") reject(new ToolRunError("cancelled", "Cancelled; the window in progress was not kept."));
      else if (reason === "timeout") reject(new ToolRunError("timeout", `${route.label} did not finish within ${route.timeoutSeconds} s and was stopped.`));
      else if (code === 0) resolve();
      else {
        const last = tail.trim().split("\n").filter((entry) => !entry.startsWith("ORVLET_")).slice(-3).join(" ").slice(0, 600);
        reject(new ToolRunError("tool-failed", `${route.label} failed (${signal ?? `exit ${code}`})${last ? `: ${last}` : "."}`));
      }
    });
  });
  const written = await stat(input.request.outPath).catch(() => null);
  if (!written?.isFile() || written.size === 0) throw new ToolRunError("no-output", `${route.label} finished but wrote no video.`);
  return stats;
}

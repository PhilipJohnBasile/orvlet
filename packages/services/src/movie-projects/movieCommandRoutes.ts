// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Command routes (specs/movie-projects.md, "Command routes"): generator routes the user declares in
// `<data>/movie-routes/v1/routes.json`. Each runs one executable the user installed (a local video
// model tool, or a wrapper around a provider's own command line) with the shot's prompt, seed, size
// and image references, and expects one MP4. Orvlet ships no such tool, installs nothing, downloads
// nothing and holds no provider credentials.
import { spawn } from "node:child_process";
import { access, constants, mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildCommandArgs,
  commandRouteSchema,
  commandRoutesFileSchema,
  type CommandRouteConfig,
} from "@orvlet/shared/movie-command-routes";
import { MovieCancelledError } from "./movieMedia.js";

import type { MovieRoute } from "./movieRoutes.js";

export { buildCommandArgs, commandRouteSchema, commandRoutesFileSchema, type CommandRouteConfig };

const TERMINATE_GRACE_MS = 5_000;
const STDERR_TAIL_BYTES = 4_096;

const BASE_ENV = ["PATH", "HOME", "TMPDIR", "LANG", "LC_ALL", "USER"] as const;

function environmentFor(config: CommandRouteConfig, source: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const name of BASE_ENV) if (source[name] !== undefined) env[name] = source[name];
  for (const name of config.passEnv) if (source[name] !== undefined) env[name] = source[name];
  return { ...env, ...config.env };
}

export interface CommandRunOptions {
  env?: NodeJS.ProcessEnv;
}

export function createCommandRoute(config: CommandRouteConfig, options: CommandRunOptions = {}): MovieRoute {
  return {
    ...(config.window && config.traits.frameConditioning ? { window: { ...config.window } } : {}),
    info: {
      id: config.id,
      label: config.label,
      kind: config.kind,
      maxClipSeconds: config.maxClipSeconds,
      note:
        config.note ||
        `Runs ${config.executable}, a tool you configured outside Orvlet. Orvlet checks only that it wrote a playable video.`,
      traits: config.traits,
      configured: true,
      ...(config.model ? { model: config.model } : {}),
    },
    async available() {
      try {
        await access(config.executable, constants.X_OK);
        const info = await stat(config.executable);
        if (!info.isFile()) return { ok: false, reason: `${config.executable} is not a file.` };
        return { ok: true };
      } catch {
        return { ok: false, reason: `${config.executable} does not exist or is not executable.` };
      }
    },
    async generate(request) {
      if (request.signal?.aborted) throw new MovieCancelledError();
      const workDir = await mkdtemp(join(tmpdir(), "orvlet-movie-tool-"));
      try {
        await new Promise<void>((resolve, reject) => {
          const child = spawn(config.executable, buildCommandArgs(config, request), {
            cwd: workDir,
            env: environmentFor(config, options.env ?? process.env),
            stdio: ["ignore", "ignore", "pipe"],
            // Its own process group, so a Python wrapper and its children all stop together.
            detached: true,
          });
          let stderr = "";
          let line = "";
          let settled = false;
          let reason: "cancel" | "timeout" | undefined;
          child.stderr.on("data", (chunk: Buffer) => {
            const text = chunk.toString("utf8");
            stderr = (stderr + text).slice(-STDERR_TAIL_BYTES);
            // The optional progress protocol (specs/video-long-windows.md, "Tool protocol").
            line += text;
            const lines = line.split(/\r|\n/u);
            line = lines.pop() ?? "";
            for (const entry of lines) {
              const progress = /^ORVLET_PROGRESS (\d+) (\d+)$/u.exec(entry.trim());
              if (progress) request.onProgress?.(Number(progress[1]), Number(progress[2]));
            }
          });
          const stop = (why: "cancel" | "timeout") => {
            if (settled || reason) return;
            reason = why;
            signalGroup(child.pid, "SIGTERM");
            setTimeout(() => {
              if (!settled) signalGroup(child.pid, "SIGKILL");
            }, TERMINATE_GRACE_MS).unref();
          };
          const timer = setTimeout(() => stop("timeout"), config.timeoutSeconds * 1_000);
          const onAbort = () => stop("cancel");
          request.signal?.addEventListener("abort", onAbort, { once: true });
          const finish = (error?: Error) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            request.signal?.removeEventListener("abort", onAbort);
            // A stopped tool's leftover children must not outlive the request.
            if (reason) signalGroup(child.pid, "SIGKILL");
            if (error) reject(error);
            else resolve();
          };
          child.on("error", (error) => finish(new Error(`${config.label} could not start: ${error.message}`)));
          child.on("close", (code, signal) => {
            if (reason === "cancel") finish(new MovieCancelledError());
            else if (reason === "timeout") finish(new Error(`${config.label} did not finish within ${config.timeoutSeconds} s and was stopped.`));
            else if (code === 0) finish();
            else {
              const tail = stderr.trim().split("\n").filter((entry) => !entry.startsWith("ORVLET_")).slice(-4).join(" ").slice(0, 600);
              finish(new Error(`${config.label} failed (${signal ?? `exit ${code}`})${tail ? `: ${tail}` : "."}`));
            }
          });
        });
        const written = await stat(request.outPath).catch(() => null);
        if (!written?.isFile() || written.size === 0) throw new Error(`${config.label} finished but wrote no video to the requested file.`);
      } catch (error) {
        await rm(request.outPath, { force: true });
        throw error;
      } finally {
        await rm(workDir, { recursive: true, force: true });
      }
    },
  };
}

function signalGroup(pid: number | undefined, signal: NodeJS.Signals): void {
  if (!pid) return;
  try {
    process.kill(-pid, signal);
  } catch {
    // the group is already gone
  }
}

export interface LoadedCommandRoutes {
  routes: MovieRoute[];
  /** Why the file was not used; the file itself is never rewritten. */
  problem?: string;
}

/** Reads the user's route file on every call, so an edit applies without a restart. A missing file is not a problem. */
export async function loadCommandRoutes(file: string, options: CommandRunOptions = {}): Promise<LoadedCommandRoutes> {
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { routes: [] };
    return { routes: [], problem: `The movie route file could not be read: ${(error as Error).message}` };
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return { routes: [], problem: "The movie route file is not valid JSON, so no custom routes are offered." };
  }
  const parsed = commandRoutesFileSchema.safeParse(value);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    return {
      routes: [],
      problem: `The movie route file is invalid (${issue?.path.join(".") || "root"}: ${issue?.message ?? "unknown"}), so no custom routes are offered.`,
    };
  }
  return { routes: parsed.data.routes.map((route) => createCommandRoute(route, options)) };
}

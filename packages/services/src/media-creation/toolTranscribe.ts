// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Transcribe an audio file of the project with a local media tool route that supports the
// `transcribe` subcommand (specs/local-music-yue2.md, "Transcribe"). One run, no retry, no network.
import { execFile } from "node:child_process";
import { realpath, stat } from "node:fs/promises";
import { isAbsolute, relative, resolve } from "node:path";
import { loadMediaToolRoutes } from "@orvlet/shared/node/media-tools";
import { toolRouteId } from "@orvlet/shared/media-tool-routes";

export interface ToolTranscribeRequest {
  toolsPath: string;
  routeId: string;
  workspacePath: string;
  /** A path inside the project, relative or absolute. */
  audioPath: string;
  signal?: AbortSignal;
}
export type ToolTranscribeResult = { ok: true; routeId: string; text: string; seconds: number } | { ok: false; message: string };

const FORWARDED_FLAGS = ["--yue-dir", "--models-dir"] as const;
const MAX_AUDIO_BYTES = 200 * 1024 * 1024;

/** Lists the local music tool routes that take the `transcribe` subcommand (a route declares it with `transcribe` in its note). */
export async function listTranscribeRoutes(toolsPath: string): Promise<{ routeId: string; label: string }[]> {
  const { file } = await loadMediaToolRoutes(toolsPath);
  return file.routes
    .filter((route) => route.on === "local" && route.modalities.music && /\btranscribe\b/iu.test(route.note))
    .map((route) => ({ routeId: toolRouteId(route), label: route.label }));
}

export async function transcribeWithToolRoute(request: ToolTranscribeRequest): Promise<ToolTranscribeResult> {
  const { file } = await loadMediaToolRoutes(request.toolsPath);
  const route = file.routes.find((candidate) => toolRouteId(candidate) === request.routeId);
  if (!route || route.on !== "local" || !route.modalities.music || !/\btranscribe\b/iu.test(route.note)) {
    return { ok: false, message: "That route does not offer transcription." };
  }
  let audio: string;
  try {
    const root = await realpath(request.workspacePath);
    audio = await realpath(resolve(root, request.audioPath));
    const inside = relative(root, audio);
    if (inside.startsWith("..") || isAbsolute(inside)) return { ok: false, message: "The audio file resolves outside the project; it was refused." };
    const info = await stat(audio);
    if (!info.isFile()) return { ok: false, message: `${request.audioPath} is not a file.` };
    if (info.size > MAX_AUDIO_BYTES) return { ok: false, message: "The audio file is larger than 200 MB." };
  } catch {
    return { ok: false, message: `${request.audioPath} was not found in the project.` };
  }
  const forwarded: string[] = [];
  for (const flag of FORWARDED_FLAGS) {
    const at = route.command.indexOf(flag);
    if (at < 0 || route.command[at + 1] === undefined) return { ok: false, message: `The route command has no ${flag}.` };
    forwarded.push(flag, route.command[at + 1] as string);
  }
  // The interpreter and the script come first: everything before the first long option of the route command.
  const firstFlag = route.command.findIndex((part, index) => index > 0 && part.startsWith("--"));
  const prefix = route.command.slice(1, firstFlag < 0 ? undefined : firstFlag);
  const env: NodeJS.ProcessEnv = { ...route.env, HF_HUB_OFFLINE: "1" };
  for (const name of route.passEnv) if (process.env[name] !== undefined) env[name] = process.env[name];
  const started = Date.now();
  return await new Promise((done) => {
    execFile(
      route.command[0] as string,
      [...prefix, "transcribe", ...forwarded, audio],
      { env, timeout: route.timeoutMinutes * 60_000, maxBuffer: 8 * 1024 * 1024, ...(request.signal ? { signal: request.signal } : {}) },
      (error, stdout, stderr) => {
        if (error) done({ ok: false, message: `Transcription failed: ${(stderr || error.message).slice(-400)}` });
        else if (stdout.trim().length === 0) done({ ok: false, message: "The tool returned no transcript." });
        else done({ ok: true, routeId: request.routeId, text: stdout.trim(), seconds: (Date.now() - started) / 1000 });
      },
    );
  });
}

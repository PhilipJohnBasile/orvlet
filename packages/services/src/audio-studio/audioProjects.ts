// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Audio projects in the audio studio (specs/audio-studio.md, "Audio projects"; row 1568). The
// project directory, its immutable sources, reversible edit lists, history and separation jobs
// are owned by `orvlet audio` (specs/audio-editing-and-separation.md); the Host runs that command
// (the same agent CLI it already starts) for every action and reads its JSON, so there is one
// implementation of the project rules. Projects live in `<workspace>/audio-studio/edits/<id>/`.
import { randomUUID } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { AudioEditOperationInput, AudioProjectDetail, AudioRoutesConfig, AudioSourceView, AudioStudioRoute } from "@orvlet/shared/audio-studio";
import { runAudioProcess, stderrTail } from "./audioProcess.js";

const PROJECT_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u;

/** How to start the Orvlet CLI on this Host (`node orvlet.cjs` or the packaged runtime). */
export interface OrvletCliProgram {
  file: string;
  args: string[];
  env: Record<string, string>;
}

export interface AudioProjectHostContext {
  cli: () => OrvletCliProgram | null;
  routes: () => Promise<{ config: AudioRoutesConfig; routes: AudioStudioRoute[] }>;
  helperEnv: () => Record<string, string | undefined>;
}

const MODEL_FOR_ROUTE: Record<string, keyof AudioRoutesConfig["models"]> = {
  "mlx-mel-roformer": "melRoformer",
  "torch-htdemucs": "htdemucs",
  "mlx-sam-audio": "samAudio",
  "mlx-deepfilternet": "deepFilterNet",
};

function summarize(operation: Record<string, unknown>): string {
  const kind = String(operation.kind);
  const at = (value: unknown) => `${Number(value).toFixed(2)} s`;
  if (kind === "cut" || kind === "silence") return `${kind} ${at(operation.start)}-${at(operation.end)}`;
  if (kind === "gain") return `gain ${String(operation.db)} dB ${at(operation.start)}-${at(operation.end)}`;
  return `${kind} at ${at(operation.start)} for ${at(operation.duration)}`;
}

export class AudioProjectHost {
  constructor(private readonly ctx: AudioProjectHostContext) {}

  private dir(root: string, projectId: string): string {
    if (!PROJECT_ID.test(projectId)) throw new Error("That audio project id is not valid.");
    return join(root, "audio-studio", "edits", projectId);
  }

  /** Runs `orvlet audio <args>`; a non-zero exit becomes an error with the command's own message. */
  private async audio(args: string[], signal?: AbortSignal): Promise<{ stdout: string; events: Array<Record<string, unknown>> }> {
    const program = this.ctx.cli();
    if (!program) throw new Error("The Orvlet command line is not available on this Host, so audio projects cannot run.");
    const run = await runAudioProcess({
      file: program.file,
      args: [...program.args, "audio", ...args],
      env: { ...this.ctx.helperEnv(), ...program.env },
      ...(signal ? { signal } : {}),
      timeoutMs: 40 * 60_000,
    });
    if (run.code !== 0) {
      const message = stderrTail(run.stderr.split("\n\nUsage:")[0] ?? run.stderr, 8) || `orvlet audio ${args[0]} exited with code ${String(run.code)}.`;
      throw new Error(message);
    }
    return { stdout: run.stdout, events: run.events };
  }

  async list(root: string): Promise<Array<{ id: string; name: string; sources: number }>> {
    const base = join(root, "audio-studio", "edits");
    const names = (await readdir(base).catch(() => [] as string[])).filter((name) => PROJECT_ID.test(name)).sort();
    const out: Array<{ id: string; name: string; sources: number }> = [];
    for (const name of names) {
      try {
        const project = JSON.parse(await readFile(join(base, name, "project.json"), "utf8")) as { name?: string; sources?: unknown[] };
        out.push({ id: name, name: String(project.name ?? name), sources: Array.isArray(project.sources) ? project.sources.length : 0 });
      } catch {
        out.push({ id: name, name: `${name} (unreadable)`, sources: 0 });
      }
    }
    return out;
  }

  async create(root: string, name: string): Promise<AudioProjectDetail> {
    const id = `audio-${randomUUID().slice(0, 8)}`;
    await this.audio(["init", this.dir(root, id), "--name", name]);
    return this.detail(root, id);
  }

  async detail(root: string, projectId: string, lastResult?: AudioProjectDetail["lastResult"]): Promise<AudioProjectDetail> {
    const dir = this.dir(root, projectId);
    const listed = await this.audio(["list", dir, "--json"]);
    const project = JSON.parse(listed.stdout.trim().split("\n").at(-1) ?? "{}") as {
      name: string;
      sources: Array<Record<string, any>>;
      edits: Record<string, Array<{ id: string; state: "active" | "undone"; operation: Record<string, unknown> }>>;
      jobs: AudioProjectDetail["jobs"];
    };
    const history = (await this.audio(["history", dir, "--json"])).stdout
      .split("\n")
      .filter((line) => line.startsWith("{"))
      .map((line) => JSON.parse(line) as AudioProjectDetail["history"][number]);
    const renders = await readdir(join(dir, "renders")).catch(() => [] as string[]);
    const sources: AudioSourceView[] = project.sources.map((source) => ({
      id: String(source.id),
      label: String(source.label),
      file: String(source.file),
      sha256: String(source.sha256),
      sampleRate: Number(source.sampleRate),
      channels: Number(source.channels),
      durationSeconds: Number(source.durationSeconds),
      license: String(source.license?.name ?? ""),
      origin: source.origin,
      edits: (project.edits[String(source.id)] ?? []).map((entry) => ({ id: entry.id, state: entry.state, type: String(entry.operation.kind), summary: summarize(entry.operation) })),
    }));
    const { routes } = await this.ctx.routes();
    return {
      kind: "audio",
      project: { id: projectId, name: project.name, dir },
      sources,
      jobs: project.jobs,
      renders: renders.filter((name) => name.endsWith(".wav")).sort().map((file) => ({ file: `renders/${file}` })),
      history: history.slice(-40),
      routes: routes.filter((route) => route.area === "separation" || route.area === "restoration"),
      ...(lastResult ? { lastResult } : {}),
    };
  }

  async import(root: string, projectId: string, filePath: string, licenseName: string): Promise<AudioProjectDetail> {
    const out = await this.audio(["import", this.dir(root, projectId), filePath, "--license-name", licenseName]);
    return this.detail(root, projectId, { kind: "import", message: out.stdout.trim().split("\n").at(-1) ?? "Imported." });
  }

  async edit(root: string, projectId: string, sourceId: string, operation: AudioEditOperationInput): Promise<AudioProjectDetail> {
    const args = ["edit", this.dir(root, projectId), operation.type, "--source", sourceId];
    // `--name=value`: a negative number (a -6 dB gain) after a separate flag reads as another option.
    if (operation.start !== undefined) args.push(`--start=${String(operation.start)}`);
    if (operation.end !== undefined) args.push(`--end=${String(operation.end)}`);
    if (operation.duration !== undefined) args.push(`--duration=${String(operation.duration)}`);
    if (operation.db !== undefined) args.push(`--db=${String(operation.db)}`);
    if (operation.curve !== undefined) args.push(`--curve=${operation.curve}`);
    const out = await this.audio(args);
    return this.detail(root, projectId, { kind: "edit", message: out.stdout.trim().split("\n").at(-1) ?? "Edited." });
  }

  async undoRedo(root: string, projectId: string, sourceId: string, direction: "undo" | "redo"): Promise<AudioProjectDetail> {
    const out = await this.audio([direction, this.dir(root, projectId), "--source", sourceId]);
    return this.detail(root, projectId, { kind: "edit", message: out.stdout.trim().split("\n").at(-1) ?? "" });
  }

  async render(root: string, projectId: string, sourceId: string, bitDepth: string, clipPolicy: string): Promise<AudioProjectDetail> {
    const name = `${sourceId}-${new Date().toISOString().replace(/[:.]/gu, "-")}.wav`;
    const out = await this.audio(["render", this.dir(root, projectId), "--source", sourceId, "--out", name, "--bit-depth", bitDepth, "--clip-policy", clipPolicy]);
    return this.detail(root, projectId, { kind: "render", message: out.stdout.trim().split("\n").at(-1) ?? "Rendered." });
  }

  async separate(
    root: string,
    request: { projectId: string; sourceId: string; routeId: string; stem?: string; query?: string },
    signal: AbortSignal,
  ): Promise<AudioProjectDetail> {
    const { config, routes } = await this.ctx.routes();
    const route = routes.find((candidate) => candidate.id === request.routeId);
    const modelKey = MODEL_FOR_ROUTE[request.routeId];
    if (!route || !modelKey) throw new Error(`Unknown route ${request.routeId}.`);
    if (!route.available || !config.python) throw new Error(route.reason ?? `${route.label} is not configured.`);
    const modelDir = config.models[modelKey] as string;
    const command = request.routeId === "mlx-deepfilternet" ? "denoise" : "separate";
    const args = [command, this.dir(root, request.projectId), "--source", request.sourceId, "--route", request.routeId, "--model-dir", modelDir, "--python", config.python, "--json"];
    if (request.query !== undefined) args.push("--query", request.query);
    if (request.stem !== undefined) args.push("--stem", request.stem);
    const out = await this.audio(args, signal);
    const lines = out.stdout.trim().split("\n");
    const reportLine = [...lines].reverse().find((line) => line.startsWith("{"));
    const report = reportLine ? (JSON.parse(reportLine) as Record<string, unknown>) : undefined;
    const completed = lines.find((line) => line.startsWith("Job ")) ?? "Separated.";
    return this.detail(root, request.projectId, { kind: "separate", message: completed, ...(report ? { report } : {}) });
  }
}

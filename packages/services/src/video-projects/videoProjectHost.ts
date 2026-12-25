// The Local Host's video project service (specs/video-creation.md, "Desktop"): every call runs the
// `orvlet video` command the Host's agent CLI provides, with an argument array, inside the project.
// The command owns the project file and its lock; this service keeps only running render jobs.
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { realpath } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { isRemoteWorkspaceIdentity, mediaWorkspaceRefSchema } from "@orvlet/shared";
import { resolveOrvletCliProgram } from "../orvlet-agent/orvletAgentProcessManager.js";
import type {
  IVideoProjectService,
  VideoCommandResult,
  VideoProjectChange,
  VideoProjectTarget,
  VideoRenderJob,
} from "./videoProjects.js";

const CALL_TIMEOUT_MS = 120_000;
const HDR_EXPORT_TIMEOUT_MS = 30 * 60_000;
const RENDER_TIMEOUT_MS = 2 * 60 * 60_000;
const OUTPUT_CAP = 4 * 1024 * 1024;

export interface VideoProjectHostOptions {
  /** `<data>/movie-routes/v1/routes.json`: the local video models the user declared. */
  routesFile: () => string;
  /** The Orvlet CLI program (default: the agent CLI this Host runs). */
  program?: (workspace: { workspacePath: string; workspaceIdentity?: string }) => { file: string; args: string[]; env: Record<string, string> } | null;
  /**
   * True on a Host that runs next to a remote workspace (`desktop-attached-remote`): it owns the
   * files behind remote identities. The window's local Host leaves this false and refuses them.
   */
  ownsRemoteWorkspaces?: boolean;
}

export type VideoProjectHost = IVideoProjectService & { disposeAll(): void };

function isInside(root: string, path: string): boolean {
  const inside = relative(root, path);
  return inside === "" || (!inside.startsWith(`..${sep}`) && inside !== ".." && !isAbsolute(inside));
}

function relativePath(value: unknown, what: string): string {
  if (typeof value !== "string" || !value.trim() || isAbsolute(value) || value.split(/[\\/]/u).includes("..")) {
    throw new Error(`Give the ${what} as a path inside the project.`);
  }
  return value.trim();
}

/** Resolves a path inside the project; a missing leaf is allowed when its parent is inside. */
async function inside(root: string, path: string, what: string): Promise<string> {
  const target = resolve(root, relativePath(path, what));
  // The nearest existing ancestor decides (after symlinks); the rest of the path is new.
  let existing = target;
  let rest = "";
  for (;;) {
    try {
      const real = resolve(await realpath(existing), rest);
      if (!isInside(root, real)) throw new Error(`The ${what} ${path} resolves outside the project.`);
      return real;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      const parent = dirname(existing);
      if (parent === existing) throw new Error(`The ${what} ${path} cannot be resolved.`);
      rest = rest ? `${existing.slice(parent.length + 1)}/${rest}` : existing.slice(parent.length + 1);
      existing = parent;
    }
  }
}

const text = (value: unknown, what: string, max = 4000): string => {
  if (typeof value !== "string" || value.length > max) throw new Error(`${what} must be text of at most ${max} characters.`);
  return value;
};
const num = (value: unknown, what: string): string => {
  if (typeof value !== "number" || !Number.isFinite(value)) throw new Error(`${what} must be a number.`);
  return String(value);
};
const id = (value: unknown, what: string): string => {
  if (typeof value !== "string" || !/^[A-Za-z0-9._-]{1,120}$/u.test(value)) throw new Error(`${what} is not a valid id.`);
  return value;
};

function changeArgs(change: VideoProjectChange, dir: string, file?: string): string[] {
  switch (change.kind) {
    case "init":
      return ["init", dir, `--title=${text(change.title, "The title", 200)}`, "--fps", num(change.fps, "The frame rate"), `--size=${text(change.size, "The size", 20)}`, ...(change.provider ? ["--provider", id(change.provider, "The provider")] : [])];
    case "shot-add":
      return ["shot", "add", dir, `--color=${text(change.color, "The colour", 7)}`, "--seconds", num(change.seconds, "The length"), ...(change.prompt !== undefined ? [`--prompt=${text(change.prompt, "The prompt")}`] : []), ...(change.references?.length ? [`--ref=${change.references.map((ref) => id(ref, "A reference")).join(",")}`] : [])];
    case "shot-set":
      return ["shot", "set", dir, id(change.id, "The shot"), ...(change.color !== undefined ? [`--color=${text(change.color, "The colour", 7)}`] : []), ...(change.seconds !== undefined ? ["--seconds", num(change.seconds, "The length")] : []), ...(change.prompt !== undefined ? [`--prompt=${text(change.prompt, "The prompt")}`] : []), ...(change.references !== undefined ? [`--ref=${change.references.map((ref) => id(ref, "A reference")).join(",")}`] : [])];
    case "shot-remove":
      return ["shot", "remove", dir, id(change.id, "The shot")];
    case "shot-move":
      return ["shot", "move", dir, id(change.id, "The shot"), "--to", num(change.to, "The position")];
    case "cue-add":
      return ["cue", "add", dir, "--shot", id(change.shotId, "The shot"), "--at", num(change.at, "The start"), "--seconds", num(change.seconds, "The length"), "--hz", num(change.hz, "The pitch"), ...(change.gain !== undefined ? ["--gain", num(change.gain, "The gain")] : []), ...(change.label ? [`--label=${text(change.label, "The label", 120)}`] : [])];
    case "cue-remove":
      return ["cue", "remove", dir, id(change.id, "The cue")];
    case "reference-add":
      return ["ref", "add", dir, "--file", file!, `--label=${text(change.label, "The label", 120)}`, `--license=${text(change.license, "The licence", 500)}`, `--providers=${change.providers.map((provider) => id(provider, "A provider")).join(",")}`, "--kind", id(change.referenceKind, "The kind"), ...(change.allowShared ? ["--allow-shared"] : []), ...(change.allowRemix ? ["--allow-remix"] : [])];
    case "reference-revoke":
      return ["ref", "revoke", dir, id(change.id, "The reference")];
    case "provider":
      return ["provider", "set", dir, id(change.providerId, "The provider")];
    case "visibility":
      if (change.visibility !== "private" && change.visibility !== "shared") throw new Error("Visibility is private or shared.");
      return ["visibility", dir, change.visibility];
    case "restore":
      return ["restore", dir, id(change.revisionId, "The revision")];
    default:
      throw new Error("Unknown change.");
  }
}

function toResult(code: number | null, stdout: string, stderr: string, acceptJsonOnFailure = false): VideoCommandResult {
  let data: unknown;
  try {
    data = JSON.parse(stdout);
  } catch {
    data = undefined;
  }
  if (data && typeof data === "object" && (data as { ok?: unknown }).ok === false) {
    const failure = data as { code?: unknown; message?: unknown };
    return { ok: false, code: String(failure.code ?? "failed"), message: String(failure.message ?? stderr.trim()) };
  }
  if (code === 0 || (acceptJsonOnFailure && data !== undefined)) return { ok: true, message: stdout.trim().slice(0, 4000), ...(data !== undefined ? { data } : {}) };
  const text = stderr.trim() || stdout.trim();
  // A crash prints its error first and a stack after it; keep the error line, not only the stack's tail.
  const errorLine = text.split("\n").find((line) => /^\w*Error\b|^Error \[/u.test(line.trim()));
  const tail = [errorLine?.trim(), ...text.split("\n").slice(-3)].filter(Boolean).join(" ").slice(0, 2000);
  const match = /^([a-z][a-z0-9-]+): (.*)$/su.exec(tail);
  return { ok: false, code: match?.[1] ?? "failed", message: match?.[2] ?? (tail || `orvlet video exited ${code}.`) };
}

export function createVideoProjectHost(options: VideoProjectHostOptions): VideoProjectHost {
  const program = options.program ?? resolveOrvletCliProgram;
  const jobs = new Map<string, { key: string; dir: string; view: VideoRenderJob; stop: () => void; done: Promise<void> }>();

  async function admit(target: VideoProjectTarget): Promise<{ root: string; dir: string; key: string; workspace: { workspacePath: string; workspaceIdentity?: string } }> {
    const workspace = mediaWorkspaceRefSchema.parse(target.workspace);
    const identity = workspace.workspaceIdentity?.trim();
    if (identity && !options.ownsRemoteWorkspaces && isRemoteWorkspaceIdentity(identity)) throw new Error("This project is on a remote host; its own Host edits its video projects.");
    const root = await realpath(workspace.workspacePath);
    return { root, dir: await inside(root, target.projectDir, "project folder"), key: `${identity || workspace.workspacePath}\0${target.projectDir}`, workspace: { workspacePath: workspace.workspacePath, ...(identity ? { workspaceIdentity: identity } : {}) } };
  }

  function runCli(
    root: string,
    workspace: { workspacePath: string; workspaceIdentity?: string },
    args: string[],
    callOptions: { timeoutMs: number; onStderrLine?: (line: string) => void; register?: (stop: () => void) => void },
  ): Promise<{ code: number | null; stdout: string; stderr: string }> {
    const cli = program(workspace);
    if (!cli) return Promise.resolve({ code: null, stdout: "", stderr: "unavailable: The Orvlet command line is not available on this host." });
    return new Promise((resolveRun) => {
      // The Host's own NODE_OPTIONS (for example `--import tsx`, resolved against the Host's folder) must
      // not reach the command, which runs in the project folder; the program's own env still applies.
      const { NODE_OPTIONS: _hostNodeOptions, ...hostEnv } = process.env;
      const child = spawn(cli.file, [...cli.args, "video", ...args], { cwd: root, env: { ...hostEnv, ...cli.env }, stdio: ["ignore", "pipe", "pipe"], shell: false });
      let stdout = "";
      let stderr = "";
      let pendingLine = "";
      child.stdout.on("data", (chunk: Buffer) => {
        if (stdout.length < OUTPUT_CAP) stdout += chunk.toString("utf8");
      });
      child.stderr.on("data", (chunk: Buffer) => {
        const value = chunk.toString("utf8");
        if (stderr.length < OUTPUT_CAP) stderr += value;
        pendingLine += value;
        const lines = pendingLine.split("\n");
        pendingLine = lines.pop() ?? "";
        for (const line of lines) if (line.trim()) callOptions.onStderrLine?.(line.trim());
      });
      // SIGTERM lets the command stop its renderer or video tool and remove partial files.
      const stop = () => child.kill("SIGTERM");
      callOptions.register?.(stop);
      const timer = setTimeout(stop, callOptions.timeoutMs);
      child.on("error", (error) => {
        clearTimeout(timer);
        resolveRun({ code: null, stdout, stderr: `unavailable: ${error.message}` });
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        resolveRun({ code, stdout, stderr });
      });
    });
  }

  const call = async (target: VideoProjectTarget, build: (dir: string, root: string) => Promise<string[]> | string[], acceptJsonOnFailure = false) => {
    const { root, dir, workspace } = await admit(target);
    const run = await runCli(root, workspace, await build(dir, root), { timeoutMs: CALL_TIMEOUT_MS });
    return toResult(run.code, run.stdout, run.stderr, acceptJsonOnFailure);
  };

  return {
    show: (request) => call(request, (dir) => ["show", dir, "--routes", options.routesFile(), "--json"]),
    history: (request) => call(request, (dir) => ["history", dir, "--json"]),
    change: (request) =>
      call(request, async (dir, root) => {
        const change = request.change;
        const file = change?.kind === "reference-add" ? await inside(root, change.file, "reference file") : undefined;
        return changeArgs(change, dir, file);
      }),
    async startRender(request) {
      const { root, dir, key, workspace } = await admit(request);
      for (const job of jobs.values()) {
        if (job.key === key && job.view.state === "running") throw new Error("This project is already rendering.");
      }
      const jobId = randomUUID();
      const progress: string[] = [];
      let canceled = false;
      const record = { key, dir, view: { jobId, state: "running", progress } as VideoRenderJob, stop: () => {}, done: Promise.resolve() };
      jobs.set(jobId, record);
      record.done = runCli(root, workspace, ["render", dir, "--routes", options.routesFile(), "--json"], {
        timeoutMs: RENDER_TIMEOUT_MS,
        onStderrLine: (line) => progress.push(line.slice(0, 400)),
        register: (stop) => {
          record.stop = () => {
            canceled = true;
            stop();
          };
        },
      }).then((run) => {
        const result = toResult(run.code, run.stdout, run.stderr);
        record.view = result.ok
          ? { jobId, state: "succeeded", progress, result: result.data ?? result.message }
          : { jobId, state: canceled ? "canceled" : "failed", progress, code: result.code, message: result.message };
      });
      return record.view;
    },
    async renderStatus(request) {
      const { key } = await admit(request);
      const job = jobs.get(request.jobId);
      return job && job.key === key ? job.view : null;
    },
    async cancelRender(request) {
      const { key } = await admit(request);
      const job = jobs.get(request.jobId);
      if (!job || job.key !== key) return null;
      if (job.view.state === "running") {
        job.stop();
        await job.done;
      }
      return job.view;
    },
    exportDraft: async (request) => {
      if (request.hdr !== undefined && request.hdr !== "exr" && request.hdr !== "hlg") throw new Error("hdr must be exr or hlg.");
      const { root, dir, workspace } = await admit(request);
      const args = ["export", dir, "--out", await inside(root, request.out, "export file"), "--json", ...(request.hdr ? ["--hdr", request.hdr] : [])];
      const run = await runCli(root, workspace, args, { timeoutMs: request.hdr ? HDR_EXPORT_TIMEOUT_MS : CALL_TIMEOUT_MS });
      return toResult(run.code, run.stdout, run.stderr);
    },
    verify: (request) => call(request, (dir) => ["verify", dir, "--json"], true),
    disposeAll() {
      for (const job of jobs.values()) if (job.view.state === "running") job.stop();
    },
  };
}

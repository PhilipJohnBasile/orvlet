// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// One run of a local media tool (specs/media-tool-routes.md, "Local tool routes"): a private job
// folder with request.json and the inputs, the program in its own process group with a reduced
// environment, a time limit and cancellation, then the checked outputs and report.json.
import { spawn } from "node:child_process";
import { lstat, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  MEDIA_TOOL_CONTRACT,
  MEDIA_TOOL_MAX_OUTPUTS,
  MEDIA_TOOL_MAX_REPORT_BYTES,
  type LocalToolRouteConfig,
  type MediaToolRequest,
} from "../../media-tool-routes.js";
import {
  MediaToolCancelledError,
  MediaToolError,
  checkToolOutputs,
  inputFileName,
  parseToolReport,
  type MediaToolRunResult,
} from "./outputs.js";

const BASE_ENV = ["PATH", "HOME", "TMPDIR", "LANG", "LC_ALL", "USER"] as const;
const TERMINATE_GRACE_MS = 5_000;
const STDERR_TAIL_BYTES = 4_096;

export interface LocalToolRunInput {
  route: LocalToolRouteConfig;
  request: Omit<MediaToolRequest, "contract" | "inputs">;
  inputs: readonly { name: string; bytes: Uint8Array }[];
  signal: AbortSignal;
  /** Where `passEnv` values come from (Orvlet's own environment by default). */
  env?: NodeJS.ProcessEnv;
  /** Parent of the private job folder (the system temporary folder by default). */
  workRoot?: string;
}

function environmentFor(route: LocalToolRouteConfig, source: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const name of BASE_ENV) if (source[name] !== undefined) env[name] = source[name];
  for (const name of route.passEnv) if (source[name] !== undefined) env[name] = source[name];
  return { ...env, ...route.env };
}

function signalGroup(pid: number | undefined, signal: NodeJS.Signals): void {
  if (!pid) return;
  try {
    process.kill(-pid, signal);
  } catch {
    // the group is already gone
  }
}

export async function runLocalMediaTool(input: LocalToolRunInput): Promise<MediaToolRunResult> {
  const { route } = input;
  if (input.signal.aborted) throw new MediaToolCancelledError();
  const jobDir = await mkdtemp(join(input.workRoot ?? tmpdir(), "orvlet-media-tool-"));
  try {
    await mkdir(join(jobDir, "inputs"), { mode: 0o700 });
    await mkdir(join(jobDir, "out"), { mode: 0o700 });
    const inputs: string[] = [];
    for (const [index, asset] of input.inputs.entries()) {
      const name = `inputs/${inputFileName(index, asset.name)}`;
      await writeFile(join(jobDir, name), asset.bytes, { mode: 0o600 });
      inputs.push(name);
    }
    const request: MediaToolRequest = { contract: MEDIA_TOOL_CONTRACT, ...input.request, inputs };
    await writeFile(join(jobDir, "request.json"), `${JSON.stringify(request, null, 2)}\n`, { mode: 0o600 });
    const [program, ...args] = route.command;
    await new Promise<void>((resolve, reject) => {
      const child = spawn(program!, [...args, jobDir], {
        cwd: jobDir,
        env: environmentFor(route, input.env ?? process.env),
        stdio: ["ignore", "ignore", "pipe"],
        detached: true,
      });
      let stderr = "";
      let settled = false;
      let reason: "cancel" | "timeout" | undefined;
      child.stderr.on("data", (chunk: Buffer) => {
        stderr = (stderr + chunk.toString("utf8")).slice(-STDERR_TAIL_BYTES);
      });
      const stop = (why: "cancel" | "timeout") => {
        if (settled || reason) return;
        reason = why;
        signalGroup(child.pid, "SIGTERM");
        setTimeout(() => {
          if (!settled) signalGroup(child.pid, "SIGKILL");
        }, TERMINATE_GRACE_MS).unref();
      };
      const timer = setTimeout(() => stop("timeout"), route.timeoutMinutes * 60_000);
      const onAbort = () => stop("cancel");
      input.signal.addEventListener("abort", onAbort, { once: true });
      const finish = (error?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        input.signal.removeEventListener("abort", onAbort);
        if (reason) signalGroup(child.pid, "SIGKILL");
        if (error) reject(error);
        else resolve();
      };
      child.on("error", (error) => finish(new MediaToolError(`${route.label} could not start: ${error.message}`)));
      child.on("close", (code, signal) => {
        if (reason === "cancel") finish(new MediaToolCancelledError());
        else if (reason === "timeout") finish(new MediaToolError(`${route.label} did not finish within ${route.timeoutMinutes} min and was stopped.`));
        else if (code === 0) finish();
        else {
          const tail = stderr.trim().split("\n").slice(-4).join(" ").slice(0, 600);
          finish(new MediaToolError(`${route.label} failed (${signal ?? `exit ${code}`})${tail ? `: ${tail}` : "."}`));
        }
      });
    });
    const outDir = join(jobDir, "out");
    const entries: { name: string; bytes: number }[] = [];
    for (const name of await readdir(outDir)) {
      const info = await lstat(join(outDir, name));
      if (!info.isFile()) throw new MediaToolError(`The tool left ${name} in out/, which is not a regular file.`);
      entries.push({ name, bytes: info.size });
    }
    const modality = input.request.modality;
    const capability = route.modalities[modality];
    const checked = checkToolOutputs(entries, modality, capability?.maxCount ?? MEDIA_TOOL_MAX_OUTPUTS);
    const outputs = [];
    for (const entry of checked) {
      outputs.push({ fileName: entry.name, mime: entry.mime, bytes: new Uint8Array(await readFile(join(outDir, entry.name))) });
    }
    let reportText: string | undefined;
    const reportInfo = await lstat(join(jobDir, "report.json")).catch(() => null);
    if (reportInfo?.isFile() && reportInfo.size <= MEDIA_TOOL_MAX_REPORT_BYTES) reportText = await readFile(join(jobDir, "report.json"), "utf8");
    const report = parseToolReport(reportText);
    return { outputs, ...(report ? { report } : {}) };
  } finally {
    await rm(jobDir, { recursive: true, force: true });
  }
}

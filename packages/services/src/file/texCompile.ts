// Live TeX compile of a standalone `.tex` draft (specs/file-editor.md, "Live TeX preview", row 1792).
// The Host that owns the workspace finds a locally installed TeX engine, compiles the editor's draft
// in a private temporary folder (the file's own folder is read through TEXINPUTS, never written) and
// returns the PDF. A newer compile of the same file stops the older one. Nothing is downloaded: the
// engines run with shell escape off, and tectonic only from its local cache.
import { spawn, type ChildProcess } from "node:child_process";
import { access, constants, mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, delimiter, dirname, join } from "node:path";
import {
  TEX_COMPILE_MAX_PDF_BYTES,
  TEX_COMPILE_TIMEOUT_MS,
  TEX_ENGINE_NAMES,
  isTexFileName,
  parseTexDiagnostics,
  texCompileRequestSchema,
  texLogTail,
  type TexCompileRequest,
  type TexCompileResult,
  type TexEngineName,
} from "@orvlet/shared";
import {
  attachParentDeathWatchdog,
  withParentDeathWatchdogStdio,
  wrapWithParentDeathWatchdog,
} from "@orvlet/shared/parent-death-watchdog";
import { terminateProcessTree } from "#src/process/processTreeTerminator.js";
import type { WorkspaceTextFileEditor } from "./workspaceTextFileEdit.js";

/** Where GUI-launched apps do not look by default but TeX distributions install. */
const EXTRA_ENGINE_DIRS = ["/Library/TeX/texbin", "/opt/homebrew/bin", "/usr/local/bin", "/usr/local/texlive/current/bin/universal-darwin"];
const LOG_LIMIT_BYTES = 4 * 1024 * 1024;
const MAX_RERUNS = 2;

export interface TexEngine {
  name: TexEngineName;
  path: string;
}

async function isExecutableFile(path: string): Promise<boolean> {
  try {
    const info = await stat(path);
    if (!info.isFile()) return false;
    await access(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** The first installed engine in the fixed preference order, or null. */
export async function findTexEngine(
  env: NodeJS.ProcessEnv = process.env,
  isExecutable: (path: string) => Promise<boolean> = isExecutableFile,
): Promise<TexEngine | null> {
  const dirs = [...(env.PATH ?? "").split(delimiter).filter((dir) => dir.startsWith("/")), ...EXTRA_ENGINE_DIRS];
  for (const name of TEX_ENGINE_NAMES) {
    for (const dir of dirs) {
      const path = join(dir, name);
      if (await isExecutable(path)) return { name, path };
    }
  }
  return null;
}

export interface TexCommand {
  file: string;
  args: string[];
  env: Record<string, string>;
}

/** The command for one pass. Pure, so the exact arguments are tested without an engine. */
export function texEngineCommand(
  engine: TexEngine,
  input: { texFile: string; outDir: string; jobName: string; sourceDir: string },
): TexCommand {
  // A trailing separator keeps the engine's own search path after the file's folder.
  const searchEnv = {
    TEXINPUTS: `${input.sourceDir}${delimiter}`,
    BIBINPUTS: `${input.sourceDir}${delimiter}`,
    BSTINPUTS: `${input.sourceDir}${delimiter}`,
  };
  switch (engine.name) {
    case "tectonic":
      return {
        file: engine.path,
        args: [
          "-X",
          "compile",
          "--outdir",
          input.outDir,
          // Never downloads support files. (`--untrusted` would also block the search path below.)
          "--only-cached",
          "--keep-logs",
          "-Z",
          `search-path=${input.sourceDir}`,
          input.texFile,
        ],
        env: {},
      };
    case "latexmk":
      return {
        file: engine.path,
        args: [
          "-pdf",
          "-interaction=nonstopmode",
          "-halt-on-error",
          "-file-line-error",
          `-outdir=${input.outDir}`,
          `-jobname=${input.jobName}`,
          "-pdflatex=pdflatex -no-shell-escape -interaction=nonstopmode -halt-on-error -file-line-error %O %S",
          input.texFile,
        ],
        env: searchEnv,
      };
    default:
      return {
        file: engine.path,
        args: [
          "-interaction=nonstopmode",
          "-halt-on-error",
          "-file-line-error",
          "-no-shell-escape",
          `-output-directory=${input.outDir}`,
          `-jobname=${input.jobName}`,
          input.texFile,
        ],
        env: searchEnv,
      };
  }
}

/** A file stem that is safe as a TeX job name. */
export function texJobName(path: string): string {
  const stem = basename(path).replace(/\.tex$/iu, "").replace(/[^A-Za-z0-9_-]+/gu, "-").replace(/^-+|-+$/gu, "");
  return stem.slice(0, 60) || "main";
}

export function needsRerun(log: string): boolean {
  return /Rerun to get|Label\(s\) may have changed|Please \(re\)run/iu.test(log);
}

interface Run {
  key: string;
  requestId: string;
  child?: ChildProcess;
  stop?: "cancelled" | "timed-out";
}

export function createTexCompiler(
  editor: WorkspaceTextFileEditor,
  options: { env?: NodeJS.ProcessEnv; timeoutMs?: number; findEngine?: () => Promise<TexEngine | null> } = {},
) {
  const active = new Map<string, Run>();
  let disposed = false;

  const stopRun = (run: Run, why: NonNullable<Run["stop"]>) => {
    if (run.stop) return;
    run.stop = why;
    if (run.child) terminateProcessTree(run.child, { forceAfterMs: 1000, ownedProcessGroupId: run.child.pid });
  };

  async function runPass(run: Run, command: TexCommand, cwd: string, env: NodeJS.ProcessEnv): Promise<{ code: number | null; output: string }> {
    return await new Promise((resolve) => {
      const chunks: Buffer[] = [];
      let bytes = 0;
      const launch = wrapWithParentDeathWatchdog(command.file, command.args);
      let child: ChildProcess;
      try {
        child = spawn(launch.file, [...launch.args], {
          cwd,
          env: { ...env, ...command.env },
          detached: true,
          stdio: withParentDeathWatchdogStdio(["ignore", "pipe", "pipe"]) as ["ignore", "pipe", "pipe", "pipe"],
        });
      } catch {
        resolve({ code: null, output: "The TeX engine could not be started." });
        return;
      }
      run.child = child;
      attachParentDeathWatchdog(child);
      const collect = (chunk: Buffer) => {
        if (bytes >= LOG_LIMIT_BYTES) return;
        bytes += chunk.length;
        chunks.push(chunk);
      };
      child.stdout!.on("data", collect);
      child.stderr!.on("data", collect);
      child.once("error", () => resolve({ code: null, output: "The TeX engine could not be started." }));
      child.once("close", (code) => {
        run.child = undefined;
        resolve({ code, output: Buffer.concat(chunks).toString("utf8") });
      });
    });
  }

  async function execute(run: Run, request: TexCompileRequest): Promise<TexCompileResult> {
    const started = Date.now();
    if (!isTexFileName(request.path)) return { status: "refused", message: "Only .tex files can be compiled." };
    // The editor's own admission: real path inside the workspace, a regular UTF-8 file, no .git.
    const admission = await editor.read({ workspaceRoot: request.workspaceRoot, path: request.path });
    if (run.stop) return { status: "cancelled" };
    if (admission.status !== "ok") return { status: "refused", message: admission.message };
    const engine = await (options.findEngine ?? (() => findTexEngine(options.env)))();
    if (!engine) {
      return {
        status: "no-engine",
        message:
          "No TeX engine was found. Install MacTeX or BasicTeX (pdflatex, xelatex, lualatex or latexmk) or Tectonic, then reopen the preview.",
      };
    }
    const sourceDir = dirname(await realpath(request.path));
    const outDir = await realpath(await mkdtemp(join(tmpdir(), "orvlet-tex-")));
    const jobName = texJobName(request.path);
    const texFile = join(outDir, `${jobName}.tex`);
    const timer = setTimeout(() => stopRun(run, "timed-out"), options.timeoutMs ?? TEX_COMPILE_TIMEOUT_MS);
    try {
      await writeFile(texFile, request.content, { encoding: "utf8", flag: "wx", mode: 0o600 });
      const env = options.env ?? process.env;
      let log = "";
      let code: number | null = 0;
      for (let pass = 0; pass <= MAX_RERUNS; pass += 1) {
        const command = texEngineCommand(engine, { texFile, outDir, jobName, sourceDir });
        const result = await runPass(run, command, outDir, env);
        code = result.code;
        log = result.output;
        // The classic engines write their log beside the PDF; the console output can be shorter.
        const logFile = await readFile(join(outDir, `${jobName}.log`), "utf8").catch(() => "");
        if (logFile) log = logFile.length > LOG_LIMIT_BYTES ? logFile.slice(-LOG_LIMIT_BYTES) : logFile;
        if (run.stop || code !== 0 || engine.name === "tectonic" || engine.name === "latexmk" || !needsRerun(log)) break;
      }
      const durationMs = Date.now() - started;
      if (run.stop === "cancelled") return { status: "cancelled" };
      if (run.stop === "timed-out") {
        return { status: "timed-out", engine: engine.name, message: "The TeX engine ran longer than 60 seconds and was stopped." };
      }
      const diagnostics = parseTexDiagnostics(log);
      if (code !== 0) {
        return { status: "failed", engine: engine.name, diagnostics, logTail: texLogTail(log), durationMs };
      }
      const pdfPath = join(outDir, `${jobName}.pdf`);
      const info = await stat(pdfPath).catch(() => null);
      if (!info?.isFile()) {
        return { status: "failed", engine: engine.name, diagnostics, logTail: texLogTail(log), durationMs };
      }
      if (info.size > TEX_COMPILE_MAX_PDF_BYTES) {
        return {
          status: "failed",
          engine: engine.name,
          diagnostics: [{ severity: "error", message: "The PDF is larger than 25 MiB and is not previewed." }],
          logTail: texLogTail(log),
          durationMs,
        };
      }
      const pdf = await readFile(pdfPath);
      return {
        status: "ok",
        engine: engine.name,
        pdfBase64: pdf.toString("base64"),
        pdfBytes: pdf.length,
        warnings: diagnostics.filter((diagnostic) => diagnostic.severity === "warning"),
        durationMs,
      };
    } finally {
      clearTimeout(timer);
      await rm(outDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  async function compile(raw: TexCompileRequest): Promise<TexCompileResult> {
    const parsed = texCompileRequestSchema.safeParse(raw);
    if (!parsed.success) return { status: "refused", message: "The TeX compile request is invalid." };
    if (disposed) return { status: "refused", message: "This workspace Host is closing." };
    const request = parsed.data;
    const key = `${request.workspaceIdentity?.trim() || request.workspaceRoot}\0${request.path}`;
    // The newest compile of a file wins: the older one is stopped and answers cancelled.
    const previous = active.get(key);
    if (previous) stopRun(previous, "cancelled");
    const run: Run = { key, requestId: request.requestId };
    active.set(key, run);
    try {
      return await execute(run, request);
    } catch {
      return run.stop === "cancelled"
        ? { status: "cancelled" }
        : { status: "refused", message: "The file could not be compiled in this project." };
    } finally {
      if (active.get(key) === run) active.delete(key);
    }
  }

  async function cancel(raw: { workspaceRoot: string; workspaceIdentity?: string; path: string; requestId: string }): Promise<{ cancelled: boolean }> {
    const key = `${raw.workspaceIdentity?.trim() || raw.workspaceRoot}\0${raw.path}`;
    const run = active.get(key);
    if (!run || run.requestId !== raw.requestId) return { cancelled: false };
    stopRun(run, "cancelled");
    return { cancelled: true };
  }

  function disposeAll() {
    disposed = true;
    for (const run of active.values()) stopRun(run, "cancelled");
  }
  return { compile, cancel, disposeAll };
}

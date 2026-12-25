// Locking, running and re-run verification of a reproducible scientific workflow
// (specs/science-workflows-row1488.md). External steps run in the command sandbox with network off,
// writing only inside the run's work folder; nothing is fetched and nothing is retried.
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { copyFile, mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, relative } from "node:path";
import { CommandSandboxSettingsStore } from "@orvlet/adapters/sandbox";
import { prepareSandboxedSpawn, type SandboxedSpawn } from "@orvlet/shared/command-sandbox-spawn";
import { parseBibtex, searchCitations } from "@orvlet/shared/latex-paper-bibtex";
import { attachParentDeathWatchdog, wrapWithParentDeathWatchdog } from "@orvlet/shared/parent-death-watchdog";
import { runSequenceOperation, SequenceError } from "./sequence.js";
import {
  evaluateCases,
  hashInputs,
  lockDrift,
  parsePrintAxioms,
  parseScienceWorkflow,
  ScienceError,
  sha256,
  sha256File,
  stepWrites,
  workflowInputs,
  type CaseResult,
  type ScienceLock,
  type ScienceStep,
  type ScienceWorkflow,
} from "./workflow.js";

export const SCIENCE_STEP_TIMEOUT_MS = 10 * 60_000;
const MAX_OUTPUT_BYTES = 4 * 1024 * 1024;

export interface ScienceRunnerOptions {
  /** The project folder; every workflow path is relative to it. */
  projectRoot: string;
  env: NodeJS.ProcessEnv;
  orvletVersion: string;
  now?: () => Date;
  /** Tests replace the sandbox capability; production detects it. */
  detectSandbox?: () => Promise<{ enforcement: "seatbelt" | "bubblewrap" | "none"; bubblewrapPath?: string }>;
}

export interface StepRecord {
  id: string;
  tool: ScienceStep["tool"];
  exitCode: number;
  durationMs: number;
  stdoutSha256: string;
  outputs: Record<string, string>;
  cases: CaseResult[];
  passed: boolean;
  error?: string;
}

export interface ScienceManifest {
  version: 1;
  runId: string;
  workflow: string;
  workflowSha256: string;
  lockSha256: string;
  lock: ScienceLock;
  startedAt: string;
  steps: StepRecord[];
  passed: boolean;
}

export interface VerificationReport {
  runId: string;
  verifiedBy: string;
  reproduced: boolean;
  differences: Array<{ step: string; file: string; expected: string | null; actual: string | null }>;
}

function leanBinary(toolchain: string, env: NodeJS.ProcessEnv): string {
  const elanHome = env.ELAN_HOME?.trim() || join(env.HOME?.trim() || homedir(), ".elan");
  // elan's folder name for "leanprover/lean4:v4.31.0" is "leanprover--lean4---v4.31.0".
  const folder = toolchain.replace("/", "--").replace(":", "---");
  return join(elanHome, "toolchains", folder, "bin", "lean");
}

function pythonBinary(env: NodeJS.ProcessEnv): string {
  return env.ORVLET_SCIENCE_PYTHON?.trim() || "python3";
}

/** Runs a short version probe outside the sandbox (no project files are touched). */
function probe(file: string, args: string[], env: NodeJS.ProcessEnv): Promise<{ code: number; stdout: string }> {
  return new Promise((resolve) => {
    const child = spawn(file, args, { env: { PATH: env.PATH ?? "", HOME: env.HOME ?? homedir(), LC_ALL: "C" }, stdio: ["ignore", "pipe", "pipe"], shell: false });
    let stdout = "";
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString("utf8")));
    child.stderr.on("data", (chunk: Buffer) => (stdout += chunk.toString("utf8")));
    const timer = setTimeout(() => child.kill("SIGKILL"), 60_000);
    child.on("error", () => {
      clearTimeout(timer);
      resolve({ code: 127, stdout: "" });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? 1, stdout: stdout.trim() });
    });
  });
}

const PACKAGE_PROBE =
  "import importlib.metadata as m, json, sys\nout = {}\nfor name in sys.argv[1:]:\n    try:\n        out[name] = m.version(name)\n    except m.PackageNotFoundError:\n        out[name] = 'not installed'\nprint(json.dumps(out, sort_keys=True))";

/** The environment the workflow needs right now (tool versions, package versions, input hashes). */
export async function describeEnvironment(
  options: ScienceRunnerOptions,
  workflow: ScienceWorkflow,
  workflowPath: string,
  workflowText: string,
): Promise<Omit<ScienceLock, "orvletVersion">> {
  const environment: ScienceLock["environment"] = {};
  const lean = workflow.environment?.lean;
  if (lean) {
    const binary = leanBinary(lean.toolchain, options.env);
    if (!existsSync(binary)) {
      throw new ScienceError(`The Lean toolchain ${lean.toolchain} is not installed. Install it with: elan toolchain install ${lean.toolchain}`);
    }
    const version = await probe(binary, ["--version"], options.env);
    if (version.code !== 0) throw new ScienceError(`Lean ${lean.toolchain} did not report its version.`);
    environment.lean = { toolchain: lean.toolchain, version: version.stdout.split("\n")[0]! };
  }
  if (workflow.steps.some((step) => step.tool === "python")) {
    const python = pythonBinary(options.env);
    const version = await probe(python, ["--version"], options.env);
    if (version.code !== 0) throw new ScienceError(`Python (${python}) is not available.`);
    const names = workflow.environment?.python?.packages ?? [];
    let packages: Record<string, string> = {};
    if (names.length > 0) {
      const listed = await probe(python, ["-I", "-c", PACKAGE_PROBE, ...names], options.env);
      try {
        packages = JSON.parse(listed.stdout) as Record<string, string>;
      } catch {
        throw new ScienceError("The installed Python package versions could not be read.");
      }
    }
    environment.python = { version: version.stdout, packages };
  }
  return {
    version: 1,
    workflow: workflowPath,
    workflowSha256: sha256(workflowText),
    inputs: await hashInputs(options.projectRoot, workflow),
    environment,
  };
}

function lockPathOf(workflowPath: string): string {
  return workflowPath.replace(/\.json$/u, "") + ".lock.json";
}

async function loadWorkflow(options: ScienceRunnerOptions, workflowPath: string) {
  const absolute = join(options.projectRoot, workflowPath);
  let text: string;
  try {
    text = await readFile(absolute, "utf8");
  } catch {
    throw new ScienceError(`The workflow ${workflowPath} does not exist.`);
  }
  return { text, workflow: parseScienceWorkflow(text) };
}

export async function lockWorkflow(options: ScienceRunnerOptions, workflowPath: string): Promise<{ lockPath: string; lock: ScienceLock }> {
  const { text, workflow } = await loadWorkflow(options, workflowPath);
  const lock: ScienceLock = { ...(await describeEnvironment(options, workflow, workflowPath, text)), orvletVersion: options.orvletVersion };
  const lockPath = lockPathOf(workflowPath);
  await writeFile(join(options.projectRoot, lockPath), `${JSON.stringify(lock, null, 2)}\n`);
  return { lockPath, lock };
}

/** Spawns one step in the sandbox (network off, writes only in `work`). */
async function runSandboxed(
  sandbox: SandboxedSpawn,
  enforcement: string,
  command: string[],
  work: string,
  env: NodeJS.ProcessEnv,
): Promise<{ exitCode: number; stdout: string; error?: string }> {
  const prefix = [...sandbox.prefixArgs];
  if (enforcement === "seatbelt") prefix.push("--");
  const wrapped = wrapWithParentDeathWatchdog(sandbox.file, [...prefix, ...command]);
  return new Promise((resolve) => {
    const child = spawn(wrapped.file, [...wrapped.args], { cwd: work, env, detached: true, shell: false, stdio: ["ignore", "pipe", "pipe", "pipe"] });
    attachParentDeathWatchdog(child);
    const chunks: Buffer[] = [];
    let size = 0;
    let truncated = false;
    const collect = (chunk: Buffer) => {
      if (size + chunk.length > MAX_OUTPUT_BYTES) {
        truncated = true;
        return;
      }
      size += chunk.length;
      chunks.push(chunk);
    };
    child.stdout?.on("data", collect);
    child.stderr?.on("data", collect);
    const timer = setTimeout(() => {
      try {
        if (child.pid) process.kill(-child.pid, "SIGKILL");
      } catch {
        child.kill("SIGKILL");
      }
    }, SCIENCE_STEP_TIMEOUT_MS);
    child.on("error", (error) => {
      clearTimeout(timer);
      resolve({ exitCode: 127, stdout: "", error: error.message });
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      const stdout = Buffer.concat(chunks).toString("utf8");
      resolve({
        exitCode: code ?? 128,
        stdout,
        ...(signal === "SIGKILL" ? { error: "The step ran longer than 10 minutes." } : truncated ? { error: "The step's output was longer than 4 MiB." } : {}),
      });
    });
  });
}

async function copyInto(projectRoot: string, work: string, path: string): Promise<void> {
  await mkdir(dirname(join(work, path)), { recursive: true });
  await copyFile(join(projectRoot, path), join(work, path));
}

/** Runs the workflow against its lock in a new run folder and writes the manifest. */
export async function runWorkflow(options: ScienceRunnerOptions, workflowPath: string): Promise<{ runFolder: string; manifest: ScienceManifest }> {
  const { text, workflow } = await loadWorkflow(options, workflowPath);
  const lockPath = lockPathOf(workflowPath);
  let lockText: string;
  try {
    lockText = await readFile(join(options.projectRoot, lockPath), "utf8");
  } catch {
    throw new ScienceError(`The workflow is not locked. Run: orvlet science lock ${workflowPath}`);
  }
  const lock = JSON.parse(lockText) as ScienceLock;
  const drift = lockDrift(lock, await describeEnvironment(options, workflow, workflowPath, text));
  if (drift.length > 0) throw new ScienceError(`${drift.join(" ")} Re-lock deliberately with: orvlet science lock ${workflowPath}`);

  const capability = await (options.detectSandbox ?? (async () => {
    const store = new CommandSandboxSettingsStore({ env: options.env });
    return { enforcement: await store.detectEnforcement(), bubblewrapPath: await store.getBubblewrapPath() };
  }))();
  if (capability.enforcement === "none") {
    throw new ScienceError("Sandbox unavailable: workflow steps need macOS sandbox-exec or Linux bubblewrap. Nothing was run.");
  }
  const now = (options.now ?? (() => new Date()))();
  const runId = `${now.toISOString().replace(/[-:]/gu, "").replace(/\.\d+Z$/u, "Z")}-${randomBytes(3).toString("hex")}`;
  const runFolder = join(options.projectRoot, ".orvlet", "science", "runs", runId);
  const work = join(runFolder, "work");
  const tmp = join(runFolder, "tmp");
  await mkdir(work, { recursive: true });
  await mkdir(tmp, { recursive: true, mode: 0o700 });
  for (const path of workflowInputs(workflow)) await copyInto(options.projectRoot, work, path);
  const realWork = await realpath(work);
  const realTmp = await realpath(tmp);
  const sandbox = await prepareSandboxedSpawn({
    enforcement: capability.enforcement,
    ...(capability.bubblewrapPath ? { bubblewrapPath: capability.bubblewrapPath } : {}),
    mode: "workspace-write",
    network: "off",
    workspaceRoot: realWork,
    privateTemporaryRoot: realTmp,
  });
  const env: NodeJS.ProcessEnv = {
    PATH: options.env.PATH ?? "/usr/bin:/bin",
    HOME: options.env.HOME ?? homedir(),
    TMPDIR: realTmp,
    TZ: "UTC",
    LC_ALL: "C",
    LANG: "C",
    SOURCE_DATE_EPOCH: "0",
    PYTHONHASHSEED: "0",
    PYTHONNOUSERSITE: "1",
    PYTHONDONTWRITEBYTECODE: "1",
    ORVLET_COMMAND_SANDBOX: "workspace-write",
  };

  const steps: StepRecord[] = [];
  for (const step of workflow.steps) {
    const started = Date.now();
    let exitCode = 0;
    let stdout = "";
    let error: string | undefined;
    let axioms: Record<string, string[]> | undefined;
    try {
      if (step.tool === "lean") {
        const binary = leanBinary(workflow.environment!.lean!.toolchain, options.env);
        let file = step.file;
        if (step.expect?.axiomFree?.length) {
          // Checked on a copy with `#print axioms` lines appended; the user's file is unchanged.
          file = `${step.file.replace(/\.lean$/u, "")}.orvlet-axioms.lean`;
          const source = await readFile(join(work, step.file), "utf8");
          await writeFile(join(work, file), `${source}\n${step.expect.axiomFree.map((name) => `#print axioms ${name}`).join("\n")}\n`);
        }
        const result = await runSandboxed(sandbox, capability.enforcement, [binary, file], realWork, env);
        ({ exitCode, stdout } = result);
        error = result.error;
        axioms = parsePrintAxioms(stdout);
      } else if (step.tool === "python") {
        const result = await runSandboxed(sandbox, capability.enforcement, [pythonBinary(options.env), "-I", step.script, ...(step.args ?? [])], realWork, env);
        ({ exitCode, stdout } = result);
        error = result.error;
      } else if (step.tool === "sequence") {
        const output = runSequenceOperation(step.operation, await readFile(join(work, step.input), "utf8"), step.k ?? 3);
        await mkdir(dirname(join(work, step.output)), { recursive: true });
        await writeFile(join(work, step.output), output);
      } else {
        const bib = parseBibtex(step.bib, await readFile(join(work, step.bib), "utf8"));
        const results = searchCitations(bib.entries, step.query, step.limit ?? 10);
        await mkdir(dirname(join(work, step.output)), { recursive: true });
        await writeFile(join(work, step.output), `${JSON.stringify({ query: step.query, results }, null, 2)}\n`);
        stdout = results.map((result) => result.key).join("\n");
      }
    } catch (caught) {
      exitCode = 1;
      error = caught instanceof SequenceError || caught instanceof ScienceError ? caught.message : `The step failed: ${caught instanceof Error ? caught.message : String(caught)}`;
    }
    // The work folder's path differs per run; it is not part of what is compared.
    const normalizedStdout = stdout.split(realWork).join("<work>").split(work).join("<work>");
    const outputs: Record<string, string> = {};
    for (const path of stepWrites(step)) {
      outputs[path] = existsSync(join(work, path)) ? await sha256File(join(work, path)) : "missing";
    }
    const mainOutput = stepWrites(step)[0];
    const readText = async (path: string | undefined) => (path && existsSync(join(work, path)) ? await readFile(join(work, path), "utf8") : null);
    const cases = evaluateCases(step.expect, {
      exitCode,
      stdout: normalizedStdout,
      mainOutput: await readText(mainOutput),
      jsonFile: await readText(step.expect?.json?.file),
      ...(axioms ? { axioms } : {}),
    });
    const missing = Object.entries(outputs).filter(([, hash]) => hash === "missing").map(([path]) => path);
    if (!error && missing.length > 0) error = `The step did not write ${missing.join(", ")}.`;
    steps.push({
      id: step.id,
      tool: step.tool,
      exitCode,
      durationMs: Date.now() - started,
      stdoutSha256: sha256(normalizedStdout),
      outputs,
      cases,
      passed: !error && cases.every((result) => result.passed),
      ...(error ? { error } : {}),
    });
    await writeFile(join(runFolder, `${step.id}.log`), normalizedStdout);
  }
  const manifest: ScienceManifest = {
    version: 1,
    runId,
    workflow: workflowPath,
    workflowSha256: sha256(text),
    lockSha256: sha256(lockText),
    lock,
    startedAt: now.toISOString(),
    steps,
    passed: steps.every((step) => step.passed),
  };
  await writeFile(join(runFolder, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  return { runFolder, manifest };
}

/** Re-runs a recorded run and compares every step's outputs and stdout with its manifest. */
export async function verifyRun(options: ScienceRunnerOptions, runFolder: string): Promise<{ report: VerificationReport; rerunFolder: string }> {
  let original: ScienceManifest;
  try {
    original = JSON.parse(await readFile(join(runFolder, "manifest.json"), "utf8")) as ScienceManifest;
  } catch {
    throw new ScienceError(`${runFolder} has no manifest.json.`);
  }
  const { runFolder: rerunFolder, manifest } = await runWorkflow(options, original.workflow);
  if (manifest.lockSha256 !== original.lockSha256) {
    throw new ScienceError("The workflow was locked again since that run; a re-run under a different lock is not a verification.");
  }
  const differences: VerificationReport["differences"] = [];
  for (const step of original.steps) {
    const again = manifest.steps.find((candidate) => candidate.id === step.id);
    if (!again) {
      differences.push({ step: step.id, file: "(step)", expected: "ran", actual: null });
      continue;
    }
    if (again.stdoutSha256 !== step.stdoutSha256) differences.push({ step: step.id, file: "(output log)", expected: step.stdoutSha256, actual: again.stdoutSha256 });
    for (const [path, hash] of Object.entries(step.outputs)) {
      if (again.outputs[path] !== hash) differences.push({ step: step.id, file: path, expected: hash, actual: again.outputs[path] ?? null });
    }
  }
  const report: VerificationReport = {
    runId: original.runId,
    verifiedBy: manifest.runId,
    reproduced: differences.length === 0,
    differences,
  };
  await writeFile(join(runFolder, "verification.json"), `${JSON.stringify(report, null, 2)}\n`);
  return { report, rerunFolder };
}

/** A run folder given as a run id or a path, inside this project's runs. */
export function resolveRunFolder(projectRoot: string, value: string): string {
  const runs = join(projectRoot, ".orvlet", "science", "runs");
  const candidate = value.includes("/") ? join(projectRoot, value) : join(runs, value);
  const rel = relative(runs, candidate);
  if (!rel || rel.startsWith("..") || rel.includes("/") || basename(candidate) !== rel) {
    throw new ScienceError("Name a run folder in .orvlet/science/runs.");
  }
  return candidate;
}

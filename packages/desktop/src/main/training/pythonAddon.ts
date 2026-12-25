import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { access, mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import {
  assessPythonProbe,
  pythonProbeSchema,
  type PythonAssessment,
  type PythonCandidate,
} from "@orvlet/shared/train-and-export";
import { parseProvenance, type InterpreterProvenance } from "./pythonProvenance.js";
import { trainingChildEnvironment } from "./trainingProcess.js";

/**
 * The optional Python add-on (specs/train-and-export.md, "Python add-on"): probing an interpreter the
 * user chose, finding base interpreters on request, and the saved choice. Main is the only writer of
 * `{dataRoot}/training/addon.json`; nothing here installs anything.
 */

const PROBE_TIMEOUT_MS = 20_000;
const PROBE_OUTPUT_LIMIT = 64 * 1024;

/** Base interpreters `findPythons` looks at; nothing else on disk is searched. */
export function pythonCandidatePaths(): string[] {
  const minors = [14, 13, 12, 11, 10];
  return [
    ...minors.map((minor) => `/opt/homebrew/bin/python3.${minor}`),
    ...minors.map((minor) => `/usr/local/bin/python3.${minor}`),
    ...minors.map((minor) => `/Library/Frameworks/Python.framework/Versions/3.${minor}/bin/python3`),
    "/usr/bin/python3",
  ];
}

export type ProbeRunner = (python: string, args: readonly string[], env: NodeJS.ProcessEnv) => Promise<string>;

const defaultProbeRunner: ProbeRunner = (python, args, env) =>
  new Promise((resolve, reject) => {
    execFile(
      python,
      [...args],
      { env, timeout: PROBE_TIMEOUT_MS, killSignal: "SIGKILL", maxBuffer: PROBE_OUTPUT_LIMIT, encoding: "utf8" },
      (error, stdout) => (error ? reject(error) : resolve(stdout)),
    );
  });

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

/** Probes one interpreter with the worker's `probe` command; throws a readable error. */
export async function probePython(options: {
  python: string;
  workerScript: string;
  env: NodeJS.ProcessEnv;
  run?: ProbeRunner;
}): Promise<PythonAssessment> {
  if (!isAbsolute(options.python)) throw new Error("Choose the Python executable by its full path.");
  if (!(await isExecutableFile(options.python))) throw new Error(`${options.python} is not an executable file.`);
  let output: string;
  try {
    output = await (options.run ?? defaultProbeRunner)(
      options.python,
      ["-E", "-s", "-B", options.workerScript, "probe"],
      trainingChildEnvironment(options.env),
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`${options.python} did not answer as a Python 3 interpreter (${message.slice(0, 300)}).`);
  }
  const line = output.split("\n").find((text) => text.trim().startsWith("{"));
  let parsed: unknown;
  try {
    parsed = line ? JSON.parse(line) : undefined;
  } catch {
    parsed = undefined;
  }
  const probe = pythonProbeSchema.safeParse(parsed);
  if (!probe.success) throw new Error(`${options.python} did not answer the probe in the expected form.`);
  return assessPythonProbe(probe.data);
}

/** Probes the fixed candidate list (only on the user's click). */
export async function findPythons(options: {
  workerScript: string;
  env: NodeJS.ProcessEnv;
  run?: ProbeRunner;
  paths?: readonly string[];
}): Promise<PythonCandidate[]> {
  const found: PythonCandidate[] = [];
  for (const path of options.paths ?? pythonCandidatePaths()) {
    if (!(await isExecutableFile(path))) continue;
    try {
      const assessment = await probePython({ python: path, workerScript: options.workerScript, env: options.env, ...(options.run ? { run: options.run } : {}) });
      found.push({ path, version: assessment.python });
    } catch (error) {
      found.push({ path, problem: error instanceof Error ? error.message : String(error) });
    }
  }
  return found;
}

export interface AddonConfig {
  readonly python: string;
  readonly managed: boolean;
  /** Physical identity recorded when the choice was saved; absent in files written by older builds. */
  readonly provenance?: InterpreterProvenance;
}

export function addonConfigPath(trainingRoot: string): string {
  return join(trainingRoot, "addon.json");
}

export async function readAddonConfig(trainingRoot: string): Promise<AddonConfig | undefined> {
  try {
    const value = JSON.parse(await readFile(addonConfigPath(trainingRoot), "utf8")) as Partial<AddonConfig>;
    if (typeof value.python !== "string" || !isAbsolute(value.python)) return undefined;
    const provenance = parseProvenance((value as { provenance?: unknown }).provenance);
    return { python: value.python, managed: value.managed === true, ...(provenance ? { provenance } : {}) };
  } catch {
    return undefined;
  }
}

export async function writeAddonConfig(trainingRoot: string, config: AddonConfig | undefined): Promise<void> {
  const path = addonConfigPath(trainingRoot);
  if (!config) {
    await rm(path, { force: true });
    return;
  }
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.partial`;
  await writeFile(temporary, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
  await rename(temporary, path);
}

/** The managed environment's interpreter. */
export function managedPython(trainingRoot: string): string {
  return join(trainingRoot, "python", "bin", "python3");
}

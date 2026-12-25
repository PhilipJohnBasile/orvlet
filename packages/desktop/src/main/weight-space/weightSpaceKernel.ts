// Running the IMPROVE kernel and the two-pass next-token probe (ledger row 3016). Main owns the
// process: one temporary directory, one Python child, a hard timeout, and no network work of its own.
// The kernel source is embedded so a packaged app never depends on a checkout path.

import { execFile } from "node:child_process";
import { access, mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import {
  weightEditSchema,
  type WeightKernelResult,
  type WeightNextTokenProbe,
} from "@orvlet/shared/weight-space";
import { WEIGHT_SPACE_KERNEL_SOURCE } from "./weightSpaceKernelSource.js";

const run = promisify(execFile);
const PROBE_TIMEOUT_MS = 240_000;
const KERNEL_TIMEOUT_MS = 240_000;
const MAX_OUTPUT = 4 * 1024 * 1024;

export interface KernelPaths {
  /** The optional training add-on's managed environment, when it exists. */
  trainingRoot?: string;
}

let cachedInterpreter: Promise<string> | null = null;

function candidates(trainingRoot?: string): string[] {
  const paths = [
    process.env.ORVLET_WEIGHT_SPACE_PYTHON?.trim(),
    trainingRoot ? join(trainingRoot, "python", "bin", "python3") : undefined,
    "/opt/homebrew/bin/python3",
    "/opt/anaconda3/bin/python3",
    join(homedir(), "anaconda3", "bin", "python3"),
    join(homedir(), "miniconda3", "bin", "python3"),
    "/usr/local/bin/python3",
    "/usr/bin/python3",
    "python3",
  ];
  return [...new Set(paths.filter((path): path is string => Boolean(path)))];
}

async function canImportNumpy(python: string): Promise<boolean> {
  try {
    const { stdout } = await run(python, ["-I", "-c", "import numpy; print(numpy.__version__)"], {
      timeout: 15_000,
      killSignal: "SIGKILL",
      encoding: "utf8",
      env: process.env,
    });
    return /^\d+\.\d+/u.test(stdout.trim());
  } catch {
    return false;
  }
}

/** The first local interpreter that can import numpy; a path is reported only after it passes. */
export function resolveKernelInterpreter(options: KernelPaths = {}): Promise<string> {
  if (cachedInterpreter) return cachedInterpreter;
  cachedInterpreter = (async () => {
    for (const python of candidates(options.trainingRoot)) {
      if (await canImportNumpy(python)) return python;
    }
    throw new Error("No local Python 3 with numpy was found. Install numpy for the Python the Training add-on uses, or set ORVLET_WEIGHT_SPACE_PYTHON.");
  })();
  return cachedInterpreter;
}

async function sidecarPaths(source: string): Promise<{ config?: string; tokenizer?: string }> {
  const directory = dirname(source);
  const config = join(directory, "config.json");
  const tokenizer = join(directory, "tokenizer.json");
  const present = async (path: string) => {
    try {
      await access(path);
      return true;
    } catch {
      return false;
    }
  };
  return {
    ...((await present(config)) ? { config } : {}),
    ...((await present(tokenizer)) ? { tokenizer } : {}),
  };
}

async function withRuntime<T>(request: unknown, mode: "run" | "probe", timeout: number, work: (stdout: string) => T): Promise<T> {
  const python = await resolveKernelInterpreter();
  const directory = await mkdtemp(join(tmpdir(), "orvlet-weight-space-"));
  try {
    const runtimePath = join(directory, "runtime.py");
    const requestPath = join(directory, "request.json");
    await writeFile(runtimePath, WEIGHT_SPACE_KERNEL_SOURCE, "utf8");
    await writeFile(requestPath, JSON.stringify(request), "utf8");
    const { stdout } = await run(python, ["-I", "-B", runtimePath, mode, requestPath], {
      timeout,
      killSignal: "SIGKILL",
      maxBuffer: MAX_OUTPUT,
      encoding: "utf8",
      env: process.env,
    });
    const line = stdout.trim().split("\n").at(-1) ?? "";
    return work(line);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

export async function runWeightKernel(input: {
  source: string;
  code: string;
  maxForwardPasses: number;
}): Promise<WeightKernelResult> {
  const started = Date.now();
  const sidecars = await sidecarPaths(input.source);
  const python = await resolveKernelInterpreter();
  try {
    return await withRuntime(
      { source: input.source, code: input.code, maxForwardPasses: input.maxForwardPasses, ...sidecars },
      "run",
      KERNEL_TIMEOUT_MS,
      (line) => {
        const parsed = JSON.parse(line) as {
          ok?: boolean;
          output?: string;
          error?: string | null;
          forwardPasses?: number;
          maxForwardPasses?: number;
          edits?: unknown[];
        };
        const edits = Array.isArray(parsed.edits) ? parsed.edits.flatMap((edit) => {
          const result = weightEditSchema.safeParse(edit);
          return result.success ? [result.data] : [];
        }) : [];
        return {
          ok: parsed.ok === true,
          output: typeof parsed.output === "string" ? parsed.output : "",
          forwardPasses: Number(parsed.forwardPasses) || 0,
          maxForwardPasses: Number(parsed.maxForwardPasses) || input.maxForwardPasses,
          edits,
          interpreter: python,
          durationMs: Date.now() - started,
          ...(typeof parsed.error === "string" && parsed.error ? { error: parsed.error } : {}),
        };
      },
    );
  } catch (error) {
    return {
      ok: false,
      output: "",
      forwardPasses: 0,
      maxForwardPasses: input.maxForwardPasses,
      edits: [],
      interpreter: python,
      durationMs: Date.now() - started,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

interface ProbeRow {
  id: number;
  probability: number;
  token?: string;
}

export async function runNextTokenProbe(input: {
  source: string;
  edited: string;
  prompt: string;
}): Promise<WeightNextTokenProbe> {
  const sidecars = await sidecarPaths(input.source);
  const python = await resolveKernelInterpreter();
  return withRuntime(
    { source: input.source, edited: input.edited, prompt: input.prompt, ...sidecars },
    "probe",
    PROBE_TIMEOUT_MS,
    (line) => {
      const parsed = JSON.parse(line) as {
        ok?: boolean;
        error?: string;
        tokens?: number;
        forwardPasses?: number;
        base?: ProbeRow[];
        edited?: ProbeRow[];
      };
      if (parsed.ok !== true) throw new Error(parsed.error ?? "The next-token probe failed.");
      const clean = (rows: ProbeRow[] | undefined) => (rows ?? []).map((row) => ({
        token: row.token ?? String(row.id),
        id: Number(row.id) || 0,
        probability: Number(row.probability) || 0,
      }));
      const base = clean(parsed.base);
      const edited = clean(parsed.edited);
      return {
        prompt: input.prompt,
        tokens: Number(parsed.tokens) || 0,
        base,
        edited,
        baseTop1: base[0]?.token ?? "",
        editedTop1: edited[0]?.token ?? "",
        changed: base[0]?.id !== edited[0]?.id,
        forwardPasses: Number(parsed.forwardPasses) || 0,
        interpreter: python,
      };
    },
  );
}

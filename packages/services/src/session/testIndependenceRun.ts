// Host side of the test independence check (specs/test-independence-mutation.md): infers the project's
// test command for the flagged tests and runs the scratch-copy mutation pass. Runs only on an explicit request.
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { runMutationPass, type MutationPassResult } from "./mutationPass.js";

export type TestCommand = readonly [string, ...string[]];

export interface TestIndependenceRequest {
  /** Absolute project folder. */
  root: string;
  /** Test and implementation files, relative to `root`, as flagged by `detectSelfWrittenTests`. */
  tests: readonly string[];
  sources: readonly string[];
  maxMutants?: number;
  timeoutMs?: number;
}

export type TestIndependenceOutcome =
  | { status: "no-test-command"; reason: string }
  | { status: "rejected-path"; reason: string }
  | (MutationPassResult & { command: TestCommand });

async function readJson(file: string): Promise<Record<string, unknown> | null> {
  try {
    return JSON.parse(await readFile(file, "utf8")) as Record<string, unknown>;
  } catch {
    return null;
  }
}

async function exists(file: string): Promise<boolean> {
  return stat(file).then(() => true, () => false);
}

/** The argv that runs only `tests`, from the project's own manifest; null when none is recognised. */
export async function inferTestCommand(root: string, tests: readonly string[]): Promise<TestCommand | null> {
  if (tests.length === 0) return null;
  const pkg = await readJson(path.join(root, "package.json"));
  if (pkg) {
    const deps = { ...(pkg.dependencies as object | undefined), ...(pkg.devDependencies as object | undefined) } as Record<string, unknown>;
    const script = String((pkg.scripts as Record<string, unknown> | undefined)?.test ?? "");
    if ("vitest" in deps) return ["npx", "--no-install", "vitest", "run", ...tests];
    if ("jest" in deps) return ["npx", "--no-install", "jest", ...tests];
    if (tests.every((file) => /\.[cm]?js$/u.test(file))) return ["node", "--test", ...tests];
    if (tests.every((file) => /\.[cm]?ts$/u.test(file)) && ("tsx" in deps || /\btsx\b/u.test(script))) {
      return ["node", "--import", "tsx", "--test", ...tests];
    }
    return null;
  }
  if (tests.every((file) => file.endsWith(".py"))) return ["python3", "-m", "pytest", "-q", ...tests];
  if (await exists(path.join(root, "go.mod"))) return ["go", "test", "./..."];
  return null;
}

function insideRoot(root: string, file: string): string | null {
  const resolved = path.resolve(root, file);
  const relative = path.relative(root, resolved);
  return relative && !relative.startsWith("..") && !path.isAbsolute(relative) ? relative.split(path.sep).join("/") : null;
}

export async function runTestIndependence(request: TestIndependenceRequest): Promise<TestIndependenceOutcome> {
  const tests = request.tests.map((file) => insideRoot(request.root, file));
  const sources = request.sources.map((file) => insideRoot(request.root, file));
  if (tests.includes(null) || sources.includes(null) || sources.length === 0) {
    return { status: "rejected-path", reason: "Only files inside the project can be checked." };
  }
  const testPaths = tests as string[];
  const command = await inferTestCommand(request.root, testPaths);
  if (!command) {
    return { status: "no-test-command", reason: "No test command could be inferred from this project's files." };
  }
  const result = await runMutationPass({
    root: request.root,
    sources: sources as string[],
    testCommand: command,
    ...(request.maxMutants ? { maxMutants: request.maxMutants } : {}),
    ...(request.timeoutMs ? { timeoutMs: request.timeoutMs } : {}),
  });
  return { ...result, command };
}

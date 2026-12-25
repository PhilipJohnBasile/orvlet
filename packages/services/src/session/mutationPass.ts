import { execFile } from "node:child_process";
import { cp, mkdtemp, readFile, rm, symlink, writeFile, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { applyMutation, enumerateMutations, type Mutation } from "./testMutators.js";

export const DEFAULT_MAX_MUTANTS = 12;
export const DEFAULT_MUTANT_TIMEOUT_MS = 60_000;

export interface MutationPassOptions {
  root: string;
  /** Implementation files, relative to `root`. */
  sources: readonly string[];
  /** Test command as an argv array (no shell); it should run only the touched tests. */
  testCommand: readonly [string, ...string[]];
  maxMutants?: number;
  timeoutMs?: number;
}

export interface SurvivedMutant extends Mutation {
  file: string;
}

export interface MutationPassResult {
  status: "completed" | "baseline-failed" | "no-mutants";
  killed: number;
  survived: SurvivedMutant[];
  total: number;
  score: number | null;
}

function runTests(cwd: string, command: readonly string[], timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    // A parent node:test run leaks NODE_TEST_CONTEXT, which makes a nested `node --test` exit 0.
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT;
    execFile(command[0]!, command.slice(1), { cwd, env, timeout: timeoutMs, maxBuffer: 4_000_000 }, (error) =>
      resolve(error === null),
    );
  });
}

async function exists(file: string): Promise<boolean> {
  return stat(file).then(() => true, () => false);
}

/** Mutation-tests `sources` inside a scratch copy; the working tree at `root` is never written. */
export async function runMutationPass(options: MutationPassOptions): Promise<MutationPassResult> {
  const maxMutants = options.maxMutants ?? DEFAULT_MAX_MUTANTS;
  const timeoutMs = options.timeoutMs ?? DEFAULT_MUTANT_TIMEOUT_MS;
  const scratch = await mkdtemp(path.join(os.tmpdir(), "orvlet-mutation-"));
  try {
    const modules = path.join(options.root, "node_modules");
    await cp(options.root, scratch, {
      recursive: true,
      filter: (src) => {
        const base = path.basename(src);
        return base !== ".git" && base !== "node_modules";
      },
    });
    if (await exists(modules)) await symlink(modules, path.join(scratch, "node_modules"), "dir");

    if (!(await runTests(scratch, options.testCommand, timeoutMs))) {
      return { status: "baseline-failed", killed: 0, survived: [], total: 0, score: null };
    }

    const perFile: { file: string; content: string; mutations: Mutation[] }[] = [];
    for (const file of options.sources) {
      const content = await readFile(path.join(scratch, file), "utf8");
      perFile.push({ file, content, mutations: enumerateMutations(content) });
    }
    // Round-robin across files so the cap does not starve later files.
    const queue: { file: string; content: string; mutation: Mutation }[] = [];
    for (let i = 0; queue.length < maxMutants; i++) {
      let added = false;
      for (const entry of perFile) {
        const mutation = entry.mutations[i];
        if (mutation && queue.length < maxMutants) {
          queue.push({ file: entry.file, content: entry.content, mutation });
          added = true;
        }
      }
      if (!added) break;
    }
    if (queue.length === 0) return { status: "no-mutants", killed: 0, survived: [], total: 0, score: null };

    let killed = 0;
    const survived: SurvivedMutant[] = [];
    for (const item of queue) {
      const target = path.join(scratch, item.file);
      await writeFile(target, applyMutation(item.content, item.mutation));
      const passed = await runTests(scratch, options.testCommand, timeoutMs);
      await writeFile(target, item.content);
      if (passed) survived.push({ ...item.mutation, file: item.file });
      else killed++;
    }
    return { status: "completed", killed, survived, total: queue.length, score: killed / queue.length };
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

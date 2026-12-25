import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import type { Files, TaskWorkspace, TestRun } from "./types.js";

const TEST_TIMEOUT_MS = 30_000;
const TEST_NAME = /^(not )?ok \d+ - (.+?)(?: #.*)?$/u;

export function parseTapResults(output: string, code: number | null): TestRun {
  const passed: string[] = [];
  const failed: string[] = [];
  for (const line of output.split("\n")) {
    const match = TEST_NAME.exec(line);
    if (!match) continue;
    (match[1] ? failed : passed).push(match[2] ?? "");
  }
  return { code, passed, failed };
}

/** A private temporary directory per task; `dispose` removes it. */
export async function createDiskWorkspace(): Promise<TaskWorkspace & { dispose(): Promise<void>; root: string }> {
  const root = await mkdtemp(join(tmpdir(), "orvlet-multi-turn-"));
  const inside = (path: string): string => {
    const full = resolve(root, path);
    if (!full.startsWith(root + sep)) throw new Error(`Path escapes the workspace: ${path}`);
    return full;
  };
  return {
    root,
    async read(path) {
      try {
        return await readFile(inside(path), "utf8");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
        throw error;
      }
    },
    async write(files: Files) {
      for (const [path, text] of Object.entries(files)) {
        await mkdir(dirname(inside(path)), { recursive: true });
        await writeFile(inside(path), text);
      }
    },
    runTests() {
      return new Promise<TestRun>((done, reject) => {
        execFile(
          process.execPath,
          ["--test", "--test-reporter=tap"],
          { cwd: root, timeout: TEST_TIMEOUT_MS, env: { PATH: process.env.PATH ?? "" } },
          (error, stdout) => {
            const code = error ? (typeof (error as { code?: unknown }).code === "number" ? ((error as { code: number }).code) : null) : 0;
            if (error && code === null && !stdout) return reject(new Error("The fixture test run did not start.", { cause: error }));
            done(parseTapResults(stdout, code));
          },
        );
      });
    },
    async dispose() {
      await rm(root, { recursive: true, force: true });
    },
  };
}

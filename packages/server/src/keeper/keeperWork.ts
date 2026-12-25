import { execFile } from "node:child_process";

/** True while this process has a child process alive (an agent run or a terminal). */
export function hasLiveChildProcess(pid: number = process.pid): Promise<boolean> {
  return new Promise((resolve) => {
    execFile("pgrep", ["-P", String(pid)], { timeout: 5_000 }, (error, stdout) => {
      // pgrep exits 1 for "no match"; any other failure means we cannot tell, so assume busy.
      if (!error) return resolve(stdout.trim().length > 0);
      const code = (error as { code?: unknown }).code;
      resolve(code === 1 ? false : true);
    });
  });
}

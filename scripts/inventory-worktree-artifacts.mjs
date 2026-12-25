import { execFile, spawn } from "node:child_process";
import { lstat } from "node:fs/promises";
import { promisify } from "node:util";

const gitEnv = { ...process.env, GIT_OPTIONAL_LOCKS: "0" };
const { stdout } = await promisify(execFile)("git", ["worktree", "list", "--porcelain", "-z"], { env: gitEnv });
const entries = stdout.split("\0\0").filter(Boolean);
const report = [];
for (const record of entries.slice(1)) {
  const fields = record.split("\0");
  const path = fields.find(field => field.startsWith("worktree "))?.slice(9);
  const head = fields.find(field => field.startsWith("HEAD "))?.slice(5);
  if (!path || !head) throw new Error("Unrecognized Git worktree listing.");
  const groups = new Map();
  let unreadable = 0;
  let bytes = 0;
  let files = 0;
  const child = spawn("git", ["-C", path, "ls-files", "--others", "--ignored", "--exclude-standard", "-z"], {
    env: gitEnv, stdio: ["ignore", "pipe", "inherit"],
  });
  const done = new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", code => resolve(code === 0));
  });
  let pending = Buffer.alloc(0);
  for await (const chunk of child.stdout) {
    const names = pending.length ? Buffer.concat([pending, chunk]) : chunk;
    let start = 0;
    for (let end = names.indexOf(0); end !== -1; end = names.indexOf(0, start)) {
      const name = names.subarray(start, end);
      start = end + 1;
      try {
        const info = await lstat(Buffer.concat([Buffer.from(path + "/"), name]));
        if (!info.isFile() && !info.isSymbolicLink()) continue;
        const label = name.toString("utf8").split("/")[0];
        groups.set(label, (groups.get(label) ?? 0) + info.size);
        files++;
        bytes += info.size;
      } catch {
        unreadable++;
      }
    }
    pending = Buffer.from(names.subarray(start));
  }
  const complete = await done && !pending.length && unreadable === 0;
  report.push({ path, head, complete, unreadable, files, apparentBytes: bytes,
    groups: Object.fromEntries([...groups].sort((a, b) => b[1] - a[1])) });
}
console.log(JSON.stringify(report, null, 2));
if (report.some(row => !row.complete)) process.exitCode = 1;

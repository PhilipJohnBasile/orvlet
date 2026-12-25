// Row 2224 (live half): two real git worktrees claim distinct blocks and each serves on its
// own claimed base at the same time. Run with:
//   node --test tests/port-block-live.row2224.test.mjs
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { writeFile } from "node:fs/promises";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { claimBlock, listBlocks, releaseBlock } from "../scripts/port-block.mjs";

const exec = promisify(execFile);
const REPO = fileURLToPath(new URL("..", import.meta.url));

const SERVER = `
import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { join } from "node:path";
const label = process.argv[2];
const port = Number(process.argv[3]);
const body = readFileSync(join(process.cwd(), "proof.txt"), "utf8");
const server = createServer((request, response) => {
  response.writeHead(200, { "content-type": "text/plain" });
  response.end(label + ":" + body);
});
server.listen(port, "127.0.0.1", () => console.log("listening " + port));
process.on("SIGTERM", () => server.close(() => process.exit(0)));
`;

async function makeWorktree(parent, name) {
  const path = join(parent, name);
  await exec("git", ["-C", REPO, "worktree", "add", "--detach", "--no-checkout", path, "HEAD"]);
  return path;
}

async function waitForBody(url, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  let lastError;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(url);
      if (response.ok) return await response.text();
      lastError = new Error(`HTTP ${response.status}`);
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw lastError ?? new Error(`no response from ${url}`);
}

test("two real worktrees serve at once on their claimed blocks", { timeout: 60_000 }, async (t) => {
  const parent = await mkdtemp(join(tmpdir(), "orvlet-live-ports-"));
  const registryPath = join(parent, "port-blocks.json");
  const children = [];
  t.after(async () => {
    for (const child of children) {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGTERM");
        await Promise.race([once(child, "exit"), new Promise((resolve) => setTimeout(resolve, 2000))]);
      }
    }
    for (const name of ["wt-a", "wt-b"]) {
      await exec("git", ["-C", REPO, "worktree", "remove", "--force", join(parent, name)]).catch(() => {});
    }
    await rm(parent, { recursive: true, force: true });
  });

  const worktreeA = await makeWorktree(parent, "wt-a");
  const worktreeB = await makeWorktree(parent, "wt-b");
  await writeFile(join(worktreeA, "proof.txt"), "alpha");
  await writeFile(join(worktreeB, "proof.txt"), "beta");
  await writeFile(join(parent, "server.mjs"), SERVER);

  // Both worktrees are real linked git worktrees of this repository.
  const a = claimBlock({ registryPath, worktree: worktreeA, size: 16, pid: process.pid });
  const b = claimBlock({ registryPath, worktree: worktreeB, size: 16, pid: process.pid });
  assert.notEqual(a.entry.base, b.entry.base, "different worktrees claim different blocks");

  const start = (worktree, label, base) =>
    spawn(process.execPath, [join(parent, "server.mjs"), label, String(base)], {
      cwd: worktree,
      stdio: ["ignore", "pipe", "inherit"],
    });
  const childA = start(worktreeA, "A", a.entry.base);
  const childB = start(worktreeB, "B", b.entry.base);
  children.push(childA, childB);

  const [bodyA, bodyB] = await Promise.all([
    waitForBody(`http://127.0.0.1:${a.entry.base}/proof.txt`),
    waitForBody(`http://127.0.0.1:${b.entry.base}/proof.txt`),
  ]);
  assert.equal(bodyA, "A:alpha");
  assert.equal(bodyB, "B:beta");

  // The same worktree keeps its block (sticky) while the other is still live.
  const again = claimBlock({ registryPath, worktree: worktreeA, size: 16, pid: process.pid });
  assert.equal(again.reused, true);
  assert.equal(again.entry.base, a.entry.base);
  assert.equal(listBlocks({ registryPath }).length, 2);

  for (const child of children) {
    child.kill("SIGTERM");
    await once(child, "exit");
  }
  assert.equal(releaseBlock({ registryPath, worktree: worktreeA }), true);
  assert.equal(releaseBlock({ registryPath, worktree: worktreeB }), true);
  assert.equal(listBlocks({ registryPath }).length, 0);
});

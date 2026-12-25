// Run with: pnpm exec tsx --test packages/services/test/commandDryRunHost.test.ts (needs the built CLI)
// specs/command-dry-run.md: the Host's agent service starts the real built agent, which clones a
// temporary Git repository with APFS clonefile, runs a command in the clone under real sandbox-exec
// and reports the change. The original tree is untouched (even by an absolute path in the
// command), the reported diff matches what the command did, and the clone is removed.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import test, { after, before } from "node:test";
import { createOrvletAgentService } from "../src/orvlet-agent/orvletAgentService.js";
import { setDataBaseDir } from "../src/paths.js";

const CLI = resolve(import.meta.dirname, "../../../apps/orvlet-cli/packages/cli/dist/orvlet.cjs");
const skip =
  !existsSync(CLI) || process.platform !== "darwin" || !existsSync("/usr/bin/sandbox-exec")
    ? "needs the built CLI and macOS sandbox-exec"
    : false;
const run = promisify(execFile);

let home: string;
let repo: string;
let service: ReturnType<typeof createOrvletAgentService>;

before(async () => {
  if (skip) return;
  home = await realpath(await mkdtemp(join(tmpdir(), "orvlet-dry-run-host-")));
  repo = join(home, "repo");
  await mkdir(join(repo, "src"), { recursive: true });
  await writeFile(join(repo, "src", "a.txt"), "one\ntwo\n");
  await writeFile(join(repo, "b.txt"), "delete me\n");
  await writeFile(join(repo, "logo.bin"), Buffer.from([0, 1, 2, 3]));
  await run("git", ["init", "-q", repo]);
  await run("git", ["-C", repo, "add", "."]);
  await run("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-q", "-m", "base"]);
  await mkdir(join(home, ".orvlet", "cli"), { recursive: true });
  setDataBaseDir(home);
  service = createOrvletAgentService({
    commandResolver: () => ({
      command: process.execPath,
      args: [CLI, "app-server", "--stdio"],
      cwd: repo,
      env: {
        HOME: home,
        USERPROFILE: home,
        ORVLET_DATA_BASE_DIR: home,
        ORVLET_STORAGE_DIR: join(home, ".orvlet"),
        ORVLET_MANAGED_REQUIREMENTS_FILE: join(home, "absent.json"),
      },
    }),
  });
});

after(async () => {
  if (skip) return;
  await service.disposeAllAndWait();
  setDataBaseDir(null);
  await rm(home, { recursive: true, force: true });
});

async function snapshot(root: string): Promise<Record<string, string>> {
  const files: Record<string, string> = {};
  const walk = async (dir: string, prefix: string) => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      if (entry.name === ".git") continue;
      const path = join(dir, entry.name);
      if (entry.isDirectory()) await walk(path, `${prefix}${entry.name}/`);
      else files[`${prefix}${entry.name}`] = (await readFile(path)).toString("base64");
    }
  };
  await walk(root, "");
  return files;
}

test("a dry run reports the command's changes and leaves the project untouched", { skip, timeout: 180_000 }, async () => {
  const before = await snapshot(repo);
  const head = (await run("git", ["-C", repo, "status", "--porcelain"])).stdout;
  const result = await service.dryRunCommand({
    workspacePath: repo,
    command: [
      "printf 'three\\n' >> src/a.txt",
      "rm b.txt",
      "echo new > c.txt",
      // An absolute path to the original project is refused by the sandbox.
      `echo sneaky > '${join(repo, "src", "a.txt")}' || echo original-protected`,
      "git add -A && git -c user.name=t -c user.email=t@example.invalid commit -q -m dry && echo committed",
    ].join("; "),
  });
  assert.equal(result.ok, true, JSON.stringify(result));
  if (!result.ok) return;
  assert.match(result.stdout, /original-protected/u);
  assert.match(result.stdout, /committed/u, "git works in the clone");
  assert.deepEqual(
    result.changes.map((change) => [change.path, change.status]),
    [
      ["b.txt", "deleted"],
      ["c.txt", "added"],
      ["src/a.txt", "modified"],
    ],
  );
  const modified = result.changes.find((change) => change.path === "src/a.txt")!;
  assert.match(modified.patch ?? "", /^\+three$/mu);
  assert.doesNotMatch(modified.patch ?? "", /sneaky/u);
  assert.match(result.changes.find((change) => change.path === "c.txt")!.patch ?? "", /^\+new$/mu);

  assert.deepEqual(await snapshot(repo), before, "the original files are unchanged");
  assert.equal((await run("git", ["-C", repo, "status", "--porcelain"])).stdout, head);
  assert.equal((await run("git", ["-C", repo, "log", "--oneline"])).stdout.trim().split("\n").length, 1, "no commit reached the original");
  const leftovers = (await readdir(tmpdir())).filter((name) => name.startsWith("orvlet-dry-run-") && !name.startsWith("orvlet-dry-run-host-"));
  assert.deepEqual(leftovers, [], "the clone was removed");
});

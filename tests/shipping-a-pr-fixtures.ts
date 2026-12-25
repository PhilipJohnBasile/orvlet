// Fixtures for the shipping-a-pr skill tests: a fake `gh` on a temporary PATH and local bare remotes.
// Nothing here talks to a real remote or to GitHub.
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

export const SKILL_DIR = resolve(import.meta.dirname, "..", "apps", "orvlet-cli", "packages", "orvlet-guide-plugin", "skills", "shipping-a-pr");

const FAKE_GH = `#!/usr/bin/env node
const fs = require("node:fs");
const dir = process.env.FAKE_GH_DIR;
const args = process.argv.slice(2);
fs.appendFileSync(dir + "/calls.log", JSON.stringify(args) + "\\n");
const statePath = dir + "/state.json";
const state = JSON.parse(fs.readFileSync(statePath, "utf8"));
const save = () => fs.writeFileSync(statePath, JSON.stringify(state));
const pick = (list, key) => {
  state.counters = state.counters || {};
  const index = Math.min(state.counters[key] || 0, list.length - 1);
  state.counters[key] = (state.counters[key] || 0) + 1;
  save();
  return list[index];
};
const key = args.slice(0, 2).join(" ");
if (key === "pr view") {
  const view = { ...pick(state.views, "view"), body: state.body };
  const wanted = args[args.indexOf("--json") + 1].split(",");
  console.log(JSON.stringify(Object.fromEntries(wanted.map((name) => [name, view[name]]))));
} else if (key === "pr checks") {
  const checks = pick(state.checks, "checks");
  console.log(JSON.stringify(checks));
  process.exit(checks.some((c) => c.bucket === "fail") ? 1 : checks.some((c) => c.bucket === "pending") ? 8 : 0);
} else if (key === "pr edit") {
  state.body = fs.readFileSync(args[args.indexOf("--body-file") + 1], "utf8");
  save();
} else if (key === "repo view") {
  console.log(JSON.stringify({ nameWithOwner: state.repo }));
} else {
  console.error("fake gh: unsupported " + args.join(" "));
  process.exit(64);
}
`;

export interface FakeGh {
  readonly dir: string;
  readonly bin: string;
  readonly env: NodeJS.ProcessEnv;
  calls(): string[][];
  state(): { body?: string; counters?: Record<string, number> };
}

export function makeFakeGh(state: Record<string, unknown>): FakeGh {
  const dir = mkdtempSync(join(tmpdir(), "orvlet-fake-gh-"));
  const bin = join(dir, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "gh"), FAKE_GH);
  chmodSync(join(bin, "gh"), 0o755);
  writeFileSync(join(dir, "state.json"), JSON.stringify(state));
  writeFileSync(join(dir, "calls.log"), "");
  return {
    dir,
    bin: join(bin, "gh"),
    env: { ...process.env, FAKE_GH_DIR: dir, PATH: `${bin}:${process.env.PATH}` },
    calls: () => readFileSync(join(dir, "calls.log"), "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)),
    state: () => JSON.parse(readFileSync(join(dir, "state.json"), "utf8")),
  };
}

export function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, GIT_EDITOR: "true", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.test", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.test", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" },
  }).trim();
}

export function makeRepoWithBareRemote(): { root: string; work: string; remote: string } {
  const root = mkdtempSync(join(tmpdir(), "orvlet-ship-"));
  const remote = join(root, "remote.git");
  const work = join(root, "work");
  git(root, "init", "--bare", "-b", "main", remote);
  git(root, "init", "-b", "main", work);
  git(work, "remote", "add", "origin", remote);
  writeFileSync(join(work, "README.md"), "base\n");
  git(work, "add", "README.md");
  git(work, "commit", "-m", "base");
  git(work, "push", "-u", "origin", "main");
  return { root, work, remote };
}

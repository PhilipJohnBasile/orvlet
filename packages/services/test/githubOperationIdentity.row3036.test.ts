import assert from "node:assert/strict";
import test from "node:test";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createGitHubService, type ProcessResult } from "../src/git/githubService.ts";
import { createForgeService } from "../src/git/forge/forgeService.ts";
import { createMemoryForgeSettingsStore } from "../src/git/forge/forgeAuth.ts";
import type { GitCommandProvider } from "../src/git/providers/gitCommandProvider.ts";

const result = (stdout = "", exitCode = 0): ProcessResult => ({ stdout, stderr: "", exitCode, notFound: false, timedOut: false });
const request = { workspacePath: "/synthetic/row3036", sigil: "@" as const, query: "account" };
function fixture(hooks: { version?: () => Promise<void> | void; user?: () => Promise<void> | void; load?: () => Promise<void> | void; directory?: string; command?: (args: string[]) => Promise<ProcessResult | undefined> } = {}) {
  const records = new Map([["github:token:github.com", "account-A"], ["forge:github:token:github.com", "legacy-account"], ["github:token:other.test", "other-account"]]);
  let unreadable = false;
  let cliOutput = "Logged in to github.com account chosen\nLogged in to github.com account other";
  const effects: Array<{ url?: string; args?: string[]; token?: string | null }> = [];
  const settings = createMemoryForgeSettingsStore();
  const store = { load: async (key: string) => { if (unreadable) throw new Error("private-locked-detail"); const value = records.get(key) ?? null; await hooks.load?.(); return value; },
    save: async (key: string, value: string) => { records.set(key, value); }, delete: async (key: string) => { records.delete(key); } };
  const git = { run: async ({ args }: { args: string[] }) => ({ ...result(), stdout: args[0] === "rev-parse" ? hooks.directory ?? request.workspacePath
    : args[0] === "symbolic-ref" ? "main" : args[0] === "remote" ? "https://github.com/org/repo.git" : args[0] === "config" && args.at(-1)?.endsWith(".remote") ? "origin" : "" }) } as unknown as GitCommandProvider;
  const run = async (_command: string, args: string[], options: { env: NodeJS.ProcessEnv }) => {
    effects.push({ args, token: options.env.GH_TOKEN ?? options.env.GH_ENTERPRISE_TOKEN ?? null });
    const override = await hooks.command?.(args);
    if (override) return override;
    if (args[0] === "--version") { if (hooks.version) await hooks.version(); else records.set("github:token:github.com", "account-B"); return result("gh version fixture"); }
    if (args[0] === "auth" && args[1] === "status") return result(cliOutput);
    if (args[0] === "auth" && args[1] === "token") return result("chosen-cli-token");
    if (args[0] === "repo" && args[1] === "create") return result("https://github.com/chosen/new-repo");
    return result("[]");
  };
  const fetcher: typeof fetch = async (input, init) => {
    const url = String(input); const token = new Headers(init?.headers).get("Authorization");
    effects.push({ url, token });
    if (url.endsWith("/user")) await hooks.user?.();
    return Response.json(url.endsWith("/user") ? { login: token?.replace("Bearer ", "") }
      : url.includes("collaborators") ? [{ login: token?.replace("Bearer ", "") }] : []);
  };
  const env = () => ({ GITHUB_TOKEN: "environment-account", GH_TOKEN: "competing-account" });
  const github = createGitHubService({ credentialStore: store, gitCommandProvider: git, env, run, fetch: fetcher });
  const forge = createForgeService({ githubService: github, credentialStore: store, settings, gitCommandProvider: git, env, run, fetch: fetcher });
  return { github, forge, records, effects, settings, store, git, env, run, fetcher, locked: (value = true) => { unreadable = value; }, cli: (value: string) => { cliOutput = value; } };
}


test("CLI probe cannot retarget a later write to a newly saved account", async () => {
  const f = fixture();
  f.records.delete("github:token:github.com");
  await f.settings.save({ hosts: { "github:github.com": { account: "chosen" } } });
  const outcome = await f.github.createPrivateRepository({ workspacePath: request.workspacePath, name: "new-repo" });
  assert.equal(outcome.ok, false);
  assert.equal(f.effects.some(effect => effect.args?.[0] === "repo"), false);
});

test("saved REST admission cannot fall back to a different CLI identity", async () => {
  let changed = false;
  const f = fixture({ load: async () => {
    if (changed) return;
    changed = true;
    f.records.delete("github:token:github.com");
    await f.settings.save({ hosts: { "github:github.com": { account: "chosen" } } });
  } });
  const outcome = await f.github.referenceSuggestions(request);
  assert.equal(outcome.ok, false);
  assert.equal(f.effects.some(effect => effect.url?.includes("collaborators")), false);
  assert.equal(f.effects.some(effect => effect.args?.[1] === "token"), false);
});

test("a fresh explicit operation may use the new selection after a refusal", async () => {
  const f = fixture();
  f.records.delete("github:token:github.com");
  await f.settings.save({ hosts: { "github:github.com": { account: "chosen" } } });
  assert.equal((await f.github.createPrivateRepository({ workspacePath: request.workspacePath, name: "first" })).ok, false);
  f.effects.length = 0;
  assert.equal((await f.github.createPrivateRepository({ workspacePath: request.workspacePath, name: "second" })).ok, true);
  assert.equal(f.effects.find(effect => effect.args?.[0] === "repo")?.token, "account-B");
});

test("concurrent operations do not share an admitted identity", async () => {
  let release!: () => void;
  let entered!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const started = new Promise<void>(resolve => { entered = resolve; });
  let probes = 0;
  const f = fixture({ version: async () => { if (++probes === 1) { entered(); await held; } } });
  const first = f.github.createPrivateRepository({ workspacePath: request.workspacePath, name: "first" });
  await started;
  f.records.set("github:token:github.com", "account-B");
  const second = await f.github.createPrivateRepository({ workspacePath: request.workspacePath, name: "second" });
  release();
  assert.equal(second.ok, true);
  assert.equal((await first).ok, false);
  assert.deepEqual(f.effects.filter(effect => effect.args?.[0] === "repo").map(effect => effect.token), ["account-B"]);
});


test("CLI auth failure cannot retry a read through a newly selected saved account", async t => {
  const directory = await mkdtemp(join(tmpdir(), "github-auth-operation-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await promisify(execFile)("git", ["init", "-q", directory], {
    env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
  });
  let attempted = false;
  const f = fixture({ directory, version: () => {}, command: async args => {
    if (args[0] !== "pr" || args[1] !== "list") return undefined;
    attempted = true;
    f.records.set("github:token:github.com", "account-B");
    return { ...result("", 1), stderr: "not logged in; run gh auth login" };
  } });
  f.records.delete("github:token:github.com");
  await f.settings.save({ hosts: { "github:github.com": { account: "chosen" } } });
  const outcome = await f.github.listPullRequests({ workspacePath: directory });
  assert.equal(attempted, true);
  assert.equal(outcome.ok, false);
  assert.equal(f.effects.some(effect => effect.url?.includes("/repos/")), false);
});


test("standalone canonical owner fences a saved account change before its write", async () => {
  const f = fixture();
  const standalone = createGitHubService({ credentialStore: f.store, gitCommandProvider: f.git, env: f.env, run: f.run, fetch: f.fetcher });
  const outcome = await standalone.createPrivateRepository({ workspacePath: request.workspacePath, name: "new-repo" });
  assert.equal(outcome.ok, false);
  assert.equal(f.effects.some(effect => effect.args?.[0] === "repo"), false);
});

test("standalone REST owner checks captured credentials before delivery", async () => {
  let changed = false;
  const f = fixture({ load: () => {
    if (!changed) { changed = true; f.records.set("github:token:github.com", "account-B"); }
  } });
  const standalone = createGitHubService({ credentialStore: f.store, gitCommandProvider: f.git, env: f.env, run: f.run, fetch: f.fetcher });
  const outcome = await standalone.referenceSuggestions(request);
  assert.equal(outcome.ok, false);
  assert.equal(f.effects.some(effect => effect.url?.includes("collaborators")), false);
});

import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createGitHubService, type ProcessResult } from "../src/git/githubService.ts";
import { createForgeService } from "../src/git/forge/forgeService.ts";
import { createFileForgeSettingsStore, createForgeAuth, createMemoryForgeSettingsStore } from "../src/git/forge/forgeAuth.ts";
import type { GitCommandProvider } from "../src/git/providers/gitCommandProvider.ts";

const result = (stdout = "", exitCode = 0): ProcessResult => ({ stdout, stderr: "", exitCode, notFound: false, timedOut: false });
const request = { workspacePath: "/synthetic/row3036", sigil: "@" as const, query: "account" };
function fixture() {
  const records = new Map([["github:token:github.com", "account-A"], ["forge:github:token:github.com", "legacy-account"], ["github:token:other.test", "other-account"]]);
  let unreadable = false;
  let cliOutput = "Logged in to github.com account chosen\nLogged in to github.com account other";
  const effects: Array<{ url?: string; args?: string[]; token?: string | null }> = [];
  const settings = createMemoryForgeSettingsStore();
  const store = { load: async (key: string) => { if (unreadable) throw new Error("private-locked-detail"); return records.get(key) ?? null; },
    save: async (key: string, value: string) => { records.set(key, value); }, delete: async (key: string) => { records.delete(key); } };
  const git = { run: async ({ args }: { args: string[] }) => ({ ...result(), stdout: args[0] === "rev-parse" ? request.workspacePath
    : args[0] === "symbolic-ref" ? "main" : args[0] === "remote" ? "https://github.com/org/repo.git" : args[0] === "config" && args.at(-1)?.endsWith(".remote") ? "origin" : "" }) } as unknown as GitCommandProvider;
  const run = async (_command: string, args: string[], options: { env: NodeJS.ProcessEnv }) => {
    effects.push({ args, token: options.env.GH_TOKEN ?? options.env.GH_ENTERPRISE_TOKEN ?? null });
    if (args[0] === "auth" && args[1] === "status") return result(cliOutput);
    if (args[0] === "auth" && args[1] === "token") return result("chosen-cli-token");
    if (args[0] === "repo" && args[1] === "create") return result("https://github.com/chosen/new-repo");
    return result("[]");
  };
  const fetcher: typeof fetch = async (input, init) => {
    const url = String(input); const token = new Headers(init?.headers).get("Authorization");
    effects.push({ url, token });
    return Response.json(url.endsWith("/user") ? { login: token?.replace("Bearer ", "") }
      : url.includes("collaborators") ? [{ login: token?.replace("Bearer ", "") }] : []);
  };
  const env = () => ({ GITHUB_TOKEN: "environment-account", GH_TOKEN: "competing-account" });
  const github = createGitHubService({ credentialStore: store, gitCommandProvider: git, env, run, fetch: fetcher });
  const forge = createForgeService({ githubService: github, credentialStore: store, settings, gitCommandProvider: git, env, run, fetch: fetcher });
  return { github, forge, records, effects, settings, store, git, env, run, fetcher, locked: (value = true) => { unreadable = value; }, cli: (value: string) => { cliOutput = value; } };
}

test("public save selects canonical B for displayed identity, references and ordinary GitHub list; clear preserves legacy and other host", async () => {
  const f = fixture();
  const saved = await f.forge.saveToken({ kind: "github", host: "github.com", token: "account-B" });
  assert.equal(saved.ok && saved.value.account, "account-B");
  assert.equal(f.records.get("github:token:github.com"), "account-B");
  assert.equal((await f.forge.referenceSuggestions(request)).ok, true);
  assert.equal((await f.github.listPullRequests({ workspacePath: request.workspacePath })).ok, true);
  assert.ok(f.effects.filter(e => e.url?.includes("/repos/")).every(e => e.token === "Bearer account-B"));
  assert.equal(f.effects.some(e => e.args), false, "saved token outranks CLI without probes");
  await f.forge.clearToken({ kind: "github", host: "github.com" });
  assert.equal(f.records.has("github:token:github.com"), false);
  assert.equal(f.records.get("forge:github:token:github.com"), "legacy-account");
  assert.equal(f.records.get("github:token:other.test"), "other-account");
  assert.equal((await f.github.getStatus({ workspacePath: request.workspacePath })).ok, true);
});

test("off and unreadable credentials refuse all representative paths including a prior successful cached list", async () => {
  for (const failure of ["off", "locked", "policy"] as const) {
    const f = fixture();
    assert.equal((await f.github.listPullRequests({ workspacePath: request.workspacePath })).ok, true);
    if (failure === "off") await f.settings.save({ hosts: { "github:github.com": { enabled: false } } });
    else if (failure === "locked") f.locked();
    else f.settings.load = async () => { throw new Error("Policy unavailable"); };
    f.effects.length = 0;
    const outcomes = [
      await f.github.listPullRequests({ workspacePath: request.workspacePath }),
      await f.forge.referenceSuggestions(request),
      await f.github.viewRemoteItem({ url: "https://github.com/org/repo/issues/1" }),
      await f.github.createPrivateRepository({ workspacePath: request.workspacePath, name: "new-repo" }),
      await f.github.probeAuth({ workspacePath: request.workspacePath }),
      await f.github.checkoutPullRequestHead({ worktreePath: request.workspacePath, repository: { host: "github.com", owner: "org", repo: "repo", remoteName: "origin" }, number: 1 }),
    ];
    assert.ok(outcomes.every(outcome => !outcome.ok), failure);
    assert.deepEqual(f.effects, [], `${failure}: no CLI or network effect`);
  }
});

test("canonical absence permits opted environment token while CLI-only commands receive exactly selected token", async () => {
  const f = fixture(); f.records.delete("github:token:github.com");
  await f.settings.save({ hosts: { "github:github.com": { allowEnvToken: true } } });
  assert.equal((await f.github.listPullRequests({ workspacePath: request.workspacePath })).ok, true);
  assert.ok(f.effects.filter(e => e.url?.includes("/repos/")).every(e => e.token === "Bearer environment-account"));
  assert.equal((await f.github.createPrivateRepository({ workspacePath: request.workspacePath, name: "new-repo" })).ok, true);
  assert.ok(f.effects.filter(e => e.args).every(e => e.token === "environment-account"));
});

test("explicit selected CLI account cannot silently switch when unavailable", async () => {
  const f = fixture(); f.records.delete("github:token:github.com");
  await f.settings.save({ hosts: { "github:github.com": { account: "missing" } } });
  const status = await f.forge.hostStatus({ kind: "github", host: "github.com" });
  assert.equal(status.ok && status.value.method, "none");
  f.effects.length = 0;
  assert.equal((await f.github.createPrivateRepository({ workspacePath: request.workspacePath, name: "new-repo" })).ok, false);
  assert.equal((await f.github.viewRemoteItem({ url: "https://github.com/org/repo/issues/1" })).ok, false);
  assert.ok(f.effects.every(e => e.args?.[0] === "auth" && e.args?.[1] === "status"));
  assert.ok(f.effects.every(e => e.token === null), "ambient token overrides stripped");
});

test("available selected CLI account is applied without changing the CLI login", async () => {
  const f = fixture(); f.records.delete("github:token:github.com");
  await f.settings.save({ hosts: { "github:github.com": { account: "chosen" } } });
  assert.equal((await f.github.createPrivateRepository({ workspacePath: request.workspacePath, name: "new-repo" })).ok, true);
  const tokenReads = f.effects.filter(e => e.args?.[1] === "token");
  assert.ok(tokenReads.length > 0);
  assert.ok(tokenReads.every(e => e.args?.includes("--user") && e.args?.at(-1) === "chosen"));
  assert.equal(f.effects.find(e => e.args?.[0] === "repo")?.token, "chosen-cli-token");
  assert.equal(f.effects.some(e => e.args?.[1] === "switch"), false);
});

test("policy file absence defaults, malformed and unreadable files refuse rather than enable hosts", async () => {
  const dir = await mkdtemp(join(tmpdir(), "row3036-policy-"));
  const path = join(dir, "policy.json"); const store = createFileForgeSettingsStore(path);
  assert.deepEqual(await store.load(), { hosts: {} });
  for (const content of ["{", "null", '{"hosts":[]}', '{"hosts":{"github:github.com":{"enabled":"false"}}}', '{"hosts":{"github:github.com":null}}']) {
    await writeFile(path, content); await assert.rejects(store.load(), /policy could not be read/u);
  }
  await assert.rejects(createFileForgeSettingsStore(dir).load(), /policy could not be read/u);
});

test("generic forge missing selected account also refuses fallback", async () => {
  const auth = createForgeAuth({ settings: createMemoryForgeSettingsStore({ hosts: { "gitea:forge.test": { account: "missing" } } }),
    env: () => ({}), run: async () => result(JSON.stringify([{ user: "other", url: "https://forge.test" }])) });
  const selected = await auth.resolve("gitea", "forge.test");
  assert.equal(selected.status.method, "none"); assert.equal(selected.status.account, null);
});


test("canonical credential-backed cache admission refuses a lock even without a composed forge policy", async () => {
  const f = fixture();
  const standalone = createGitHubService({ credentialStore: f.store, gitCommandProvider: f.git, env: f.env, run: f.run, fetch: f.fetcher });
  assert.equal((await standalone.listPullRequests({ workspacePath: request.workspacePath })).ok, true);
  f.effects.length = 0; f.locked();
  assert.equal((await standalone.listPullRequests({ workspacePath: request.workspacePath })).ok, false);
  assert.deepEqual(f.effects, []);
});

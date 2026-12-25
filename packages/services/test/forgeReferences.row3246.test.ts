// Loopback HTTP and synthetic command peers only. No installed forge/agent binary is used.
import assert from "node:assert/strict";
import test from "node:test";
import { createServer } from "node:http";
import { mkdtemp, writeFile, chmod, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ForgeKind, ForgeReferenceRequest } from "@orvlet/shared";
import { forgeReferenceRequestSchema } from "@orvlet/shared";
import { searchForgeReferences, supportsForgeReference } from "../src/git/forge/forgeReferences.js";
import { createForgeService } from "../src/git/forge/forgeService.js";
import { createGitHubService } from "../src/git/githubService.js";
import { createForgeAuth, createMemoryForgeSettingsStore } from "../src/git/forge/forgeAuth.js";
import { parseForgeRemote } from "../src/git/forge/forgeRemote.js";
import type { ForgeContext } from "../src/git/forge/forgeProvider.js";
import type { GitCommandProvider } from "../src/git/providers/gitCommandProvider.js";

const request = (sigil: "@" | "#" | "!", query: string): ForgeReferenceRequest => ({ workspacePath: "/fixture", sigil, query });
const processResult = (value: unknown) => ({ stdout: JSON.stringify(value), stderr: "", exitCode: 0, notFound: false, timedOut: false });

function context(kind: ForgeKind, remote = "https://gitlab.test/group/sub/repo"): ForgeContext {
  return {
    remote: parseForgeRemote(remote)!, cwd: "/fixture", kind,
    auth: { token: null, email: null, cli: "glab", status: { kind, host: "gitlab.test", enabled: true, method: "cli", account: "ada", accounts: ["ada"],
      tokenSaved: false, envVar: null, envTokenAllowed: false, cli: "glab", cliInstalled: true, detail: "Synthetic" } },
    authService: createForgeAuth({ env: () => ({}), run: async () => { throw new Error("Unexpected discovery"); } }),
    fetch: async () => { throw new Error("Unexpected external fetch"); },
    run: async () => { throw new Error("Unexpected command"); },
  };
}

test("GitLab uses bounded project members/issues/MRs, direct numeric IDs, read-only CLI and runtime validation", async () => {
  const ctx = context("gitlab");
  const calls: string[][] = [];
  ctx.run = async (command, args, options) => {
    assert.equal(command, "glab"); assert.equal(options?.cwd, "/fixture");
    assert.equal(options?.env?.GITLAB_HOST, "gitlab.test");
    assert.deepEqual(args.slice(0, 3), ["api", "--method", "GET"]); calls.push(args);
    const path = args[3]!;
    assert.match(path, /^projects\/group%2Fsub%2Frepo\//u);
    if (path.includes("members")) return processResult([{ username: "ada", name: "Ada" }]);
    if (path.endsWith("/125")) return processResult({ iid: 125, title: "Beyond first page" });
    return processResult([{ iid: 5, title: "fix build" }]);
  };
  assert.deepEqual(await searchForgeReferences(ctx, request("@", "ad")), [{ token: "@ada", label: "ada · Ada" }]);
  assert.deepEqual(await searchForgeReferences(ctx, request("#", "125")), [{ token: "#125", label: "#125 Beyond first page" }]);
  assert.deepEqual(await searchForgeReferences(ctx, request("!", "fix")), [{ token: "!5", label: "!5 fix build" }]);
  assert.match(calls[0]![3]!, /members\/all\?query=ad&per_page=20/u);
  assert.match(calls[2]![3]!, /merge_requests\?search=fix&in=title&per_page=20/u);
  ctx.run = async () => processResult([{ username: "ada\nmalformed" }]);
  // The service's public response schema rejects malformed insertion tokens.
  const serviceSchema = await import("@orvlet/shared");
  assert.equal(serviceSchema.forgeReferenceSuggestionsSchema.safeParse(await searchForgeReferences(ctx, request("@", "ad"))).success, false);
  ctx.run = async () => processResult({ message: "unexpected object" });
  await assert.rejects(searchForgeReferences(ctx, request("!", "fix")));
});

test("Forgejo token searches use one loopback repository page, cap results, preserve subpath and reject source errors", async () => {
  const paths: string[] = [];
  let body: unknown = Array.from({ length: 20 }, (_, index) => ({ login: `ada${index}` }));
  let status = 200;
  const server = createServer((req, res) => {
    paths.push(req.url!); assert.equal(req.method, "GET"); assert.equal(req.headers.authorization, "token fixture-only");
    res.writeHead(status, { "Content-Type": "application/json" }); res.end(JSON.stringify(body));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address(); assert.ok(address && typeof address === "object");
  const ctx = context("forgejo", `http://127.0.0.1:${address.port}/forgejo/owner/repo`);
  ctx.auth.token = "fixture-only"; ctx.auth.status.method = "saved-token"; ctx.fetch = fetch;
  try {
    const found = await searchForgeReferences(ctx, request("@", "ad")); assert.equal(found.length, 10);
    assert.equal(paths.length, 1); assert.match(paths[0]!, /^\/forgejo\/api\/v1\/repos\/owner\/repo\/collaborators\?/u);
    body = { number: 125, title: "An issue" };
    assert.deepEqual(await searchForgeReferences(ctx, request("#", "125")), [{ token: "#125", label: "#125 An issue" }]);
    assert.equal(paths[1], "/forgejo/api/v1/repos/owner/repo/issues/125");
    status = 503; body = { message: "Synthetic outage" };
    await assert.rejects(searchForgeReferences(ctx, request("@", "ad")), /503/u);
    assert.equal(paths.length, 3, "no retry");
    status = 200; body = Array.from({ length: 21 }, () => ({ login: "ada" }));
    await assert.rejects(searchForgeReferences(ctx, request("@", "ad")), /Too big/u);
  } finally { await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())); }
});

test("GitHub reads repository collaborators and issue/PR references; tea respects the selected exact-server login", async () => {
  const ctx = context("github", "https://github.test/org/repo");
  ctx.run = async (_command, args) => {
    assert.deepEqual(args.slice(0, 6), ["api", "--hostname", "github.test", "--method", "GET", "repos/org/repo/issues/125"]);
    return processResult({ number: 125, title: "A pull request" });
  };
  assert.deepEqual(await searchForgeReferences(ctx, request("#", "125")), [{ token: "#125", label: "#125 A pull request" }]);
  ctx.kind = "gitea"; ctx.remote = parseForgeRemote("https://gitea.test/base/o/r")!;
  ctx.auth.status.account = "chosen";
  const calls: string[][] = [];
  ctx.run = async (command, args) => {
    assert.equal(command, "tea"); calls.push(args);
    if (args[0] === "login") return processResult([
      { name: "wrong-server", url: "https://other.test/base", user: "chosen" },
      { name: "default", url: "https://gitea.test/base", user: "other" },
      { name: "selected", url: "https://gitea.test/base", user: "chosen" },
    ]);
    assert.deepEqual(args.slice(0, 5), ["api", "--login", "selected", "-X", "GET"]);
    assert.match(args[5]!, /^\/api\/v1\/repos\/o\/r\/collaborators/u);
    return processResult([{ login: "ada" }]);
  };
  assert.equal((await searchForgeReferences(ctx, request("@", "ad")))[0]?.token, "@ada");
  assert.equal(calls.length, 2);
});

test("public forge owner validates queries, scopes to configured remote, refuses remote identities and unsupported sigils", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-row3246-"));
  const script = join(dir, "synthetic-cli");
  // All configured command names point to this disposable peer, including auth probes.
  await writeFile(script, `#!${process.execPath}\nconst a=process.argv.slice(2);\nif(a[0]==='auth') console.log('Logged in to gitlab.test as ada');\nelse if(a[0]==='api' && a.includes('GET')) console.log(JSON.stringify([{username:'ada',name:'Ada'}]));\nelse process.exit(9);\n`);
  await chmod(script, 0o755);
  let remote = "https://gitlab.test/group/repo";
  const gitCalls: string[][] = [];
  const git = { run: async ({ args }: { args: string[] }) => {
    gitCalls.push(args);
    const stdout = args[0] === "rev-parse" ? dir : args[0] === "symbolic-ref" ? "main" : args[0] === "config" ? "origin" : remote;
    return { ...processResult(null), stdout };
  } } as unknown as GitCommandProvider;
  const commands = { gh: script, glab: script, fj: script, tea: script, az: script, cafe: script };
  const service = createForgeService({ gitCommandProvider: git, commands, settings: createMemoryForgeSettingsStore(), env: () => ({}),
    fetch: async () => { throw new Error("External network forbidden"); } });
  try {
    assert.deepEqual(await service.referenceSuggestions(request("@", "ad")), { ok: true, value: [{ token: "@ada", label: "ada · Ada" }] });
    assert.ok(gitCalls.some((args) => args.join(" ") === "remote get-url -- origin"));
    assert.equal(forgeReferenceRequestSchema.safeParse(request("@", "bad query")).success, false);
    const invalid = await service.referenceSuggestions(request("@", "-x;curl")); assert.equal(invalid.ok, false);
    const remoteResult = await service.referenceSuggestions({ ...request("@", "ad"), workspaceIdentity: "remote:ssh:other:/fixture" });
    assert.equal(remoteResult.ok, false); if (!remoteResult.ok) assert.equal(remoteResult.error.code, "unsupported");
    remote = "https://github.com/group/repo";
    assert.deepEqual(await service.referenceSuggestions(request("!", "5")), { ok: true, value: [] });
    for (const kind of ["bitbucket", "azure-devops", "gitcafe"] as const) assert.equal(supportsForgeReference(kind, "@"), false);
    assert.equal(supportsForgeReference("gitlab", "!"), true);
    assert.equal(supportsForgeReference("gitea", "!"), false);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("public completion shares the GitHub UI token owner and clear path without authenticated gh", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-row3246-github-auth-"));
  const script = join(dir, "no-login");
  await writeFile(script, `#!${process.execPath}\nprocess.exit(1);\n`); await chmod(script, 0o755);
  const secrets = new Map<string, string>();
  const store = { load: async (key: string) => secrets.get(key) ?? null,
    save: async (key: string, value: string) => { secrets.set(key, value); }, delete: async (key: string) => { secrets.delete(key); } };
  const git = { run: async ({ args }: { args: string[] }) => ({ ...processResult(null),
    stdout: args[0] === "rev-parse" ? dir : args[0] === "symbolic-ref" ? "main" : args[0] === "config" ? "origin" : "https://github.com/org/repo" }) } as unknown as GitCommandProvider;
  const env = () => ({ GH_TOKEN: "unselected-environment-credential", GITHUB_TOKEN: "explicit-environment-credential" });
  let requests = 0;
  let expectedToken = "saved-ui-credential";
  const fetcher: typeof fetch = async (url, init) => {
    requests++;
    // The generic owner's optional token-identity lookup uses the same selected credential.
    if (String(url).endsWith("/user")) return new Response(JSON.stringify({ login: "ada" }), { status: 200 });
    assert.match(String(url), /^https:\/\/api\.github\.com\/repos\/org\/repo\/collaborators\?/u);
    assert.equal(new Headers(init?.headers).get("Authorization"), `Bearer ${expectedToken}`);
    return new Response(JSON.stringify([{ login: "ada" }]), { status: 200 });
  };
  const github = createGitHubService({ credentialStore: store, gitCommandProvider: git, ghCommand: script, env, fetch: fetcher });
  const forge = createForgeService({ githubService: github, credentialStore: store, gitCommandProvider: git,
    commands: { gh: script }, env, fetch: fetcher });
  try {
    assert.equal((await github.saveToken({ workspacePath: dir, host: "github.com", token: "saved-ui-credential" })).ok, true);
    assert.deepEqual([...secrets.keys()], ["github:token:github.com"]);
    assert.deepEqual(await forge.referenceSuggestions({ workspacePath: dir, sigil: "@", query: "ad" }),
      { ok: true, value: [{ token: "@ada", label: "ada" }] });
    assert.equal(requests, 2, "canonical saved-token identity and repository reads use the same credential");
    assert.equal((await github.clearToken({ workspacePath: dir, host: "github.com" })).ok, true);
    assert.equal((await forge.referenceSuggestions({ workspacePath: dir, sigil: "@", query: "ad" })).ok, false);
    assert.equal(requests, 2, "clearing the shared owner cannot reuse a token or ambient fallback");
    assert.equal(secrets.size, 0);
    expectedToken = "explicit-environment-credential";
    const enabled = createForgeService({ githubService: github, credentialStore: store, gitCommandProvider: git,
      commands: { gh: script }, env, fetch: fetcher,
      settings: createMemoryForgeSettingsStore({ hosts: { "github:github.com": { allowEnvToken: true } } }) });
    assert.equal((await enabled.referenceSuggestions({ workspacePath: dir, sigil: "@", query: "ad" })).ok, true);
    assert.equal(requests, 4, "one selected-token identity read and one bounded repository read");
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("completion and auth probes strip competing environment credentials and inject only selected tokens", async () => {
  const ambient = { GH_TOKEN: "unselected-github", GH_ENTERPRISE_TOKEN: "unselected-enterprise", GITLAB_TOKEN: "unselected-gitlab" };
  for (const kind of ["github", "gitlab"] as const) {
    const auth = createForgeAuth({ env: () => ambient, run: async (_command, _args, env) => {
      for (const key of Object.keys(ambient)) assert.equal(env[key], undefined);
      return { ...processResult(null), stdout: kind === "github" ? "Logged in to github.com account ada" : "Logged in to gitlab.test as ada" };
    } });
    assert.equal((await auth.resolve(kind, kind === "github" ? "github.com" : "gitlab.test")).status.method, "cli");
  }
  const ctx = context("gitlab");
  ctx.authService = createForgeAuth({ env: () => ambient });
  for (const [method, token] of [["cli", null], ["env-token", "selected-environment"], ["saved-token", "selected-saved"]] as const) {
    ctx.auth.status.method = method; ctx.auth.token = token;
    ctx.run = async (_command, _args, options) => {
      assert.equal(options?.env?.GH_TOKEN, undefined);
      assert.equal(options?.env?.GH_ENTERPRISE_TOKEN, undefined);
      assert.equal(options?.env?.GITLAB_TOKEN, token ?? undefined);
      return processResult([{ username: "ada" }]);
    };
    assert.equal((await searchForgeReferences(ctx, request("@", "ad")))[0]?.token, "@ada");
  }
});

test("a named Forgejo account cannot fall back to another exact-server tea login", async () => {
  const ctx = context("forgejo", "https://forge.test/o/r");ctx.auth.status.account = "chosen";
  let matchingAccount = false, apiCalls = 0;
  ctx.run = async (_command, args) => {
    if (args[0] === "login") return processResult([{ name: "chosen", url: "https://forge.test", user: "other" },
      ...(matchingAccount ? [{ name: "chosen-login", url: "https://forge.test", user: "chosen" }] : [])]);
    apiCalls++; assert.equal(args[2], "chosen-login");return processResult([{ login: "ada" }]);
  };
  await assert.rejects(searchForgeReferences(ctx, request("@", "ad")), /No tea login/u);
  assert.equal(apiCalls, 0);
  matchingAccount = true;
  assert.equal((await searchForgeReferences(ctx, request("@", "ad")))[0]?.token, "@ada");assert.equal(apiCalls, 1);
});

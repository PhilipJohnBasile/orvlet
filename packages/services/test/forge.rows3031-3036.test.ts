// specs/source-control-forges.md: fake CLIs and a local HTTP stub only. Real-server proofs live in the row receipts.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync } from "node:fs";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createForgeAuth, createMemoryForgeSettingsStore, forgeTokenKey, type ForgeCredentialStore } from "../src/git/forge/forgeAuth.js";
import { createForgeService, offeredActions } from "../src/git/forge/forgeService.js";
import { detectForgeKind, parseForgePullRequestUrl, parseForgeRemote } from "../src/git/forge/forgeRemote.js";
import { createGitCommandProvider } from "../src/git/providers/gitCommandProvider.js";

function memoryCredentials(): ForgeCredentialStore & { map: Map<string, string> } {
  const map = new Map<string, string>();
  return {
    map,
    load: async (key) => map.get(key) ?? null,
    save: async (key, value) => { map.set(key, value); },
    delete: async (key) => { map.delete(key); },
  };
}

async function repoWithRemote(remote: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-forge-"));
  execFileSync("git", ["init", "-q", "-b", "main", dir]);
  execFileSync("git", ["-C", dir, "remote", "add", "origin", remote]);
  return dir;
}

async function fakeCli(dir: string, name: string, script: string): Promise<string> {
  const path = join(dir, name);
  await writeFile(path, `#!/bin/sh\nprintf '%s\\n' "$*" >> "${join(dir, `${name}.log`)}"\n${script}\n`);
  chmodSync(path, 0o755);
  return path;
}

const git = createGitCommandProvider();

test("parseForgeRemote reads host:owner/repo, sub-paths, ports and Azure legacy collection URLs", () => {
  assert.deepEqual(parseForgeRemote("git@codeberg.org:me/app.git")?.owner, "me");
  assert.equal(parseForgeRemote("codeberg.org:me/app")?.repo, "app");
  const sub = parseForgeRemote("https://example.com/forgejo/me/app.git");
  assert.equal(sub?.subPath, "/forgejo");
  assert.equal(sub?.owner, "me");
  assert.equal(parseForgeRemote("http://127.0.0.1:3300/me/app")?.authority, "127.0.0.1:3300");
  const legacy = parseForgeRemote("https://contoso.visualstudio.com/DefaultCollection/proj/_git/app");
  assert.deepEqual(legacy?.azure, { organization: "contoso", project: "proj" });
  assert.equal(legacy?.host, "dev.azure.com");
  const ssh = parseForgeRemote("git@ssh.dev.azure.com:v3/contoso/proj/app");
  assert.deepEqual(ssh?.azure, { organization: "contoso", project: "proj" });
  assert.equal(parseForgeRemote("not a url"), null);
  assert.equal(parseForgePullRequestUrl("https://gitlab.example.com/grp/sub/app/-/merge_requests/12")?.number, 12);
  assert.equal(parseForgePullRequestUrl("https://gitlab.example.com/grp/sub/app/-/merge_requests/12")?.remote.owner, "sub");
  assert.equal(detectForgeKind("codeberg.org"), "forgejo");
  assert.equal(detectForgeKind("git.example.com"), null);
  assert.equal(detectForgeKind("git.example.com", "gitea"), "gitea");
});

test("auth precedence: off, saved token, enabled environment token, then CLI", async () => {
  const credentials = memoryCredentials();
  const settings = createMemoryForgeSettingsStore();
  let env: NodeJS.ProcessEnv = { FORGEJO_TOKEN: "envtoken" };
  const run = async (command: string, args: string[]) => ({
    stdout: command === "tea" ? JSON.stringify([{ name: "a", url: "https://forge.test", user: "alice" }, { name: "b", url: "https://forge.test", user: "bob" }]) : "",
    stderr: "", exitCode: command === "tea" ? 0 : 1, notFound: command !== "tea", timedOut: false, args,
  });
  const auth = createForgeAuth({
    credentialStore: credentials, settings, env: () => env, run,
    identifyToken: async (_k, _h, _o, token) => `user-of-${token}`,
  });
  // CLI only: two accounts, first shown, env token ignored (not enabled).
  let r = await auth.resolve("gitea", "forge.test");
  assert.equal(r.status.method, "cli");
  assert.deepEqual(r.status.accounts, ["alice", "bob"]);
  assert.equal(r.status.account, "alice");
  assert.match(r.status.detail, /FORGEJO_TOKEN is set but not used|GITEA_TOKEN is set but not used/u);
  // Picking an account is remembered per host.
  await auth.patch({ kind: "gitea", host: "forge.test", account: "bob" });
  assert.equal((await auth.resolve("gitea", "forge.test")).status.account, "bob");
  // Enabling the environment token puts it before the CLI.
  await auth.patch({ kind: "gitea", host: "forge.test", allowEnvToken: true });
  r = await auth.resolve("gitea", "forge.test");
  assert.equal(r.status.method, "env-token");
  assert.equal(r.status.account, "user-of-envtoken");
  // A saved token beats both.
  await auth.saveToken("gitea", "forge.test", "saved");
  r = await auth.resolve("gitea", "forge.test");
  assert.equal(r.status.method, "saved-token");
  assert.equal(r.token, "saved");
  assert.equal(r.status.tokenSaved, true);
  // Saving another host's token does not erase this one.
  await auth.saveToken("gitea", "other.test", "second");
  assert.equal(credentials.map.get(forgeTokenKey("gitea", "forge.test")), "saved");
  await auth.clearToken("gitea", "other.test");
  assert.equal(credentials.map.get(forgeTokenKey("gitea", "forge.test")), "saved");
  // Turning the host off wins over everything.
  await auth.patch({ kind: "gitea", host: "forge.test", enabled: false });
  r = await auth.resolve("gitea", "forge.test");
  assert.equal(r.status.method, "off");
  assert.equal(r.token, null);
  env = {};
});

test("GitCafe takes CAFE_TOKEN without an opt-in, after a saved token", async () => {
  const credentials = memoryCredentials();
  const auth = createForgeAuth({ credentialStore: credentials, env: () => ({ CAFE_TOKEN: "envcafe" }), run: async () => ({ stdout: "", stderr: "", exitCode: 1, notFound: true, timedOut: false }) });
  assert.equal((await auth.resolve("gitcafe", "git.cafe")).status.method, "env-token");
  await auth.saveToken("gitcafe", "git.cafe", "saved");
  assert.equal((await auth.resolve("gitcafe", "git.cafe")).token, "saved");
});

interface Hit { method: string; url: string; auth: string; body: string }

async function stubServer(handler: (req: IncomingMessage, body: string) => { status?: number; json: unknown }): Promise<{ server: Server; base: string; hits: Hit[] }> {
  const hits: Hit[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      hits.push({ method: req.method ?? "", url: req.url ?? "", auth: String(req.headers.authorization ?? ""), body });
      const out = handler(req, body);
      res.writeHead(out.status ?? 200, { "content-type": "application/json" });
      res.end(JSON.stringify(out.json));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  return { server, base: `http://127.0.0.1:${port}`, hits };
}

test("Bitbucket: Bearer or Basic credentials, review, reviewers, merge; a declined pull request is not offered reopen", async () => {
  const state = { value: "OPEN" };
  const { server, base, hits } = await stubServer((req) => {
    const url = req.url ?? "";
    if (url.includes("/user")) return { json: { nickname: "dana" } };
    if (url.includes("/approve") || url.includes("/request-changes") || url.includes("/comments") || url.includes("/merge")) return { json: {} };
    return { json: {
      id: 7, title: "T", description: "D", state: state.value, source: { branch: { name: "f" }, commit: { hash: "a".repeat(40) } },
      destination: { branch: { name: "main" } }, links: { html: { href: "https://bitbucket.org/ws/app/pull-requests/7" } },
      author: { nickname: "dana" }, reviewers: [{ uuid: "{u1}", nickname: "eve" }],
    } };
  });
  try {
    const repo = await repoWithRemote("git@bitbucket.org:ws/app.git");
    const credentials = memoryCredentials();
    const service = createForgeService({ credentialStore: credentials, gitCommandProvider: git, bitbucketApiBase: base, env: () => ({}) });
    const request = { workspacePath: repo };
    assert.equal((await service.get({ ...request, number: 7 })).ok, false); // nothing configured yet
    await service.saveToken({ kind: "bitbucket", host: "bitbucket.org", token: "scoped-token" });
    const got = await service.get({ ...request, number: 7 });
    assert.ok(got.ok);
    assert.equal(hits.at(-1)?.auth, "Bearer scoped-token");
    assert.ok(got.ok && got.value.actions.includes("merge"));
    assert.ok(got.ok && !got.value.actions.includes("reopen"));
    assert.ok((await service.review({ ...request, number: 7, decision: "approve" })).ok);
    assert.ok(hits.some((h) => h.method === "POST" && h.url.endsWith("/pullrequests/7/approve")));
    assert.ok((await service.requestReviewers({ ...request, number: 7, reviewers: ["{u2}"] })).ok);
    const put = hits.find((h) => h.method === "PUT");
    assert.deepEqual(JSON.parse(put!.body).reviewers, [{ uuid: "{u1}" }, { uuid: "{u2}" }]);
    assert.ok((await service.merge({ ...request, number: 7, method: "squash" })).ok);
    assert.equal(JSON.parse(hits.find((h) => h.url.endsWith("/merge"))!.body).merge_strategy, "squash");
    // Email plus API token uses Basic.
    await service.saveToken({ kind: "bitbucket", host: "bitbucket.org", token: "api-token", email: "me@example.test" });
    await service.get({ ...request, number: 7 });
    assert.equal(hits.at(-1)?.auth, `Basic ${Buffer.from("me@example.test:api-token").toString("base64")}`);
    // Declined: no merge, no review, no reopen.
    state.value = "DECLINED";
    const declined = await service.get({ ...request, number: 7 });
    assert.ok(declined.ok && declined.value.pullRequest.state === "declined");
    assert.deepEqual(declined.ok ? declined.value.actions.filter((a) => ["merge", "approve", "reopen", "edit"].includes(a)) : null, []);
    const review = await service.review({ ...request, number: 7, decision: "approve" });
    assert.equal(review.ok, false);
  } finally {
    server.close();
  }
});

test("offeredActions never offers reopen for a declined or merged pull request", () => {
  const base = { kind: "bitbucket", host: "h", number: 1, title: "", body: "", draft: false, url: "", sourceBranch: "", targetBranch: "", author: null, reviewers: [], mergeable: null, headSha: null, updatedAt: null } as const;
  const caps = ["read", "merge", "reopen", "approve"] as const;
  assert.deepEqual(offeredActions({ ...base, state: "declined" }, [...caps]), ["read"]);
  assert.deepEqual(offeredActions({ ...base, state: "merged" }, [...caps]), ["read"]);
  assert.deepEqual(offeredActions({ ...base, state: "closed" }, [...caps]), ["read", "reopen"]);
  assert.deepEqual(offeredActions({ ...base, state: "open" }, [...caps]), ["read", "merge", "approve"]);
});

test("Azure DevOps: az login, review votes, reviewers, complete; comments go to the website", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-az-"));
  const az = await fakeCli(dir, "az", `case "$*" in
*"account show"*) echo "me@example.test";;
*"extension show"*) echo "0.1";;
*"pr show"*) echo '{"pullRequestId":5,"title":"T","description":"D","status":"active","sourceRefName":"refs/heads/f","targetRefName":"refs/heads/main","createdBy":{"uniqueName":"me@example.test"},"reviewers":[],"lastMergeSourceCommit":{"commitId":"${"a".repeat(40)}"}}';;
*"pr list"*) echo '[{"pullRequestId":5,"title":"T","status":"active","sourceRefName":"refs/heads/f","targetRefName":"refs/heads/main"}]';;
*) echo '{}';;
esac`);
  const repo = await repoWithRemote("https://contoso.visualstudio.com/DefaultCollection/proj/_git/app");
  const service = createForgeService({ gitCommandProvider: git, commands: { az }, env: () => ({}), settings: createMemoryForgeSettingsStore() });
  const request = { workspacePath: repo };
  const info = await service.repository(request);
  assert.ok(info.ok && info.value.kind === "azure-devops" && info.value.status?.account === "me@example.test");
  assert.ok(info.ok && !info.value.capabilities.includes("line-comment"));
  const list = await service.list(request);
  assert.ok(list.ok && list.value[0]?.url === "https://dev.azure.com/contoso/proj/_git/app/pullrequest/5");
  assert.ok((await service.review({ ...request, number: 5, decision: "request-changes", body: "x" })).ok);
  assert.ok((await service.requestReviewers({ ...request, number: 5, reviewers: ["a@example.test"] })).ok);
  assert.ok((await service.merge({ ...request, number: 5, method: "squash", headSha: "a".repeat(40) })).ok);
  const comment = await service.review({ ...request, number: 5, decision: "comment", body: "hi" });
  assert.ok(comment.ok && comment.value.url?.endsWith("/pullrequest/5"));
  const log = await readFile(join(dir, "az.log"), "utf8");
  assert.match(log, /set-vote .*--vote wait-for-author/u);
  assert.match(log, /reviewer add .*--reviewers a@example.test/u);
  assert.match(log, /--status completed --squash true/u);
  assert.match(log, /--org https:\/\/dev\.azure\.com\/contoso/u);
});

test("GitCafe: token only reaches git.cafe, line comments say they are unavailable, merge and restack run", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-cafe-"));
  const cafe = await fakeCli(dir, "cafe", `printf 'token=%s\\n' "$CAFE_TOKEN" >> "${join(dir, "cafe.env")}"
case "$*" in
"auth status"*) echo "Logged in to git.cafe as dora";;
*"pr view"*) echo '{"number":3,"title":"T","state":"open","headOid":"${"b".repeat(40)}","url":"https://git.cafe/o/r/pulls/3"}';;
*"pr list"*) echo '[{"number":3,"title":"T","state":"open"}]';;
*) echo '{}';;
esac`);
  const credentials = memoryCredentials();
  const repo = await repoWithRemote("https://git.cafe/o/r.git");
  // GitCafe's merge endpoint enforces the expected head itself (#3290); this fake answers like it does.
  const merges: Array<{ url: string; auth: string | null; body: Record<string, unknown> }> = [];
  const cafeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const json = (value: unknown) => new Response(JSON.stringify(value), { status: 200, headers: { "Content-Type": "application/json" } });
    if (url.endsWith("/pulls/3")) return json({ number: 3, state: "open", version: 4, headOid: "b".repeat(40), targetBranch: "main", mergeRoute: "native", url: "https://git.cafe/o/r/pulls/3" });
    if (url.includes("/commit?ref=")) return json({ oid: "c".repeat(40) });
    if (url.endsWith("/pulls/3/merge")) {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      merges.push({ url, auth: new Headers(init?.headers).get("authorization"), body });
      return json(body.headOid === "b".repeat(40) ? { id: "m1", state: "completed" } : { id: "m0", state: "failed", reason: "The pull request head moved." });
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
  const service = createForgeService({ gitCommandProvider: git, commands: { cafe }, env: () => ({}), credentialStore: credentials, fetch: cafeFetch });
  const request = { workspacePath: repo };
  await service.saveToken({ kind: "gitcafe", host: "git.cafe", token: "cafe-secret" });
  const info = await service.repository(request);
  assert.ok(info.ok && info.value.status?.method === "saved-token");
  assert.ok(info.ok && info.value.capabilities.includes("merge") && !info.value.capabilities.includes("line-comment"));
  const line = await service.lineComment({ ...request, number: 3, path: "a", line: 1, body: "x", headSha: "b".repeat(40) });
  assert.ok(!line.ok && /not available for this host/u.test(line.error.message));
  const viewed = await service.get({ ...request, number: 3 });
  assert.ok(viewed.ok && viewed.value.pullRequest.headSha === "b".repeat(40));
  // Fail closed when expected headSha does not match (#3290).
  const staleHead = await service.merge({ ...request, number: 3, method: "squash", headSha: "a".repeat(40) });
  assert.ok(!staleHead.ok && /changed since you opened it/u.test(staleHead.error.message));
  assert.ok((await service.merge({ ...request, number: 3, method: "squash", headSha: "b".repeat(40) })).ok);
  assert.deepEqual(merges.map((merge) => [merge.url, merge.auth, merge.body.headOid, merge.body.baseOid, merge.body.expectedVersion, merge.body.strategy]), [
    ["https://git.cafe/api/repos/o/r/pulls/3/merge", "Bearer cafe-secret", "b".repeat(40), "c".repeat(40), 4, "squash"],
  ]);
  assert.ok((await service.restack({ ...request, stack: "9", dryRun: true })).ok);
  const env = await readFile(join(dir, "cafe.env"), "utf8");
  assert.match(env, /token=cafe-secret/u);
  const log = await readFile(join(dir, "cafe.log"), "utf8");
  assert.doesNotMatch(log, /pr merge/u);
  assert.match(log, /stack restack --stack 9 --dry-run/u);
  // A repository on another host never receives the saved GitCafe token.
  const other = await repoWithRemote("https://git.cafe.evil.test/o/r.git");
  await service.setHostKind({ host: "git.cafe.evil.test", kind: "gitcafe" });
  await service.saveToken({ kind: "gitcafe", host: "git.cafe.evil.test", token: "evil-host-token" });
  const result = await service.list({ workspacePath: other });
  assert.ok(!result.ok && result.error.code === "auth");
});

test("GitLab: create, edit, approve, request changes, line comment, reviewers, merge by allowed method, checks, with a fake glab", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-glab-"));
  const sha = "c".repeat(40);
  const glab = await fakeCli(dir, "glab", `printf 'token=%s host=%s\\n' "$GITLAB_TOKEN" "$GITLAB_HOST" >> "${join(dir, "glab.env")}"
case "$*" in
"auth status"*) echo "Logged in to gitlab.example.com as gina"; exit 0;;
*"projects/grp%2Fapp/merge_requests?state=opened&source_branch="*) echo '[{"iid":4,"title":"New","source_branch":"feat","target_branch":"main","state":"opened"}]';;
*"merge_requests/4/pipelines"*) echo '[{"id":9}]';;
*"pipelines/9/jobs"*) echo '[{"name":"build","status":"success"},{"name":"test","status":"failed"}]';;
*"merge_requests/4"*"api"*|"api --method GET projects/grp%2Fapp/merge_requests/4") echo '{"iid":4,"title":"New","state":"opened","sha":"${sha}","web_url":"https://gitlab.example.com/grp/app/-/merge_requests/4","diff_refs":{"base_sha":"${"1".repeat(40)}","start_sha":"${"2".repeat(40)}","head_sha":"${sha}"}}';;
"api --method GET projects/grp%2Fapp") echo '{"merge_method":"merge","squash_option":"never"}';;
*) echo '{}';;
esac`);
  const repo = await repoWithRemote("https://gitlab.example.com/grp/app.git");
  const service = createForgeService({ gitCommandProvider: git, commands: { glab }, env: () => ({}), settings: createMemoryForgeSettingsStore() });
  const request = { workspacePath: repo };
  assert.ok((await service.create({ ...request, title: "New", body: "b", sourceBranch: "feat", targetBranch: "main", draft: true })).ok);
  assert.ok((await service.edit({ ...request, number: 4, title: "T2", body: "B2" })).ok);
  assert.ok((await service.review({ ...request, number: 4, decision: "approve" })).ok);
  assert.ok((await service.review({ ...request, number: 4, decision: "request-changes", body: "fix" })).ok);
  assert.ok((await service.lineComment({ ...request, number: 4, path: "a.ts", line: 3, body: "here", headSha: sha })).ok);
  assert.ok((await service.requestReviewers({ ...request, number: 4, reviewers: ["ann", "bo"] })).ok);
  const refused = await service.merge({ ...request, number: 4, method: "squash" });
  assert.ok(!refused.ok && /does not allow the squash merge method/u.test(refused.error.message));
  assert.ok((await service.merge({ ...request, number: 4, method: "merge", headSha: sha })).ok);
  const checks = await service.checks({ ...request, number: 4 });
  assert.ok(checks.ok && checks.value.map((c) => c.state).join() === "pass,fail");
  const log = await readFile(join(dir, "glab.log"), "utf8");
  assert.match(log, /mr create --repo grp\/app --title New --description b --source-branch feat --target-branch main --yes --no-editor --draft/u);
  assert.match(log, /mr update 4 --repo grp\/app --title T2 --description B2/u);
  assert.match(log, /mr approve 4/u);
  assert.match(log, /mr unapprove 4/u);
  assert.match(log, /--input -/u);
  assert.match(log, /--reviewer \+ann,\+bo/u);
  assert.match(log, /mr merge 4 --repo grp\/app --yes --sha c{40}/u);
  // No token saved, so glab uses its own login and gets no GITLAB_TOKEN.
  assert.doesNotMatch(await readFile(join(dir, "glab.env"), "utf8"), /token=\S/u);
  await service.saveToken({ kind: "gitlab", host: "gitlab.example.com", token: "glpat-abcdefghijklmnopqrst" }).catch(() => undefined);
});

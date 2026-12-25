// CPU-only tests for row #3303 (specs/source-control-forges.md):
// opt-in TanStack Source and Cursor Origin forge providers, URL/remote parsing,
// fail-closed headSha pinning, redirect/token protection, inactivity when unconfigured,
// and TanStack Source numeric issue driver.
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  DEFAULT_FORGE_HOSTS,
  createForgeService,
} from "../src/git/forge/forgeService.js";
import {
  detectForgeKind,
  parseForgePullRequestUrl,
  parseForgeRemote,
} from "../src/git/forge/forgeRemote.js";
import {
  createTanStackSourceProvider,
  resolveTanStackSourceRedirect,
} from "../src/git/forge/tanstackSourceProvider.js";
import { createCursorOriginProvider } from "../src/git/forge/cursorOriginProvider.js";
import {
  createTanStackSourceIssueClient,
  parseTanStackSourceIssueUrl,
} from "../src/issues/drivers/tanstackSourceIssueDriver.js";
import type { ForgeCredentialStore } from "../src/git/forge/forgeAuth.js";

const execFileAsync = promisify(execFile);

function memoryCredentials(): ForgeCredentialStore {
  const map = new Map<string, string>();
  return {
    async load(key) {
      return map.get(key) ?? null;
    },
    async save(key, value) {
      map.set(key, value);
    },
    async delete(key) {
      map.delete(key);
    },
  };
}

async function initGitRepo(remoteUrl: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-forge-3303-"));
  await execFileAsync("git", ["init", "-q"], { cwd: dir });
  await execFileAsync("git", ["remote", "add", "origin", remoteUrl], { cwd: dir });
  return dir;
}

async function startStubServer(
  handler: (req: IncomingMessage, res: ServerResponse, body: string) => void,
): Promise<{ origin: string; close: () => Promise<void> }> {
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => handler(req, res, Buffer.concat(chunks).toString("utf8")));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    origin: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve()))),
  };
}

test("unconfigured TanStack Source and Cursor Origin hosts stay completely inactive and remote URLs parse accurately", async () => {
  assert.equal(DEFAULT_FORGE_HOSTS.some((h) => h.kind === "tanstack-source"), false);
  assert.equal(DEFAULT_FORGE_HOSTS.some((h) => h.kind === "cursor-origin"), false);

  const probedCommands: string[] = [];
  const service = createForgeService({
    credentialStore: memoryCredentials(),
    env: () => ({}),
    run: async (command) => {
      probedCommands.push(command);
      return { exitCode: 127, stdout: "", stderr: "", timedOut: false, notFound: true };
    },
  });
  const listed = await service.listHosts();
  assert.equal(listed.ok, true);
  assert.equal(probedCommands.includes("src"), false);
  assert.equal(probedCommands.includes("origin"), false);

  assert.equal(detectForgeKind("source.tanstack.com"), "tanstack-source");
  assert.equal(detectForgeKind("origin.cursor.com"), "cursor-origin");

  const tsRemote = parseForgeRemote("https://source.tanstack.com/@TanStack/router.git");
  assert.equal(tsRemote?.host, "source.tanstack.com");
  assert.equal(tsRemote?.owner, "TanStack");
  assert.equal(tsRemote?.repo, "router");

  const tsEncodedPr = parseForgePullRequestUrl("https://source.tanstack.com/%40TanStack/router/pull/88/files");
  assert.equal(tsEncodedPr?.remote.owner, "TanStack");
  assert.equal(tsEncodedPr?.remote.repo, "router");
  assert.equal(tsEncodedPr?.number, 88);

  const originWebPr = parseForgePullRequestUrl("https://cursor.com/codebase/acme/widget/pull/19");
  assert.equal(originWebPr?.remote.host, "origin.cursor.com");
  assert.equal(originWebPr?.remote.owner, "acme");
  assert.equal(originWebPr?.remote.repo, "widget");
  assert.equal(originWebPr?.number, 19);

  const tsIssue = parseTanStackSourceIssueUrl("https://source.tanstack.com/@TanStack/router/issues/142");
  assert.deepEqual(tsIssue, {
    host: "source.tanstack.com",
    scope: "TanStack/router",
    key: "142",
  });
});

test("TanStack Source provider handles private PRs, headSha fail-closed merge, reviews, checks, and strict same-origin redirects", async () => {
  assert.equal(
    resolveTanStackSourceRedirect(
      "GET",
      "https://source.tanstack.com",
      "https://source.tanstack.com/api/v1/repos/a/b/issues/1",
      301,
      "/api/v1/repos/c/d/issues/2",
    ),
    "https://source.tanstack.com/api/v1/repos/c/d/issues/2",
  );
  assert.equal(
    resolveTanStackSourceRedirect(
      "GET",
      "https://source.tanstack.com",
      "https://source.tanstack.com/api/v1/repos/a/b/issues/1",
      301,
      "https://evil.example/api/v1/steal",
    ),
    null,
  );
  assert.equal(
    resolveTanStackSourceRedirect(
      "POST",
      "https://source.tanstack.com",
      "https://source.tanstack.com/api/v1/repos/a/b/pulls",
      302,
      "/api/v1/repos/a/b/pulls2",
    ),
    null,
  );

  const requests: Array<{ method: string; url: string; auth?: string; body?: unknown }> = [];
  let currentHeadSha: string | null = "1111111111111111111111111111111111111111";
  const server = await startStubServer((req, res, body) => {
    const url = req.url ?? "";
    const method = req.method ?? "GET";
    requests.push({
      method,
      url,
      auth: req.headers.authorization,
      body: body ? JSON.parse(body) : undefined,
    });
    if (url === "/api/v1/user") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ username: "tanner" }));
      return;
    }
    if (method === "POST" && url === "/api/v1/repos/TanStack/router/pulls") {
      const parsed = JSON.parse(body) as { title: string; body: string; head: string; base: string; private?: boolean };
      res.writeHead(201, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          number: 42,
          title: parsed.title,
          body: parsed.body,
          state: "open",
          private: parsed.private === true,
          headRef: parsed.head,
          baseRef: parsed.base,
          headSha: currentHeadSha,
          author: "tanner",
          updatedAt: 1_760_000_000,
        }),
      );
      return;
    }
    if (method === "GET" && url === "/api/v1/repos/TanStack/router/pulls/42") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          number: 42,
          title: "Private PR",
          body: "Secret feature",
          state: "open",
          private: true,
          headRef: "feat/private",
          baseRef: "main",
          headSha: currentHeadSha,
          author: "tanner",
          updatedAt: 1_760_000_000,
        }),
      );
      return;
    }
    if (method === "GET" && url === "/api/v1/repos/TanStack/router/pulls/42/checks") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ items: [{ name: "ci", jobs: [{ name: "unit", status: "completed", conclusion: "success", url: "https://source.tanstack.com/run/1" }] }] }));
      return;
    }
    if (method === "PUT" && url === "/api/v1/repos/TanStack/router/pulls/42/merge") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ merged: true }));
      return;
    }
    if (method === "GET" && url === "/api/v1/repos/TanStack/router/pulls/999") {
      res.writeHead(301, { location: "https://evil.example/api/v1/exfil" });
      res.end();
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
  });

  const authority = new URL(server.origin).host;
  const repoDir = await initGitRepo(`${server.origin}/@TanStack/router.git`);
  try {
    const creds = memoryCredentials();
    const service = createForgeService({
      credentialStore: creds,
      env: () => ({}),
      providers: { "tanstack-source": createTanStackSourceProvider() },
    });
    const setKindRes = await service.setHostKind({ host: authority, kind: "tanstack-source", scheme: "http" });
    assert.equal(setKindRes.ok, true);
    const saveRes = await service.saveToken({ kind: "tanstack-source", host: authority, token: "src_tok_1234567890" });
    assert.equal(saveRes.ok, true);
    if (saveRes.ok) assert.equal(saveRes.value.account, "tanner");

    const created = await service.create({
      workspacePath: repoDir,
      title: "Private PR",
      body: "Secret feature",
      sourceBranch: "feat/private",
      targetBranch: "main",
      private: true,
    });
    assert.equal(created.ok, true);
    if (created.ok) {
      assert.equal(created.value.number, 42);
      assert.equal(created.value.isPrivate, true);
      assert.equal(created.value.kind, "tanstack-source");
    }

    const checks = await service.checks({ workspacePath: repoDir, number: 42 });
    assert.equal(checks.ok, true);
    if (checks.ok) assert.deepEqual(checks.value, [{ name: "unit", state: "pass", url: "https://source.tanstack.com/run/1" }]);

    // Stale headSha fails closed without issuing PUT /merge.
    const staleMerge = await service.merge({
      workspacePath: repoDir,
      number: 42,
      method: "squash",
      headSha: "2222222222222222222222222222222222222222",
    });
    assert.equal(staleMerge.ok, false);
    assert.equal(requests.some((r) => r.method === "PUT" && r.url.endsWith("/merge")), false);

    // Matching headSha succeeds with squash.
    const okMerge = await service.merge({
      workspacePath: repoDir,
      number: 42,
      method: "squash",
      headSha: "1111111111111111111111111111111111111111",
    });
    assert.equal(okMerge.ok, true);

    // Cross-origin redirect fails closed without leaking token.
    const badRedirect = await service.get({ workspacePath: repoDir, number: 999 });
    assert.equal(badRedirect.ok, false);
  } finally {
    await server.close();
    await rm(repoDir, { recursive: true, force: true });
  }
});

test("Cursor Origin provider authenticates via origin CLI fallback, pins headSha fail-closed, and rejects rebase", async () => {
  const requests: Array<{ method: string; url: string; auth?: string; body?: unknown }> = [];
  const server = await startStubServer((req, res, body) => {
    const url = req.url ?? "";
    const method = req.method ?? "GET";
    requests.push({ method, url, auth: req.headers.authorization, body: body ? JSON.parse(body) : undefined });
    if (method === "GET" && url.startsWith("/v1/origin/repos/acme/widget/pulls?")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          pullRequests: [
            {
              number: 17,
              title: "Origin PR",
              body: "Body",
              state: "open",
              webUrl: "https://cursor.com/codebase/acme/widget/pull/17",
              head: { ref: "feat/origin", sha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" },
              base: { ref: "main" },
              author: { email: "dev@acme.test" },
            },
          ],
        }),
      );
      return;
    }
    if (method === "GET" && url === "/v1/origin/repos/acme/widget/pulls/17") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          number: 17,
          title: "Origin PR",
          body: "Body",
          state: "open",
          head: { ref: "feat/origin", sha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" },
          base: { ref: "main" },
        }),
      );
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
  });

  const repoDir = await initGitRepo("https://origin.cursor.com/acme/widget.git");
  try {
    const service = createForgeService({
      credentialStore: memoryCredentials(),
      env: () => ({}),
      cursorOriginApiBase: server.origin,
      providers: { "cursor-origin": createCursorOriginProvider({ apiBase: server.origin }) },
      run: async (command, args) => {
        if (command === "origin" && args[0] === "auth" && args[1] === "status") {
          return {
            exitCode: 0,
            stdout: JSON.stringify({ authenticated: true, tokenValid: true, account: { email: "dev@acme.test" } }),
            stderr: "",
            timedOut: false,
            notFound: false,
          };
        }
        if (command === "origin" && args[0] === "auth" && args[1] === "token") {
          return { exitCode: 0, stdout: "origin_cli_tok_xyz\n", stderr: "", timedOut: false, notFound: false };
        }
        return { exitCode: 127, stdout: "", stderr: "", timedOut: false, notFound: true };
      },
    });

    const listed = await service.list({ workspacePath: repoDir, state: "open" });
    assert.equal(listed.ok, true);
    if (listed.ok) {
      assert.equal(listed.value.length, 1);
      assert.equal(listed.value[0]?.kind, "cursor-origin");
      assert.equal(listed.value[0]?.url, "https://cursor.com/codebase/acme/widget/pull/17");
    }
    assert.equal(requests[0]?.auth, "Bearer origin_cli_tok_xyz");

    const rebaseRes = await service.merge({ workspacePath: repoDir, number: 17, method: "rebase" });
    assert.equal(rebaseRes.ok, false);

    const mismatched = await service.merge({
      workspacePath: repoDir,
      number: 17,
      method: "squash",
      headSha: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
    });
    assert.equal(mismatched.ok, false);
    assert.equal(requests.some((r) => r.method === "POST" && r.url.endsWith("/merge")), false);

    const merged = await service.merge({
      workspacePath: repoDir,
      number: 17,
      method: "squash",
      headSha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    });
    assert.equal(merged.ok, true);
  } finally {
    await server.close();
    await rm(repoDir, { recursive: true, force: true });
  }
});

test("TanStack Source issue client reads, creates, comments, closes numeric issues and enforces offline & key guards", async () => {
  const server = await startStubServer((req, res, body) => {
    const url = req.url ?? "";
    const method = req.method ?? "GET";
    if (method === "GET" && url === "/api/v1/repos/TanStack/router/issues/142") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          number: 142,
          title: "Numeric issue",
          body: "Details",
          state: "open",
          author: "alice",
          labels: ["bug"],
          createdAt: 1_760_000_000,
          timeline: [{ id: 1, comment: "First reply", author: "bob", at: 1_760_001_000 }],
        }),
      );
      return;
    }
    if (method === "POST" && url === "/api/v1/repos/TanStack/router/issues") {
      const parsed = JSON.parse(body) as { title: string };
      assert.equal(parsed.title, "New bug");
      res.writeHead(201, { "content-type": "application/json" });
      res.end(JSON.stringify({ number: 143 }));
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
  });

  try {
    const client = createTanStackSourceIssueClient({ origin: server.origin, token: "src_tok_issue" });
    const issue = await client.read("@TanStack/router", "142");
    assert.equal(issue.displayKey, "#142");
    assert.equal(issue.comments.length, 1);
    assert.equal(issue.comments[0]?.body, "First reply");

    const created = await client.create("TanStack/router", { title: "New bug", body: "Repro" });
    assert.equal(created.key, "143");
    assert.equal(created.url, `${server.origin}/@TanStack/router/issues/143`);

    await client.comment("TanStack/router", "143", "Acknowledged");
    await client.setState("TanStack/router", "143", "closed");

    await assert.rejects(() => client.read("TanStack/router", "../etc"), /positive integers/u);

    const offlineClient = createTanStackSourceIssueClient({
      origin: server.origin,
      token: "src_tok_issue",
      isOffline: async () => true,
    });
    await assert.rejects(() => offlineClient.list("TanStack/router"), /Work offline/u);
  } finally {
    await server.close();
  }
});

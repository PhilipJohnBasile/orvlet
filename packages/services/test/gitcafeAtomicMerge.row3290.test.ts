// Row 3290: GitCafe merges carry the expected head, base and version inside the merge request, so a push that lands
// after Orvlet's read is refused by the server instead of being merged. The production forge service talks real HTTP
// to a loopback stand-in for GitCafe's REST API (CAFE_HOST), and the `cafe` login is a scripted CLI.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { ForgeCredentialStore } from "../src/git/forge/forgeAuth.js";
import { createForgeService } from "../src/git/forge/forgeService.js";
import { createGitCommandProvider } from "../src/git/providers/gitCommandProvider.js";

const HEAD_A = "a".repeat(40);
const HEAD_B = "b".repeat(40);
const BASE = "c".repeat(40);

interface Pull { version: number; headOid: string; merged: boolean }

function startCafe(pull: Pull, hooks: { detail?: Record<string, unknown>; accepted?: boolean; afterRead?: () => void; redirectMerge?: string; ignoreExpectations?: boolean }) {
  const seen: Array<{ method: string; path: string; auth: string | undefined; body?: Record<string, unknown> }> = [];
  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    let raw = "";
    request.on("data", (chunk: Buffer) => { raw += chunk.toString("utf8"); });
    request.on("end", () => {
      const body = raw ? JSON.parse(raw) as Record<string, unknown> : undefined;
      const path = request.url ?? "";
      seen.push({ method: request.method ?? "", path, auth: request.headers.authorization, ...(body ? { body } : {}) });
      const json = (value: unknown, status = 200) => { response.writeHead(status, { "Content-Type": "application/json" }); response.end(JSON.stringify(value)); };
      if (request.method === "GET" && path === "/api/repos/o/r/pulls/5") {
        json({ number: 5, state: pull.merged ? "merged" : "open", version: pull.version, headOid: pull.headOid, targetBranch: "main", mergeRoute: "native", ...hooks.detail });
        hooks.afterRead?.();
        return;
      }
      if (request.method === "GET" && path === `/api/repos/o/r/commit?ref=${encodeURIComponent("refs/heads/main")}`) return json({ oid: BASE });
      if (request.method === "POST" && path === "/api/repos/o/r/pulls/5/merge") {
        if (hooks.redirectMerge) { response.writeHead(307, { Location: hooks.redirectMerge }); response.end(); return; }
        // The server's own compare-and-merge: every expectation must still hold at merge time.
        if (!hooks.ignoreExpectations && (body?.headOid !== pull.headOid || body?.expectedVersion !== pull.version || body?.baseOid !== BASE)) {
          return json({ id: "m-refused", state: "failed", reason: "The pull request changed after it was read." });
        }
        if (hooks.accepted) return json({ id: "m-queued", state: "accepted" }, 202);
        pull.merged = true;
        return json({ id: "m-ok", state: "completed" });
      }
      json({ message: "not found" }, 404);
    });
  });
  return new Promise<{ base: string; seen: typeof seen; close: () => Promise<void> }>((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const port = (server.address() as AddressInfo).port;
      resolve({ base: `http://127.0.0.1:${port}/api`, seen, close: () => new Promise((done) => server.close(() => done())) });
    });
  });
}

async function setup(cafeHost: string, saveToken: boolean) {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-cafe-row3290-"));
  execFileSync("git", ["init", "-q", "-b", "main", dir]);
  execFileSync("git", ["-C", dir, "remote", "add", "origin", "https://git.cafe/o/r.git"]);
  const cafe = join(dir, "cafe");
  // The scripted cafe login: answers `auth status` and the git-credential style token request.
  await writeFile(cafe, `#!/bin/sh\nprintf '%s\\n' "$*" >> "${join(dir, "cafe.log")}"\ncase "$*" in\n"auth status"*) echo "Logged in to git.cafe as dora";;\n"auth http credential"*) cat > "${join(dir, "cafe.stdin")}"; printf 'protocol=https\\nhost=git.cafe\\nusername=dora\\npassword=login-token\\n';;\n*) echo '{}';;\nesac\n`);
  await chmod(cafe, 0o755);
  const map = new Map<string, string>();
  const credentials: ForgeCredentialStore = {
    load: async (key) => map.get(key) ?? null, save: async (key, value) => { map.set(key, value); }, delete: async (key) => { map.delete(key); },
  };
  const service = createForgeService({ gitCommandProvider: createGitCommandProvider(), commands: { cafe }, env: () => ({ CAFE_HOST: cafeHost }), credentialStore: credentials });
  if (saveToken) await service.saveToken({ kind: "gitcafe", host: "git.cafe", token: "saved-token" });
  return { dir, service, request: { workspacePath: dir } };
}

test("a push that lands after the read is refused by GitCafe itself, with no merge", async () => {
  const pull: Pull = { version: 7, headOid: HEAD_A, merged: false };
  // Simulates a push to the pull request right after Orvlet's read: the server's head and version move.
  const cafe = await startCafe(pull, { afterRead: () => { pull.headOid = HEAD_B; pull.version = 8; } });
  const { dir, service, request } = await setup(cafe.base, true);
  try {
    const result = await service.merge({ ...request, number: 5, method: "squash", headSha: HEAD_A });
    assert.ok(!result.ok && /changed after it was read/u.test(result.error.message), JSON.stringify(result));
    assert.equal(pull.merged, false);
    const merge = cafe.seen.find((entry) => entry.method === "POST");
    assert.deepEqual({ ...merge?.body, requestId: typeof merge?.body?.requestId }, {
      requestId: "string", expectedVersion: 7, headOid: HEAD_A, baseOid: BASE, strategy: "squash",
    });
    assert.equal(merge?.auth, "Bearer saved-token");
  } finally { await cafe.close(); await rm(dir, { recursive: true, force: true }); }
});

test("an unpinned merge pins the head it just read; an unchanged pull request merges", async () => {
  const pull: Pull = { version: 3, headOid: HEAD_A, merged: false };
  const cafe = await startCafe(pull, {});
  const { dir, service, request } = await setup(cafe.base, true);
  try {
    const result = await service.merge({ ...request, number: 5 });
    assert.ok(result.ok, JSON.stringify(result));
    assert.equal(pull.merged, true);
    const merge = cafe.seen.find((entry) => entry.method === "POST");
    assert.equal(merge?.body?.headOid, HEAD_A);
    assert.equal(merge?.body?.strategy, "merge");
  } finally { await cafe.close(); await rm(dir, { recursive: true, force: true }); }
});

test("a pinned head that differs from the head just read is refused locally, before any merge is posted", async () => {
  const pull: Pull = { version: 3, headOid: HEAD_B, merged: false };
  // This server would merge anything; only Orvlet's own check stands between a stale review and a merge.
  const cafe = await startCafe(pull, { ignoreExpectations: true });
  const { dir, service, request } = await setup(cafe.base, true);
  try {
    const result = await service.merge({ ...request, number: 5, headSha: HEAD_A });
    assert.ok(!result.ok && /changed since you opened it/u.test(result.error.message), JSON.stringify(result));
    assert.equal(pull.merged, false);
    assert.deepEqual(cafe.seen.filter((entry) => entry.method === "POST"), [], "no merge request was posted");
  } finally { await cafe.close(); await rm(dir, { recursive: true, force: true }); }
});

test("the cafe login supplies the token, and a redirected merge is never re-sent with it", async () => {
  const target = await startCafe({ version: 1, headOid: HEAD_A, merged: false }, {});
  const pull: Pull = { version: 1, headOid: HEAD_A, merged: false };
  const cafe = await startCafe(pull, { redirectMerge: `${target.base}/repos/o/r/pulls/5/merge` });
  const { dir, service, request } = await setup(cafe.base, false);
  try {
    const result = await service.merge({ ...request, number: 5, headSha: HEAD_A });
    assert.ok(!result.ok && /redirect/u.test(result.error.message), JSON.stringify(result));
    assert.ok(cafe.seen.every((entry) => entry.auth === "Bearer login-token"));
    assert.deepEqual(target.seen, [], "the redirect target never received the token or the merge");
    const log = await readFile(join(dir, "cafe.log"), "utf8");
    assert.match(log, /auth http credential --host http:\/\/127\.0\.0\.1:\d+\/api get/u);
    assert.doesNotMatch(log, /pr merge/u);
    assert.equal(await readFile(join(dir, "cafe.stdin"), "utf8"), "protocol=https\nhost=127.0.0.1:" + new URL(cafe.base).port + "\n\n");
  } finally { await cafe.close(); await target.close(); await rm(dir, { recursive: true, force: true }); }
});

test("provider-routed merges pin the observed base and distinguish an accepted request from completion", async () => {
  const pull = { version: 8, headOid: HEAD_A, merged: false };
  const cafe = await startCafe(pull, { detail: { mergeRoute: "provider", observedBaseOid: BASE }, accepted: true });
  const { dir, service, request } = await setup(cafe.base, true);
  try {
    const result = await service.merge({ ...request, number: 5, headSha: HEAD_A });
    assert.ok(result.ok && /accepted/u.test(result.value.message));
    assert.equal(pull.merged, false);
    assert.deepEqual(cafe.seen.map((x) => x.path), ["/api/repos/o/r/pulls/5", "/api/repos/o/r/pulls/5/merge"]);
    assert.equal(cafe.seen[1]?.body?.baseOid, BASE);
  } finally { await cafe.close(); await rm(dir, { recursive: true, force: true }); }
});

test("unknown routes, mismatched numbers and invalid commit IDs or versions cause no merge request", async () => {
  const pull = { version: 1, headOid: HEAD_A, merged: false };
  const hooks: { detail?: Record<string, unknown> } = {};
  const cafe = await startCafe(pull, hooks);
  const { dir, service, request } = await setup(cafe.base, true);
  try {
    for (const detail of [{ number: 7 }, { version: 1.2 }, { headOid: "aabbcc" },
      { mergeRoute: "unknown" }, { mergeRoute: "provider", observedBaseOid: null }]) {
      hooks.detail = detail;
      const result = await service.merge({ ...request, number: 5 });
      assert.equal(result.ok, false);
    }
    assert.equal(cafe.seen.length, 5);
    assert.ok(cafe.seen.every((x) => x.method === "GET"));
    assert.equal(pull.merged, false);
  } finally { await cafe.close(); await rm(dir, { recursive: true, force: true }); }
});

test("an unsafe API origin is refused before retrieving the login or making a request", async () => {
  const cafe = await startCafe({ version: 8, headOid: HEAD_A, merged: false }, {});
  const { dir, service, request } = await setup(cafe.base + "?not-a-path", false);
  try {
    const result = await service.merge({ ...request, number: 5, headSha: HEAD_A });
    assert.ok(!result.ok && /HTTPS/u.test(result.error.message));
    assert.deepEqual(cafe.seen, []);
    assert.doesNotMatch(await readFile(join(dir, "cafe.log"), "utf8"), /auth http credential|pr merge/u);
  } finally { await cafe.close(); await rm(dir, { recursive: true, force: true }); }
});

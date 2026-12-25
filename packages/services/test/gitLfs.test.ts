// Git LFS with the installed git-lfs against a real local bare remote (specs/git-lfs-management.md).
// Skipped with a reason when Git LFS is not installed. Locking needs an LFS server with the locking
// API; with a local remote Git LFS reports that it is unavailable and no lock is invented.
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import test from "node:test";
import { isPointerFile } from "@orvlet/shared";
import { createGitService } from "../src/git/gitService.js";
import { setGitRepositoryTrustResolver } from "../src/git/repositoryTrustRegistry.js";
import { FIXTURE_GIT_ENV, git, initRepo, makeTempDir, useFixtureGitEnvironment } from "./fixtures/gitRepoFixture.js";

const restoreEnv = useFixtureGitEnvironment();
test.after(restoreEnv);
const exec = promisify(execFile);

async function lfsInstalled(): Promise<boolean> {
  try {
    await exec("git", ["lfs", "version"]);
    return true;
  } catch {
    return false;
  }
}

test("track, push, pointer clone, pull, untrack and lock refusal with real Git LFS", { skip: (await lfsInstalled()) ? false : "Git LFS is not installed on this machine" }, async () => {
  const dir = await makeTempDir("orvlet-lfs-");
  const service = createGitService();
  // `git lfs install --local` writes the LFS filter into the repository's own configuration, so a
  // user action runs it only once the user trusts the repository (specs/git-hardening.md); here the
  // user has trusted both repositories. A global `git lfs install` needs no trust.
  setGitRepositoryTrustResolver(async () => "trusted");
  try {
    const remote = join(dir.path, "remote.git");
    await git(dir.path, "init", "-q", "--bare", "-b", "main", remote);
    const repo = await initRepo(join(dir.path, "repo"));
    await git(repo, "lfs", "install", "--local");
    await git(repo, "remote", "add", "origin", remote);

    let overview = await service.getLfsOverview({ workspacePath: repo });
    assert.equal(overview.installed, true);
    assert.match(overview.version ?? "", /git-lfs/u);
    assert.deepEqual(overview.patterns, []);

    await service.runLfsAction({ workspacePath: repo, action: "track", pattern: "*.bin" });
    await assert.rejects(service.runLfsAction({ workspacePath: repo, action: "track", pattern: "../x" }), /relative to the repository/u);
    await writeFile(join(repo, "model.bin"), randomBytes(5000));
    await git(repo, "add", ".gitattributes", "model.bin");
    await git(repo, "commit", "-q", "-m", "add model");
    overview = await service.getLfsOverview({ workspacePath: repo });
    assert.deepEqual(overview.patterns, [{ pattern: "*.bin", source: ".gitattributes" }]);
    assert.equal(overview.files.length, 1);
    assert.equal(overview.files[0]!.path, "model.bin");
    assert.equal(overview.files[0]!.sizeBytes, 5000);
    assert.equal(overview.files[0]!.state, "materialized");

    await git(repo, "push", "-q", "origin", "main");
    const pushed = await service.runLfsAction({ workspacePath: repo, action: "push", remote: "origin", confirmed: true });
    assert.match(pushed.message, /Uploaded/u);
    // A remote that reads as an option, or a path with a comma for --include, is refused before Git runs.
    await assert.rejects(service.runLfsAction({ workspacePath: repo, action: "push", remote: "--receive-pack=evil", confirmed: true }));
    await assert.rejects(service.runLfsAction({ workspacePath: repo, action: "push", remote: "-origin", confirmed: true }));
    await assert.rejects(service.runLfsAction({ workspacePath: repo, action: "pull", paths: ["a,b.bin"] }));

    const clone = join(dir.path, "clone");
    await execFileWithEnv("git", ["clone", "-q", remote, clone], dir.path, { GIT_LFS_SKIP_SMUDGE: "1" });
    await git(clone, "lfs", "install", "--local");
    assert.ok(isPointerFile(await readFile(join(clone, "model.bin"), "utf8")), "the clone holds only the pointer");
    overview = await service.getLfsOverview({ workspacePath: clone });
    assert.equal(overview.files[0]!.state, "pointer");
    await service.runLfsAction({ workspacePath: clone, action: "pull", paths: ["model.bin"] });
    overview = await service.getLfsOverview({ workspacePath: clone });
    assert.equal(overview.files[0]!.state, "materialized");
    assert.deepEqual(await readFile(join(clone, "model.bin")), await readFile(join(repo, "model.bin")));

    await service.runLfsAction({ workspacePath: repo, action: "untrack", pattern: "*.bin" });
    assert.deepEqual((await service.getLfsOverview({ workspacePath: repo })).patterns, []);

    // A local remote has no locking API: Git LFS's own refusal surfaces, nothing is invented.
    await assert.rejects(service.runLfsAction({ workspacePath: repo, action: "lock", path: "model.bin" }), /git lfs lock failed/u);
    const locks = await service.listLfsLocks({ workspacePath: repo }).catch((error: unknown) => error);
    if (!(locks instanceof Error)) assert.deepEqual(locks.locks, []);
  } finally {
    setGitRepositoryTrustResolver(null);
    await dir.cleanup();
  }
});

test("lock, list and unlock against a real LFS locking API", { skip: (await lfsInstalled()) ? false : "Git LFS is not installed on this machine" }, async () => {
  const dir = await makeTempDir("orvlet-lfs-locks-");
  const service = createGitService();
  setGitRepositoryTrustResolver(async () => "trusted");
  const locks = new Map<string, { id: string; path: string; locked_at: string; owner: { name: string } }>();
  let nextId = 0;
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const body = chunks.length > 0 ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    const send = (status: number, value: unknown) => { response.writeHead(status, { "content-type": "application/json" }); response.end(JSON.stringify(value)); };
    if (request.method === "POST" && url.pathname === "/locks/verify") return send(200, { ours: [], theirs: [] });
    if (request.method === "GET" && url.pathname === "/locks") return send(200, { locks: [...locks.values()] });
    if (request.method === "POST" && url.pathname === "/locks") {
      if (locks.size > 0) return send(409, { message: "already locked" });
      const id = String(++nextId);
      const lock = { id, path: String(body.path ?? ""), locked_at: new Date().toISOString(), owner: { name: "Fixture User" } };
      locks.set(id, lock);
      return send(200, { lock });
    }
    const unlock = /^\/locks\/([^/]+)\/unlock$/u.exec(url.pathname);
    if (request.method === "POST" && unlock) {
      const lock = locks.get(decodeURIComponent(unlock[1]!));
      if (!lock) return send(404, { message: "no such lock" });
      locks.delete(lock.id);
      return send(200, { lock });
    }
    return send(404, { message: "not found" });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  try {
    const repo = await initRepo(join(dir.path, "repo"));
    await git(repo, "lfs", "install", "--local");
    await git(repo, "config", "lfs.url", `http://127.0.0.1:${port}/`);
    await git(repo, "config", "lfs.locksverify", "false");
    await writeFile(join(repo, "model.bin"), randomBytes(5000));
    await git(repo, "add", "model.bin");
    await git(repo, "commit", "-q", "-m", "add model");

    const locked = await service.runLfsAction({ workspacePath: repo, action: "lock", path: "model.bin" });
    assert.equal(locked.message, "Locked model.bin.");
    assert.equal(locked.lock?.path, "model.bin");
    assert.equal(locked.lock?.owner, "Fixture User");
    const listed = await service.listLfsLocks({ workspacePath: repo });
    assert.equal(listed.locks.length, 1);
    assert.equal(listed.locks[0]!.path, "model.bin");
    assert.equal(listed.locks[0]!.owner, "Fixture User");

    const unlocked = await service.runLfsAction({ workspacePath: repo, action: "unlock", lockId: locked.lock!.id });
    assert.equal(unlocked.message, "Unlocked.");
    assert.deepEqual((await service.listLfsLocks({ workspacePath: repo })).locks, []);
  } finally {
    setGitRepositoryTrustResolver(null);
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await dir.cleanup();
  }
});

// Row 1039: lock management against the real reference server (git-lfs/lfs-test-server, a Go binary),
// not a scripted HTTP double. Set ORVLET_LFS_TEST_SERVER to the built binary; without it the test skips
// with that reason (build: GOBIN=<dir> go install github.com/git-lfs/lfs-test-server@latest).
const lfsServerBinary = process.env.ORVLET_LFS_TEST_SERVER;
test("transfer, lock, conflict, list and unlock against the real lfs-test-server", { skip: lfsServerBinary && (await lfsInstalled()) ? false : "Set ORVLET_LFS_TEST_SERVER to a lfs-test-server binary" }, async () => {
  const dir = await makeTempDir("orvlet-lfs-real-server-");
  const service = createGitService();
  setGitRepositoryTrustResolver(async () => "trusted");
  const port = 20000 + Math.floor(Math.random() * 20000);
  const server = spawn(lfsServerBinary!, [], {
    cwd: dir.path,
    env: { ...process.env, LFS_LISTEN: `tcp://127.0.0.1:${port}`, LFS_HOST: `127.0.0.1:${port}`, LFS_SCHEME: "http", LFS_ISPUBLIC: "false", LFS_ADMINUSER: "fixture", LFS_ADMINPASS: "fixture-pass", LFS_CONTENTPATH: join(dir.path, "content"), LFS_METADB: join(dir.path, "meta.db") },
    stdio: "ignore",
  });
  try {
    const url = `http://fixture:fixture-pass@127.0.0.1:${port}/fixture/repo`;
    for (let attempt = 0; attempt < 50; attempt += 1) {
      if ((await fetch(`http://127.0.0.1:${port}/`).catch(() => null)) !== null) break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    const one = await initRepo(join(dir.path, "one"));
    await git(one, "lfs", "install", "--local");
    await git(one, "config", "lfs.url", url);
    await git(one, "config", "lfs.locksverify", "true");
    await service.runLfsAction({ workspacePath: one, action: "track", pattern: "*.bin" });
    await writeFile(join(one, "model.bin"), randomBytes(5000));
    await git(one, "add", ".gitattributes", "model.bin");
    await git(one, "commit", "-q", "-m", "add model");
    // Real transfer: the object goes to the server's content store.
    const remote = join(dir.path, "remote.git");
    await git(dir.path, "init", "-q", "--bare", "-b", "main", remote);
    await git(one, "remote", "add", "origin", remote);
    await git(one, "push", "-q", "origin", "main");
    const pushed = await service.runLfsAction({ workspacePath: one, action: "push", remote: "origin", confirmed: true });
    assert.match(pushed.message, /Uploaded/u);

    const locked = await service.runLfsAction({ workspacePath: one, action: "lock", path: "model.bin" });
    assert.equal(locked.message, "Locked model.bin.");
    assert.equal(locked.lock?.path, "model.bin");
    assert.ok(locked.lock?.id, "the real server assigned a lock id");
    const listed = await service.listLfsLocks({ workspacePath: one });
    assert.equal(listed.locks.length, 1);
    assert.equal(listed.locks[0]!.path, "model.bin");
    // A second lock on the same path is refused by the real server.
    await assert.rejects(service.runLfsAction({ workspacePath: one, action: "lock", path: "model.bin" }), /git lfs lock failed/u);

    const unlocked = await service.runLfsAction({ workspacePath: one, action: "unlock", lockId: locked.lock!.id });
    assert.equal(unlocked.message, "Unlocked.");
    assert.deepEqual((await service.listLfsLocks({ workspacePath: one })).locks, []);

    const again = await service.runLfsAction({ workspacePath: one, action: "lock", path: "model.bin" });
    const forced = await service.runLfsAction({ workspacePath: one, action: "unlock", lockId: again.lock!.id, force: true });
    assert.equal(forced.message, "Unlocked.");
    assert.deepEqual((await service.listLfsLocks({ workspacePath: one })).locks, []);
  } finally {
    setGitRepositoryTrustResolver(null);
    server.kill("SIGTERM");
    await dir.cleanup();
  }
});

async function execFileWithEnv(command: string, args: string[], cwd: string, env: Record<string, string>) {
  await exec(command, args, { cwd, env: { ...process.env, ...FIXTURE_GIT_ENV, ...env } });
}

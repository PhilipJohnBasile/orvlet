// Run with: pnpm exec tsx --test tests/serve-access-control.test.ts (needs the built CLI bundle).
// specs/serve-access-control.md: local users, groups and permissions in SQLite, enforced by the real
// `orvlet serve` from the CLI bundle over HTTP on 127.0.0.1, with a scripted model and an isolated HOME.
import assert from "node:assert/strict";
import { chmod, copyFile, mkdir, realpath, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { after, before } from "node:test";
import { AccessStore, normalizePermission } from "../apps/orvlet-cli/packages/cli/src/serve/access-store.ts";
import {
  api,
  cliBundleAvailable,
  createTestHome,
  ownerToken,
  rawRequest,
  runCli,
  startFakeModel,
  startServe,
  waitFor,
  type FakeModel,
  type RunningServe,
  type TestHome,
} from "./support/headlessServer.ts";

let model: FakeModel;
let home: TestHome;
let serve: RunningServe;
let other: string;
const skip = !cliBundleAvailable;

async function cli(...args: string[]): Promise<string> {
  const result = await runCli(["serve", ...args], { env: home.env, cwd: home.workspace });
  assert.equal(result.code, 0, `${args.join(" ")}: ${result.stderr}`);
  return result.stdout;
}

async function addDevice(role: string, name: string): Promise<string> {
  return (await cli("devices", "add", "--name", name, "--role", role)).trim().split("\n").at(-1)!;
}

before(async () => {
  if (skip) return;
  model = await startFakeModel([]);
  home = await createTestHome(model.port);
  other = join(home.home, "other");
  await mkdir(other, { recursive: true });
  other = await realpath(other);
  serve = await startServe(["--workspace", home.workspace, "--workspace", other], home.env, home.workspace);
});

after(async () => {
  if (skip) return;
  await serve?.stop();
  await model?.close();
  await home?.cleanup();
});

test("the store validates names and permissions, cascades removals and keeps a private file", { skip }, async () => {
  const store = new AccessStore(join(home.home, "scratch-store"));
  await store.addUser("alice", "user");
  await assert.rejects(store.addUser("alice"), /exists/u);
  await assert.rejects(store.addUser("bad name"), /1 to 64 letters/u);
  await store.addGroup("devs");
  await assert.rejects(store.grant("devs", "runs.delete"), /Unknown permission runs\.delete/u);
  await assert.rejects(store.grant("devs", "workspace:relative/path"), /absolute folder/u);
  assert.equal(normalizePermission("workspace:/tmp/x/"), "workspace:/tmp/x");
  assert.equal(await store.grant("devs", "mode:plan"), "mode:plan");
  await store.addMember("devs", "alice");
  await store.linkDevice("device-1234567890abcd", "alice");
  assert.deepEqual((await store.listGroups())[0], { name: "devs", permissions: ["mode:plan"], members: ["alice"] });
  await store.removeUser("alice");
  assert.deepEqual((await store.listGroups())[0]!.members, []);
  assert.equal((await store.deviceUserNames()).size, 0, "the device link went with the user");
  assert.equal((await stat(store.path)).mode & 0o777, 0o600);
  const db = new DatabaseSync(store.path, { readOnly: true });
  assert.equal((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version, 1);
  db.close();
});

test("linked users are held to their role and groups; unlinked devices keep their role", { skip, timeout: 120_000 }, async () => {
  const unlinked = await addDevice("start", "laptop");
  const bob = await addDevice("start", "bob-laptop");
  const viewOnly = await addDevice("view", "carol-tablet");

  // No database yet: every device has its role alone, and listing devices does not create one.
  const agents = await api(serve, bob, "GET", "/v1/agents");
  assert.equal(agents.status, 200);
  await cli("devices", "list");
  assert.equal(await stat(join(home.home, ".orvlet", "cli", "serve", "access.db")).then(() => true, () => false), false);

  await cli("users", "add", "bob");
  await cli("devices", "link", "bob-laptop", "bob");
  const pending = await api(serve, bob, "GET", "/v1/runs");
  assert.equal(pending.status, 403);
  assert.match(pending.body.error.message, /waiting for an administrator's approval/u);

  await cli("users", "set-role", "bob", "user");
  const noGroup = await api(serve, bob, "POST", "/v1/agents/default/run", { prompt: "Hello", cwd: home.workspace });
  assert.equal(noGroup.status, 403);
  assert.match(noGroup.body.error.message, /Your groups do not allow runs\.start\./u);

  await cli("groups", "add", "project-team");
  await cli("groups", "add-member", "project-team", "bob");
  for (const permission of ["runs.start", "runs.view", `workspace:${home.workspace}`, "mode:build"])
    await cli("groups", "grant", "project-team", permission);

  const wrongFolder = await api(serve, bob, "POST", "/v1/agents/default/run", { prompt: "Hello", cwd: other });
  assert.equal(wrongFolder.status, 403);
  assert.match(wrongFolder.body.error.message, /do not allow runs in .*other/u);
  const wrongMode = await api(serve, bob, "POST", "/v1/agents/default/run", { prompt: "Hello", cwd: home.workspace, mode: "edit" });
  assert.equal(wrongMode.status, 403);
  assert.match(wrongMode.body.error.message, /do not allow the edit mode/u);

  const started = await api(serve, bob, "POST", "/v1/agents/default/run", { prompt: "Hello", cwd: home.workspace });
  assert.equal(started.status, 201, JSON.stringify(started.body));
  const runId = started.body.run.id as string;
  await waitFor(async () => {
    const run = await api(serve, bob, "GET", `/v1/runs/${runId}`);
    return run.body.run?.status === "idle" || run.body.run?.lastStopReason ? true : undefined;
  });
  // Messaging needs runs.control, even with the grant.
  const message = await api(serve, bob, "POST", `/v1/runs/${runId}/messages`, { text: "More" }, started.body.grant);
  assert.equal(message.status, 403);
  assert.match(message.body.error.message, /runs\.control/u);
  // With runs.control the grant works; revoking the workspace makes the same grant stop working.
  await cli("groups", "grant", "project-team", "runs.control");
  const allowed = await api(serve, bob, "POST", `/v1/runs/${runId}/messages`, { text: "More" }, started.body.grant);
  assert.equal(allowed.status, 202, JSON.stringify(allowed.body));
  // An event stream opened while bob may read the run ends when the workspace permission is revoked.
  const stream = rawRequest(`${serve.url}/v1/runs/${runId}/events`, { headers: { authorization: `Bearer ${bob}`, accept: "text/event-stream" } });
  await new Promise((done) => setTimeout(done, 500));
  const revokedAt = Date.now();
  await cli("groups", "revoke", "project-team", `workspace:${home.workspace}`);
  let streamTimeout: ReturnType<typeof setTimeout> | undefined;
  const ended = await Promise.race([stream, new Promise<null>((done) => (streamTimeout = setTimeout(() => done(null), 15_000)))]);
  clearTimeout(streamTimeout);
  assert.ok(ended, "the open stream ended after the revocation");
  assert.equal(ended.status, 200);
  assert.match(String(ended.body), /: connected/u);
  assert.match(String(ended.body), /event: error\ndata: \{"code":"forbidden","message":"Your groups do not allow runs in [^"]+"\}/u);
  assert.ok(Date.now() - revokedAt < 15_000);
  const revoked = await api(serve, bob, "POST", `/v1/runs/${runId}/cancel`, {}, started.body.grant);
  assert.equal(revoked.status, 403);
  assert.match(revoked.body.error.message, /do not allow runs in/u);
  await cli("groups", "grant", "project-team", `workspace:${home.workspace}`);

  // The unlinked device starts a run in the other folder; bob does not see it, the unlinked device does.
  const elsewhere = await api(serve, unlinked, "POST", "/v1/agents/default/run", { prompt: "Hi", cwd: other });
  assert.equal(elsewhere.status, 201, JSON.stringify(elsewhere.body));
  const bobList = await api(serve, bob, "GET", "/v1/runs");
  assert.deepEqual(bobList.body.runs.map((run: { id: string }) => run.id), [runId]);
  const hidden = await api(serve, bob, "GET", `/v1/runs/${elsewhere.body.run.id}`);
  assert.equal(hidden.status, 403);
  const allRuns = await api(serve, unlinked, "GET", "/v1/runs");
  assert.equal(allRuns.body.runs.length, 2);

  // The device role still caps a linked administrator.
  await cli("users", "add", "carol", "--role", "admin");
  await cli("devices", "link", "carol-tablet", "carol");
  const capped = await api(serve, viewOnly, "POST", "/v1/agents/default/run", { prompt: "Hello", cwd: home.workspace });
  assert.equal(capped.status, 403);
  assert.match(capped.body.error.message, /needs the start role/u);
  assert.equal((await api(serve, viewOnly, "GET", "/v1/runs")).status, 200);

  // The Owner device can never be linked.
  const owner = await ownerToken(home.home);
  const ownerId = owner.split(".")[1]!;
  const refused = await runCli(["serve", "devices", "link", ownerId, "bob"], { env: home.env, cwd: home.workspace });
  assert.notEqual(refused.code, 0);
  assert.match(refused.stderr, /Owner device cannot be linked/u);
  assert.equal((await api(serve, owner, "GET", "/v1/runs")).body.runs.length, 2);

  // Unlinking returns the device to its role alone, without a restart.
  await cli("devices", "unlink", "bob-laptop");
  const again = await api(serve, bob, "POST", "/v1/agents/default/run", { prompt: "Hello", cwd: other });
  assert.equal(again.status, 201, JSON.stringify(again.body));
  const listed = await cli("devices", "list");
  assert.match(listed, /carol-tablet {2}\(user carol\)/u);
});

test("missing and corrupt access databases fail closed across restarts and recover from backup", { skip }, async () => {
  const pendingDevice = await addDevice("start", "pending-user-device");
  await cli("users", "add", "pending-user");
  await cli("devices", "link", "pending-user-device", "pending-user");

  const stateDir = join(home.home, ".orvlet", "cli", "serve");
  const accessPath = join(stateDir, "access.db");
  const backupPath = join(home.home, "access.db.backup");
  await copyFile(accessPath, backupPath);

  try {
    const pending = await api(serve, pendingDevice, "GET", "/v1/runs");
    assert.equal(pending.status, 403);
    assert.match(pending.body.error.message, /waiting for an administrator's approval/u);

    await rm(accessPath);
    const missingWhileRunning = await api(serve, pendingDevice, "GET", "/v1/runs");
    assert.equal(missingWhileRunning.status, 503, JSON.stringify(missingWhileRunning.body));
    assert.equal(missingWhileRunning.body.error.code, "unavailable");

    assert.equal(await serve.stop(), 0, serve.output());
    serve = await startServe(["--workspace", home.workspace, "--workspace", other], home.env, home.workspace);
    const missingAfterRestart = await api(serve, pendingDevice, "GET", "/v1/runs");
    assert.equal(missingAfterRestart.status, 503, JSON.stringify(missingAfterRestart.body));

    await copyFile(backupPath, accessPath);
    await chmod(accessPath, 0o600);
    const restored = await api(serve, pendingDevice, "GET", "/v1/runs");
    assert.equal(restored.status, 403, "restoring the database restores the linked pending user's policy");

    await writeFile(accessPath, "not a SQLite database");
    const corruptWhileRunning = await api(serve, pendingDevice, "GET", "/v1/runs");
    assert.equal(corruptWhileRunning.status, 503, JSON.stringify(corruptWhileRunning.body));
    assert.equal(corruptWhileRunning.body.error.code, "unavailable");

    assert.equal(await serve.stop(), 0, serve.output());
    serve = await startServe(["--workspace", home.workspace, "--workspace", other], home.env, home.workspace);
    const corruptAfterRestart = await api(serve, pendingDevice, "GET", "/v1/runs");
    assert.equal(corruptAfterRestart.status, 503, JSON.stringify(corruptAfterRestart.body));
    assert.equal(corruptAfterRestart.body.error.code, "unavailable");
  } finally {
    await copyFile(backupPath, accessPath);
    await chmod(accessPath, 0o600);
    await rm(backupPath, { force: true });
  }

  const restoredAfterCorruption = await api(serve, pendingDevice, "GET", "/v1/runs");
  assert.equal(restoredAfterCorruption.status, 403, "a valid database remains recoverable after a corrupt replacement");
});

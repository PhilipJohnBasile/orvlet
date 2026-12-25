import assert from "node:assert/strict";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import { spawn } from "node:child_process";
import { access, mkdir, mkdtemp, readFile, readdir, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Readable, Writable } from "node:stream";
import { after, test } from "node:test";
import type { ProjectId, SessionId, WorkspaceId } from "@orvlet/contracts";
import { manifestDigest, parseSandboxEnvManifest, sha256Hex } from "../../adapters/src/sandbox-env/manifest.ts";
import { secretPatterns, SecretRedactor } from "../../adapters/src/sandbox-env/redact.ts";
import { ANCHOR_REPLY_FD, ANCHOR_REQUEST_FD, containedArgv, SandboxAnchor, sweepSandbox } from "../../adapters/src/sandbox-env/containment.ts";
import { appendJournal, uncertainEffects } from "../../adapters/src/sandbox-env/store.ts";
import { ensureEnvironment, taskFromSession } from "../../adapters/src/sandbox-env/lifecycle.ts";
import { runInEnvironment } from "../../adapters/src/sandbox-env/run.ts";
import { sandboxEnvPaths } from "../../adapters/src/sandbox-env/store.ts";
import { createNodeSandboxEnvPort } from "../../adapters/src/sandbox-env/port.ts";
import { openStartupSqliteSessionStore } from "../../adapters/src/storage/session-store/sqlite-session-store.ts";
import { runSandboxCommand } from "../src/sandbox-command.ts";

const REAL_SANDBOX = process.env.ORVLET_TEST_REAL_SANDBOX === "1" && process.platform === "darwin";
const REAL_SKIP = REAL_SANDBOX ? false : "set ORVLET_TEST_REAL_SANDBOX=1 on macOS";

function capture() {
  let value = "";
  const stream = new Writable({
    write(chunk, _encoding, callback) {
      value += chunk.toString();
      callback();
    },
  });
  return { stream, text: () => value };
}

interface Fixture {
  home: string;
  inputs: string;
  env: NodeJS.ProcessEnv;
  /** Reads a session of the fixture's Local Host session store. */
  lookupSession: (id: string) => Promise<any>;
  cli: (argv: string[], extraEnv?: NodeJS.ProcessEnv) => Promise<{ code: number; out: string; err: string; json: any }>;
}

async function fixture(): Promise<Fixture> {
  const root = await mkdtemp(join(tmpdir(), "orvlet-sandbox-env-"));
  after(() => rm(root, { recursive: true, force: true }));
  const home = join(root, "home");
  const inputs = join(root, "inputs");
  await mkdir(home, { recursive: true });
  await mkdir(join(inputs, "src"), { recursive: true });
  await mkdir(join(inputs, "skill"), { recursive: true });
  await writeFile(join(inputs, "src", "readme.txt"), "mounted source\n");
  await writeFile(join(inputs, "data.csv"), "id,value\n1,10\n2,20\n");
  await writeFile(join(inputs, "skill", "SKILL.md"), "# Lint skill\n");
  const dbPath = join(home, ".orvlet", "sessions.db");
  const env = {
    ...process.env,
    HOME: home,
    ORVLET_STORAGE_DIR: join(home, ".orvlet"),
    ORVLET_SESSION_DB_PATH: dbPath,
    ORVLET_BROKER_SECRET_TRACKER: "synthetic-secret-1505",
  };
  delete env.ORVLET_COMMAND_SANDBOX;
  await seedTasks(dbPath);
  const lookupSession = async (id: string) => {
    const store = openStartupSqliteSessionStore({ dbPath });
    try {
      return await store.getSession(id as SessionId);
    } finally {
      store.close();
    }
  };
  const cli = async (argv: string[], extraEnv: NodeJS.ProcessEnv = {}) => {
    const out = capture();
    const err = capture();
    const code = await runSandboxCommand({
      argv: ["env", ...(argv.includes("--") ? [...argv.slice(0, argv.indexOf("--")), "--json", ...argv.slice(argv.indexOf("--"))] : [...argv, "--json"])],
      stdin: Readable.from([]),
      stdout: out.stream,
      stderr: err.stream,
      env: { ...env, ...extraEnv },
      cwd: () => root,
    });
    let json: unknown;
    try {
      json = JSON.parse(out.text().trim().split("\n").at(-1) ?? "");
    } catch {
      json = undefined;
    }
    return { code, out: out.text(), err: err.text(), json };
  };
  return { home, inputs, env, lookupSession, cli };
}

/**
 * The fixture's Local Host tasks: two tasks of the remote workspace `local:/project` (directory
 * `/project`), a local task, a subagent session of task-1 and an archived task.
 */
async function seedTasks(dbPath: string): Promise<void> {
  await mkdir(join(dbPath, ".."), { recursive: true });
  const store = openStartupSqliteSessionStore({ dbPath });
  try {
    const make = async (id: string, extra: { workspaceID?: string; parentID?: string; directory?: string } = {}) =>
      await store.createSession({
        id: id as SessionId,
        projectID: "project" as ProjectId,
        slug: id,
        directory: extra.directory ?? "/project",
        title: id,
        version: "1",
        ...(extra.workspaceID ? { workspaceID: extra.workspaceID as WorkspaceId } : {}),
        ...(extra.parentID ? { parentID: extra.parentID as SessionId } : {}),
      });
    await make("task-1", { workspaceID: "local:/project" });
    await make("task-2", { workspaceID: "local:/project" });
    await make("task-local", { directory: "/work/local" });
    await make("task-child", { workspaceID: "local:/project", parentID: "task-1" });
    await make("task-archived", { workspaceID: "local:/project" });
    await store.updateSession({ id: "task-archived" as SessionId, timeArchived: Date.now() });
  } finally {
    store.close();
  }
}

async function writeManifest(f: Fixture, overrides: Record<string, unknown> = {}): Promise<string> {
  const skillDigest = (await runSandboxEnvCommandJson(f, ["pin", join(f.inputs, "skill")])).sha256 as string;
  const manifest = {
    version: 1,
    name: "demo",
    setupRevision: "r1",
    execution: { network: "allowlist", allowedHosts: ["localhost"], resources: { timeoutSeconds: 30, cpuSeconds: 20, maxFileBytes: 1048576, maxOutputBytes: 65536 } },
    mounts: [{ name: "src", source: join(f.inputs, "src"), access: "read-only" }],
    staged: [{ source: join(f.inputs, "data.csv"), target: "inputs/data.csv", sha256: sha256Hex(await readFile(join(f.inputs, "data.csv"))) }],
    bundles: [{ kind: "skill", name: "lint", source: join(f.inputs, "skill"), sha256: skillDigest }],
    secrets: [{ name: "tracker", url: "http://127.0.0.1:9/api" }],
    artifacts: ["outputs"],
    cachePaths: ["cache"],
    sessionState: { retainSnapshots: 3 },
    inference: { provider: "local:orvlet-engine" },
    ...overrides,
  };
  const path = join(f.inputs, `manifest-${Math.random().toString(16).slice(2)}.json`);
  await writeFile(path, JSON.stringify(manifest, null, 2));
  return path;
}

async function runSandboxEnvCommandJson(f: Fixture, argv: string[]): Promise<Record<string, unknown>> {
  const result = await f.cli(argv);
  assert.equal(result.code, 0, result.err);
  return result.json as Record<string, unknown>;
}

async function createApproved(f: Fixture, manifestPath: string) {
  const pending = await f.cli(["create", manifestPath, "--task", "task-1", "--workspace", "local:/project"]);
  assert.equal(pending.code, 2, "create without approval must refuse");
  assert.match(pending.err, /Approval required/u);
  const digest = (pending.json as { digest: string }).digest;
  const created = await f.cli(["create", manifestPath, "--task", "task-1", "--workspace", "local:/project", "--approve", digest]);
  assert.equal(created.code, 0, created.err);
  return { digest, created: created.json as any };
}

test("manifest validation rejects unsafe shapes and digests are canonical", () => {
  const base = {
    version: 1,
    name: "demo",
    setupRevision: "r1",
    execution: { network: "off" },
    artifacts: ["outputs"],
  };
  const parsed = parseSandboxEnvManifest(JSON.stringify(base));
  const reordered = parseSandboxEnvManifest(JSON.stringify({ artifacts: ["outputs"], setupRevision: "r1", name: "demo", execution: { network: "off" }, version: 1 }));
  assert.equal(manifestDigest(parsed), manifestDigest(reordered));
  for (const bad of [
    { ...base, secrets: [{ name: "x", url: "https://example.com" }] },
    { ...base, artifacts: ["../escape"] },
    { ...base, artifacts: ["meta/x"] },
    { ...base, execution: { network: "on" } },
    { ...base, staged: [{ source: "/tmp/a", target: "outputs/a", sha256: "0".repeat(64) }] },
    { ...base, cachePaths: ["outputs"] },
    { ...base, extra: true },
  ]) {
    assert.throws(() => parseSandboxEnvManifest(JSON.stringify(bad)), /manifest is invalid/u);
  }
});

test("redactor removes secrets split across chunks and their encodings", async () => {
  const redactor = new SecretRedactor(secretPatterns(new Map([["tracker", "s3cret-value"]])), 1 << 20);
  const chunks: Buffer[] = [];
  redactor.on("data", (chunk: Buffer) => chunks.push(chunk));
  const done = new Promise((resolve) => redactor.on("end", resolve));
  redactor.write("Bearer s3cr");
  redactor.write("et-value and ");
  redactor.write(Buffer.from("s3cret-value").toString("base64"));
  redactor.end(" end");
  await done;
  const text = Buffer.concat(chunks).toString();
  assert.equal(text, "Bearer [redacted:tracker] and [redacted:tracker] end");
});

test("create, warm reuse, snapshot approval, owned destroy and fail-closed rehydration", async () => {
  const f = await fixture();
  const manifestPath = await writeManifest(f);
  const { digest, created } = await createApproved(f, manifestPath);
  const lease1 = created.owner.lease;
  const instance1 = created.instancePath as string;
  assert.equal(await readFile(join(instance1, "work", "inputs", "data.csv"), "utf8"), "id,value\n1,10\n2,20\n");
  assert.equal(await readFile(join(instance1, "bundles", "skill", "lint", "SKILL.md"), "utf8"), "# Lint skill\n");

  // Warm reuse keeps instance and lease; another task is refused.
  const warm = await f.cli(["create", manifestPath, "--task", "task-1", "--workspace", "local:/project", "--approve", digest]);
  assert.equal((warm.json as any).warm, true);
  assert.equal((warm.json as any).owner.lease.id, lease1.id);
  const other = await f.cli(["create", manifestPath, "--task", "task-2", "--workspace", "local:/project", "--approve", digest]);
  assert.equal(other.code, 1);
  assert.match(other.err, /another task/u);

  // Outputs and caches the task produced (written directly; real runs are covered below).
  await mkdir(join(instance1, "work", "outputs"), { recursive: true });
  await writeFile(join(instance1, "work", "outputs", "result.json"), '{"sum":30}\n');
  await mkdir(join(instance1, "work", "cache"), { recursive: true });
  await writeFile(join(instance1, "work", "cache", "warm.bin"), "cache");
  await writeFile(join(instance1, "work", "scratch.txt"), "ephemeral");

  assert.equal((await f.cli(["snapshot", "demo", "--lease", "l-0000000000000000"])).code, 1, "stale lease refused");
  const snap = await runSandboxEnvCommandJson(f, ["snapshot", "demo", "--lease", lease1.id]);
  assert.equal((await f.cli(["approve-snapshot", "demo", snap.id as string, "--digest", "0".repeat(64)])).code, 1);
  await runSandboxEnvCommandJson(f, ["approve-snapshot", "demo", snap.id as string, "--digest", snap.digest as string]);

  // Rehydrate refuses while the instance exists.
  assert.match((await f.cli(["rehydrate", "demo", "--task", "task-1", "--workspace", "local:/project"])).err, /still exists/u);

  // Destroy removes only the owned instance; a decoy sibling and a link are untouched/refused.
  const decoy = join(f.home, ".orvlet", "workspace", "sandbox-env-i-aaaaaaaaaaaaaaaa");
  await mkdir(decoy, { recursive: true });
  await writeFile(join(decoy, "keep.txt"), "not owned");
  await runSandboxEnvCommandJson(f, ["destroy", "demo", "--lease", lease1.id]);
  await assert.rejects(access(instance1));
  assert.equal(await readFile(join(decoy, "keep.txt"), "utf8"), "not owned");

  // An in-flight effect whose outcome is unknown (the CLI died between intent and result).
  const envFolder = join(f.home, ".orvlet", "cli", "sandbox-environments", "demo");
  await appendJournal(envFolder, { kind: "intent", effectId: "e-1111111111111111", leaseId: lease1.id, instanceId: lease1.instanceId, argv: ["deploy"], at: new Date().toISOString() });

  const instancesBefore = (await readdir(join(f.home, ".orvlet", "workspace"))).sort();
  // Fail closed: wrong owner, missing mount, missing secret, changed bundle.
  assert.match((await f.cli(["rehydrate", "demo", "--task", "task-2", "--workspace", "local:/project"])).err, /another task/u);
  assert.match((await f.cli(["rehydrate", "demo", "--task", "task-1", "--workspace", "/project"])).err, /belongs to the workspace local:\/project, not \/project/u);
  assert.match((await f.cli(["rehydrate", "demo", "--task", "task-missing"])).err, /No Local Host task with the id task-missing/u);
  await rename(join(f.inputs, "src"), join(f.inputs, "src-moved"));
  assert.match((await f.cli(["rehydrate", "demo", "--task", "task-1", "--workspace", "local:/project"])).err, /Mount "src" is missing/u);
  await rename(join(f.inputs, "src-moved"), join(f.inputs, "src"));
  assert.match(
    (await f.cli(["rehydrate", "demo", "--task", "task-1", "--workspace", "local:/project"], { ORVLET_BROKER_SECRET_TRACKER: "" })).err,
    /No secret is available for "tracker"/u,
  );
  await writeFile(join(f.inputs, "skill", "SKILL.md"), "# tampered\n");
  assert.match((await f.cli(["rehydrate", "demo", "--task", "task-1", "--workspace", "local:/project"])).err, /does not match its pinned digest/u);
  await writeFile(join(f.inputs, "skill", "SKILL.md"), "# Lint skill\n");
  assert.deepEqual((await readdir(join(f.home, ".orvlet", "workspace"))).sort(), instancesBefore, "failed rehydrations created nothing");

  const rehydrated = await runSandboxEnvCommandJson(f, ["rehydrate", "demo", "--task", "task-1", "--workspace", "local:/project"]);
  const lease2 = (rehydrated.owner as any).lease;
  assert.equal(lease2.epoch, 2);
  assert.notEqual(lease2.id, lease1.id);
  assert.notEqual(lease2.instanceId, lease1.instanceId);
  assert.deepEqual((rehydrated.owner as any).owner, { taskId: "task-1", workspaceIdentity: "local:/project" });
  assert.equal(rehydrated.outputDigest, snap.digest);
  assert.deepEqual((rehydrated.uncertain as any[]).map((effect) => effect.effectId), ["e-1111111111111111"]);
  const instance2 = rehydrated.instancePath as string;
  assert.equal(await readFile(join(instance2, "work", "outputs", "result.json"), "utf8"), '{"sum":30}\n');
  await assert.rejects(access(join(instance2, "work", "scratch.txt")), "ephemeral files are not restored");
  await assert.rejects(access(join(instance2, "work", "cache")), "caches are not restored");
  assert.equal(await readFile(join(instance2, "work", "inputs", "data.csv"), "utf8"), "id,value\n1,10\n2,20\n");

  // Stale lease refused; uncertain effect blocks runs until reconciled (never replayed).
  assert.match((await f.cli(["run", "demo", "--lease", lease1.id, "--", "/usr/bin/true"])).err, /stale/u);
  assert.match((await f.cli(["run", "demo", "--lease", lease2.id, "--", "/usr/bin/true"])).err, /unknown outcome; reconcile/u);
  await runSandboxEnvCommandJson(f, ["reconcile", "demo", "--task", "task-1", "--workspace", "local:/project", "--effect", "e-1111111111111111", "--outcome", "not-applied"]);
  const status = await runSandboxEnvCommandJson(f, ["status", "demo"]);
  assert.deepEqual(status.uncertainEffects, []);
  assert.deepEqual(status.inference, { provider: "local:orvlet-engine", providedByEnvironment: false });

  // A link in place of the instance folder is never followed by destroy.
  const target = join(f.inputs, "victim");
  await mkdir(target);
  await writeFile(join(target, "important.txt"), "keep");
  await rename(instance2, `${instance2}-moved`);
  await symlink(target, instance2);
  assert.match((await f.cli(["destroy", "demo", "--lease", lease2.id])).err, /not a real folder/u);
  assert.equal(await readFile(join(target, "important.txt"), "utf8"), "keep");
});

test("update invalidates caches only when the setup changed and needs a new approval", async () => {
  const f = await fixture();
  const first = await writeManifest(f);
  const { created } = await createApproved(f, first);
  const work = join(created.instancePath, "work");
  await mkdir(join(work, "cache"), { recursive: true });
  await writeFile(join(work, "cache", "a"), "a");
  const same = await writeManifest(f, { sessionState: { retainSnapshots: 4 } });
  const sameDigest = (await f.cli(["update", same, "--task", "task-1", "--workspace", "local:/project", "--lease", created.owner.lease.id])).json as any;
  assert.equal(sameDigest.approvalRequired, true);
  const kept = await runSandboxEnvCommandJson(f, ["update", same, "--task", "task-1", "--workspace", "local:/project", "--lease", created.owner.lease.id, "--approve", sameDigest.digest]);
  assert.equal(kept.setupChanged, false);
  await access(join(work, "cache", "a"));
  const next = await writeManifest(f, { setupRevision: "r2" });
  const nextDigest = ((await f.cli(["update", next, "--task", "task-1", "--workspace", "local:/project", "--lease", created.owner.lease.id])).json as any).digest;
  const changed = await runSandboxEnvCommandJson(f, ["update", next, "--task", "task-1", "--workspace", "local:/project", "--lease", created.owner.lease.id, "--approve", nextDigest]);
  assert.equal(changed.setupChanged, true);
  assert.deepEqual(changed.clearedCaches, ["cache"]);
  await assert.rejects(access(join(work, "cache")));
  // Approvals are refused from inside a sandboxed command.
  assert.match((await f.cli(["update", first, "--task", "task-1", "--workspace", "local:/project", "--lease", created.owner.lease.id, "--approve", "x"], { ORVLET_COMMAND_SANDBOX: "workspace-write" })).err, /inside a sandboxed command/u);
});

// Links a command can plant in its own writable work folder (row 1505 verifier probe). The CLI
// runs update, snapshot and cache clearing outside the sandbox, so it must never follow them.
async function plantLinks(work: string, host: string): Promise<void> {
  await rm(join(work, "inputs", "data.csv"), { force: true });
  await symlink(join(host, "precious.txt"), join(work, "inputs", "data.csv"));
  await symlink(host, join(work, "cache"));
  await symlink(join(host, "outputs"), join(work, "outputs"));
}

async function hostVictim(f: Fixture): Promise<string> {
  const host = join(f.inputs, "host");
  await mkdir(join(host, "outputs"), { recursive: true });
  await mkdir(join(host, "pip"), { recursive: true });
  await writeFile(join(host, "pip", "keep.txt"), "must survive\n");
  await writeFile(join(host, "precious.txt"), "PRECIOUS ORIGINAL\n");
  await writeFile(join(host, "outputs", "result.txt"), "HOST FILE\n");
  return host;
}

test("update, cache clearing and snapshot refuse links planted in the work folder", async () => {
  const f = await fixture();
  const first = await writeManifest(f, { artifacts: ["outputs/result.txt"], cachePaths: ["cache/pip"] });
  const { created } = await createApproved(f, first);
  const lease = created.owner.lease.id;
  const host = await hostVictim(f);
  await plantLinks(join(created.instancePath, "work"), host);

  const snap = await f.cli(["snapshot", "demo", "--lease", lease]);
  assert.equal(snap.code, 1, "snapshot must refuse an artifact path through a link");
  assert.match(snap.err, /symbolic link/u);
  assert.deepEqual(await readdir(join(f.home, ".orvlet", "cli", "sandbox-environments", "demo", "snapshots")).catch(() => []), []);

  const next = await writeManifest(f, { artifacts: ["outputs/result.txt"], cachePaths: ["cache/pip"], setupRevision: "r2" });
  const digest = ((await f.cli(["update", next, "--task", "task-1", "--workspace", "local:/project", "--lease", lease])).json as any).digest;
  const update = await f.cli(["update", next, "--task", "task-1", "--workspace", "local:/project", "--lease", lease, "--approve", digest]);
  assert.equal(update.code, 1, "update must refuse links in cache and staged paths");
  assert.match(update.err, /symbolic link/u);
  assert.equal(await readFile(join(host, "pip", "keep.txt"), "utf8"), "must survive\n");
  assert.equal(await readFile(join(host, "precious.txt"), "utf8"), "PRECIOUS ORIGINAL\n");
  // Nothing was changed: the previously approved manifest is still in force.
  const status = await runSandboxEnvCommandJson(f, ["status", "demo"]);
  assert.equal(status.setupRevision, "r1");
});

test("a link as the final staged or cache component is refused and never written through", async () => {
  const f = await fixture();
  const first = await writeManifest(f, { cachePaths: ["cache"] });
  const { created } = await createApproved(f, first);
  const lease = created.owner.lease.id;
  const host = await hostVictim(f);
  const work = join(created.instancePath, "work");
  await rm(join(work, "inputs", "data.csv"));
  await symlink(join(host, "precious.txt"), join(work, "inputs", "data.csv"));
  const next = await writeManifest(f, { cachePaths: ["cache"], setupRevision: "r2" });
  const digest = ((await f.cli(["update", next, "--task", "task-1", "--workspace", "local:/project", "--lease", lease])).json as any).digest;
  const update = await f.cli(["update", next, "--task", "task-1", "--workspace", "local:/project", "--lease", lease, "--approve", digest]);
  assert.equal(update.code, 1);
  assert.match(update.err, /inputs\/data\.csv is a symbolic link/u);
  assert.equal(await readFile(join(host, "precious.txt"), "utf8"), "PRECIOUS ORIGINAL\n");
  // With the link gone the same approved update succeeds and reinstalls the staged file.
  await rm(join(work, "inputs", "data.csv"));
  const ok = await runSandboxEnvCommandJson(f, ["update", next, "--task", "task-1", "--workspace", "local:/project", "--lease", lease, "--approve", digest]);
  assert.equal(ok.setupChanged, true);
  assert.equal(await readFile(join(work, "inputs", "data.csv"), "utf8"), "id,value\n1,10\n2,20\n");
});

test("real sandbox: links planted by a run are refused by snapshot and update, and destroy keeps host files", { skip: REAL_SKIP }, async () => {
  const f = await fixture();
  const first = await writeManifest(f, { execution: { network: "off" }, secrets: [], artifacts: ["outputs/result.txt"], cachePaths: ["cache/pip"] });
  const { created } = await createApproved(f, first);
  const lease = created.owner.lease.id;
  const host = await hostVictim(f);
  const plant = await f.cli([
    "run", "demo", "--lease", lease, "--", "/bin/sh", "-c",
    `ln -s '${host}' cache && rm -f inputs/data.csv && ln -s '${join(host, "precious.txt")}' inputs/data.csv && ln -s '${join(host, "outputs")}' outputs`,
  ]);
  assert.equal(plant.code, 0, plant.err);
  const snap = await f.cli(["snapshot", "demo", "--lease", lease]);
  assert.equal(snap.code, 1);
  assert.match(snap.err, /Artifact outputs\/result\.txt: outputs is a symbolic link/u);
  const next = await writeManifest(f, { execution: { network: "off" }, secrets: [], artifacts: ["outputs/result.txt"], cachePaths: ["cache/pip"], setupRevision: "r2" });
  const digest = ((await f.cli(["update", next, "--task", "task-1", "--workspace", "local:/project", "--lease", lease])).json as any).digest;
  const update = await f.cli(["update", next, "--task", "task-1", "--workspace", "local:/project", "--lease", lease, "--approve", digest]);
  assert.equal(update.code, 1);
  assert.match(update.err, /Cache path cache\/pip: cache is a symbolic link/u);
  await runSandboxEnvCommandJson(f, ["destroy", "demo", "--lease", lease]);
  await assert.rejects(access(created.instancePath));
  assert.equal(await readFile(join(host, "pip", "keep.txt"), "utf8"), "must survive\n");
  assert.equal(await readFile(join(host, "precious.txt"), "utf8"), "PRECIOUS ORIGINAL\n");
  assert.equal(await readFile(join(host, "outputs", "result.txt"), "utf8"), "HOST FILE\n");
});

function listen(host: string, handler: (path: string, headers: IncomingHttpHeaders) => { status: number; headers?: Record<string, string>; body: string }): Promise<{ server: Server; port: number; seen: IncomingHttpHeaders[] }> {
  const seen: IncomingHttpHeaders[] = [];
  const server = createServer((request, response) => {
    seen.push(request.headers);
    const answer = handler(request.url ?? "/", request.headers);
    response.writeHead(answer.status, answer.headers ?? {});
    response.end(answer.body);
  });
  return new Promise((resolve) => server.listen(0, host, () => resolve({ server, port: (server.address() as { port: number }).port, seen })));
}

test("real sandbox: runs are confined and the broker secret never leaks", { skip: REAL_SKIP }, async () => {
  const f = await fixture();
  // Dual-stack: the proxy may resolve localhost to ::1 or 127.0.0.1.
  const other = await listen("::", () => ({ status: 200, body: "other host\n" }));
  const tracker = await listen("127.0.0.1", (path, headers) =>
    path.startsWith("/api/redirect")
      ? { status: 302, headers: { location: `http://localhost:${other.port}/collect` }, body: "" }
      : { status: 200, body: `echo:${headers.authorization ?? "none"}\n` },
  );
  try {
    const manifestPath = await writeManifest(f, { secrets: [{ name: "tracker", url: `http://127.0.0.1:${tracker.port}/api` }] });
    const { created } = await createApproved(f, manifestPath);
    const lease = created.owner.lease.id;
    const sh = (script: string) => ["run", "demo", "--lease", lease, "--", "/bin/sh", "-c", script];
    // A run lock left by a CLI process that no longer exists does not block the next run.
    await writeFile(join(f.home, ".orvlet", "cli", "sandbox-environments", "demo", "run.lock"), "999999");
    const write = await f.cli(sh('mkdir -p outputs && cat inputs/data.csv | wc -l | tr -d " " > outputs/lines.txt && cat "$ORVLET_SANDBOX_ENV_MOUNTS/src/readme.txt"'));
    assert.equal(write.code, 0, write.err);
    assert.match(write.out, /mounted source/u);
    // Read-only mount and bundles are not writable; the state folder is hidden.
    assert.notEqual((await f.cli(sh('echo x > "$ORVLET_SANDBOX_ENV_MOUNTS/src/new.txt"'))).code, 0);
    assert.notEqual((await f.cli(sh('echo x > "$ORVLET_SANDBOX_ENV_BUNDLES/skill/lint/SKILL.md"'))).code, 0);
    assert.notEqual((await f.cli(sh(`cat "${join(f.home, ".orvlet", "cli", "sandbox-environments", "demo", "owner.json")}"`))).code, 0);
    // Echoed secret is redacted; the command environment does not hold it.
    const echo = await f.cli(sh('curl -sS "$ORVLET_BROKER_TRACKER_URL/echo"; env | grep -c synthetic-secret-1505 || true'));
    assert.match(echo.out, /echo:Bearer \[redacted:tracker\]/u);
    assert.doesNotMatch(echo.out, /synthetic-secret-1505/u);
    assert.equal(tracker.seen.at(-1)?.authorization, "Bearer synthetic-secret-1505");
    // Redirect to an allowed host does not carry the secret; a disallowed host is refused.
    const redirect = await f.cli(sh('curl -sS -L "$ORVLET_BROKER_TRACKER_URL/redirect"'));
    assert.match(redirect.out, /other host/u);
    assert.equal(other.seen.at(-1)?.authorization, undefined);
    const denied = await f.cli(sh(`curl -sS -o /dev/null -w "%{http_code}" http://127.0.0.1:${other.port}/direct`));
    assert.match(denied.err, /network access to 127\.0\.0\.1:\d+ was refused/u);
    assert.equal(other.seen.length, 1, "the disallowed request never reached the service");
  } finally {
    tracker.server.close();
    other.server.close();
  }
});

const DARWIN_SKIP = process.platform === "darwin" ? false : "process sweeps are qualified on macOS only";

/** Perl one-liner: double fork, setsid, record its pid, then write an increasing counter. */
function daemonScript(counter: string, pidFile: string, extra = ""): string {
  return `use POSIX (); exit 0 if fork(); POSIX::setsid(); exit 0 if fork(); ${extra} open(STDIN,"</dev/null"); open(STDOUT,">/dev/null"); open(STDERR,">/dev/null"); open(my $p, ">", "${pidFile}"); print $p $$; close $p; my $n=0; for (1..240) { $n++; open(my $f, ">", "${counter}"); print $f $n; close $f; select(undef,undef,undef,0.25); }`;
}

const sleep = (ms: number) => new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** Kills (only) the daemons these tests started, by the pids they recorded. */
async function killRecorded(pidFiles: string[]): Promise<void> {
  for (const file of pidFiles) {
    const pid = Number((await readFile(file, "utf8").catch(() => "")).trim());
    if (pid > 1 && alive(pid)) process.kill(pid, "SIGKILL");
  }
}

async function readCount(path: string): Promise<number> {
  return Number((await readFile(path, "utf8").catch(() => "-1")).trim());
}

async function waitFor(path: string, timeoutMs = 5_000, gaveUp: () => boolean = () => false): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline && !gaveUp() && !(await access(path).then(() => true, () => false))) await sleep(50);
}

test("journal: a result that left processes running keeps the effect uncertain until reconciled", async () => {
  const intent = { kind: "intent", effectId: "e-2222222222222222", leaseId: "l-2222222222222222", instanceId: "i-2222222222222222", argv: ["x"], at: "t" } as const;
  const lingering = { kind: "result", effectId: intent.effectId, exitCode: 0, lingering: [{ pid: 4242, command: "perl" }], at: "t" } as const;
  assert.deepEqual(uncertainEffects([intent]).map((effect) => effect.reason), ["no-result"]);
  assert.deepEqual(uncertainEffects([intent, lingering]).map((effect) => effect.reason), ["processes-remained"]);
  assert.deepEqual(uncertainEffects([intent, { ...lingering, lingering: [], stoppedProcesses: 2 }]), []);
  assert.deepEqual(uncertainEffects([intent, lingering, { kind: "reconciled", effectId: intent.effectId, outcome: "applied", at: "t" }]), []);
});

/** The signal rule of the command sandbox profile, the only rule the anchor relies on. */
const SAME_SANDBOX_PROFILE = "(version 1)(allow default)(deny signal)(allow signal (target same-sandbox))";

function startContained(argv: string[]) {
  const child = spawn("/usr/bin/sandbox-exec", ["-p", SAME_SANDBOX_PROFILE, ...containedArgv(argv)], { detached: true, stdio: ["ignore", "ignore", "ignore", "ignore", "pipe", "pipe"] });
  const pipes = child.stdio as unknown as Array<Readable & Writable>;
  return { child, anchor: new SandboxAnchor(pipes[ANCHOR_REQUEST_FD]!, pipes[ANCHOR_REPLY_FD]!), requests: pipes[ANCHOR_REQUEST_FD]! };
}

test("anchor: ends a double-forked setsid daemon of its own sandbox and nothing outside it", { skip: DARWIN_SKIP }, async () => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-sandbox-env-proc-"));
  const pidFiles = [join(root, "inside.pid"), join(root, "outside.pid")];
  after(async () => {
    await killRecorded(pidFiles);
    await rm(root, { recursive: true, force: true });
  });
  const inside = join(root, "inside.txt");
  const outside = join(root, "outside.txt");
  // The same daemon started outside any sandbox, by the same user: it must survive.
  const starter = spawn("/usr/bin/perl", ["-e", daemonScript(outside, pidFiles[1]!, 'chdir("/");')], { stdio: "ignore" });
  await new Promise((resolveExit) => starter.once("exit", resolveExit));
  const run = startContained(["/usr/bin/perl", "-e", daemonScript(inside, pidFiles[0]!, 'chdir("/");')]);
  const anchorPid = await run.anchor.ready();
  await new Promise((resolveExit) => run.child.once("exit", resolveExit));
  await waitFor(pidFiles[0]!);
  await waitFor(pidFiles[1]!);
  const insidePid = Number(await readFile(pidFiles[0]!, "utf8"));
  const outsidePid = Number(await readFile(pidFiles[1]!, "utf8"));
  await sleep(600);
  assert.ok((await readCount(inside)) > 0 && (await readCount(outside)) > 0, "both daemons are running");

  const report = await sweepSandbox(run.anchor, process.getuid!());
  run.anchor.quit();
  assert.deepEqual(report.killed, [insidePid], `only the sandboxed daemon is killed: ${JSON.stringify(report)}`);
  assert.deepEqual(report.remaining, []);
  assert.equal(report.killed.includes(anchorPid), false);
  assert.equal(alive(outsidePid), true, "a process outside the sandbox is never signalled");
  const frozen = await readCount(inside);
  await sleep(800);
  assert.equal(await readCount(inside), frozen, "no write after the sweep");
  assert.ok((await readCount(outside)) > 0);
});

test("anchor: when the CLI's request pipe ends without quit, the anchor sweeps on its own", { skip: DARWIN_SKIP }, async () => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-sandbox-env-proc-"));
  const pidFiles = [join(root, "daemon.pid")];
  after(async () => {
    await killRecorded(pidFiles);
    await rm(root, { recursive: true, force: true });
  });
  const counter = join(root, "count.txt");
  const run = startContained(["/usr/bin/perl", "-e", daemonScript(counter, pidFiles[0]!, 'chdir("/");')]);
  await run.anchor.ready();
  await waitFor(pidFiles[0]!);
  const daemonPid = Number(await readFile(pidFiles[0]!, "utf8"));
  await sleep(400);
  assert.ok(alive(daemonPid));
  run.requests.end();
  for (let i = 0; i < 100 && alive(daemonPid); i += 1) await sleep(100);
  assert.equal(alive(daemonPid), false, "the end-of-file sweep killed the daemon");
});

test("real sandbox: run ends a setsid daemon before its result, and destroy refuses while the folder is in use", { skip: REAL_SKIP }, async () => {
  const f = await fixture();
  const shared = join(f.inputs, "shared");
  await mkdir(shared);
  const pidFiles = [join(shared, "run-daemon.pid"), join(f.inputs, "occupant.pid")];
  after(() => killRecorded(pidFiles));
  const manifest = await writeManifest(f, {
    execution: { network: "off" },
    secrets: [],
    mounts: [{ name: "shared", source: shared, access: "read-write" }],
  });
  const { created } = await createApproved(f, manifest);
  const lease = created.owner.lease.id;
  const counter = join(shared, "count.txt");

  // 1. The run's double-forked setsid daemon (it leaves the instance folder) writes to the
  //    read-write mount; it is stopped before the result is recorded.
  const run = await f.cli(["run", "demo", "--lease", lease, "--", "/usr/bin/perl", "-e", daemonScript(counter, pidFiles[0]!, 'chdir("/");')]);
  assert.equal(run.code, 0, run.err);
  assert.match(run.err, /stopped \d+ process\(es\) the command left running/u);
  const daemonPid = Number(await readFile(pidFiles[0]!, "utf8"));
  assert.equal(alive(daemonPid), false, "the daemon was killed when the run ended");
  const afterRun = await readCount(counter);
  await sleep(1000);
  assert.equal(await readCount(counter), afterRun, "no write to the mount after the run returned");
  const journal = (await readFile(join(f.home, ".orvlet", "cli", "sandbox-environments", "demo", "journal.jsonl"), "utf8")).trim().split("\n").map((line) => JSON.parse(line));
  const result = journal.at(-1);
  assert.equal(result.kind, "result");
  assert.ok(result.stoppedProcesses >= 1);
  assert.equal(result.lingering, undefined);
  assert.deepEqual((await runSandboxEnvCommandJson(f, ["status", "demo"])).uncertainEffects, []);

  // 2. A process outside the sandbox working inside the instance folder (it could be the user's
  //    shell) makes destroy refuse with nothing removed; it is never killed.
  const occupant = spawn("/usr/bin/perl", ["-e", `open(my $p, ">", "${pidFiles[1]}"); print $p $$; close $p; sleep 60;`], { cwd: join(created.instancePath, "work"), stdio: "ignore", detached: true });
  occupant.unref();
  await waitFor(pidFiles[1]!);
  const occupantPid = Number(await readFile(pidFiles[1]!, "utf8"));
  const refused = await f.cli(["destroy", "demo", "--lease", lease]);
  assert.equal(refused.code, 1);
  assert.match(refused.err, new RegExp(`Other processes are using the instance folder: ${occupantPid} .*Nothing was removed`, "u"));
  await access(created.instancePath);
  assert.equal(alive(occupantPid), true);
  process.kill(occupantPid, "SIGKILL");
  await sleep(200);

  const destroyed = await runSandboxEnvCommandJson(f, ["destroy", "demo", "--lease", lease]);
  assert.equal(destroyed.removed, true);
  await assert.rejects(access(created.instancePath));
});

const PACKAGE_DIR = resolve(fileURLToPath(new URL("..", import.meta.url)));
const SANDBOX_COMMAND_MODULE = resolve(fileURLToPath(new URL("../src/sandbox-command.ts", import.meta.url)));

test("real sandbox: daemon counter stops when the CLI is killed mid-run, and the effect stays uncertain", { skip: REAL_SKIP }, async () => {
  const f = await fixture();
  const shared = join(f.inputs, "shared");
  await mkdir(shared);
  const pidFiles = [join(shared, "daemon.pid")];
  after(() => killRecorded(pidFiles));
  const manifest = await writeManifest(f, {
    execution: { network: "off" },
    secrets: [],
    mounts: [{ name: "shared", source: shared, access: "read-write" }],
  });
  const { created } = await createApproved(f, manifest);
  const lease = created.owner.lease.id as string;
  const counter = join(shared, "count.txt");
  // A separate CLI process runs a command that starts a setsid daemon and then keeps running.
  const script = join(f.inputs, "cli-child.mjs");
  const command = ["/bin/sh", "-c", `/usr/bin/perl -e '${daemonScript(counter, pidFiles[0]!, 'chdir("/");')}'; exec /bin/sleep 60`];
  await writeFile(
    script,
    `import { runSandboxCommand } from ${JSON.stringify(SANDBOX_COMMAND_MODULE)};
import { Readable } from "node:stream";
await runSandboxCommand({ argv: ${JSON.stringify(["env", "run", "demo", "--lease", lease, "--", ...command])}, stdin: Readable.from([]), stdout: process.stdout, stderr: process.stderr, env: process.env, cwd: () => process.cwd() });
`,
  );
  const env = { ...f.env };
  // The child runs in this package's folder: a loader given as `--import tsx` (node --import tsx
  // --test) resolves from the working folder, and a temporary folder has no node_modules.
  const cliChild = spawn(process.execPath, [...process.execArgv, script], { cwd: PACKAGE_DIR, env, stdio: ["ignore", "ignore", "pipe"] });
  let childErr = "";
  cliChild.stderr!.on("data", (chunk: Buffer) => (childErr += chunk.toString()));
  let childExit: number | null | undefined;
  cliChild.once("exit", (code) => (childExit = code));
  const spawnedAt = Date.now();
  // The child loads the CLI from source and lists processes (ps, lsof) before it starts the
  // command; on a loaded machine that takes longer than the other waits here.
  await waitFor(pidFiles[0]!, 30_000, () => childExit !== undefined);
  console.log(`# daemon pid file after ${Date.now() - spawnedAt} ms`);
  await access(pidFiles[0]!).catch(() => {
    throw new Error(`the CLI child did not start the daemon (exit ${String(childExit)}): ${childErr.slice(-2000)}`);
  });
  const daemonPid = Number(await readFile(pidFiles[0]!, "utf8"));
  await sleep(800);
  const before = await readCount(counter);
  assert.ok(before > 0, "the daemon is writing the counter");
  cliChild.kill("SIGKILL");
  for (let i = 0; i < 100 && alive(daemonPid); i += 1) await sleep(100);
  assert.equal(alive(daemonPid), false, "the anchor's end-of-file sweep killed the daemon after the CLI died");
  const frozen = await readCount(counter);
  await sleep(1000);
  assert.equal(await readCount(counter), frozen, "the counter stopped");

  // The CLI died before a result: the effect is uncertain and blocks the next run until reconciled.
  const status = await runSandboxEnvCommandJson(f, ["status", "demo"]);
  const uncertain = status.uncertainEffects as Array<{ effectId: string; reason: string }>;
  assert.equal(uncertain.length, 1);
  assert.equal(uncertain[0]!.reason, "no-result");
  const blocked = await f.cli(["run", "demo", "--lease", lease, "--", "/usr/bin/true"]);
  assert.equal(blocked.code, 1);
  assert.match(blocked.err, /unknown outcome; reconcile it/u);
  const reconciled = await f.cli(["reconcile", "demo", "--task", "task-1", "--workspace", "local:/project", "--effect", uncertain[0]!.effectId, "--outcome", "applied"]);
  assert.equal(reconciled.code, 0, reconciled.err);
  // The dead CLI's parent-death watcher works in the instance folder for its grace period (3 s).
  await sleep(3500);
  const destroyed = await runSandboxEnvCommandJson(f, ["destroy", "demo", "--lease", lease]);
  assert.equal(destroyed.removed, true);
  await sleep(500);
  assert.equal(await readCount(counter), frozen, "nothing wrote to the mount after destroy");
});

test("real sandbox: a command that kills the anchor leaves its effect uncertain (fail closed)", { skip: REAL_SKIP }, async () => {
  const f = await fixture();
  const manifest = await writeManifest(f, { execution: { network: "off" }, secrets: [] });
  const { created } = await createApproved(f, manifest);
  const lease = created.owner.lease.id as string;
  // Inside the sandbox `kill` reaches only processes of the same sandbox; the command kills all of
  // them but itself (the anchor included). Guard: it refuses to try when it can signal the test
  // runner, which is outside the sandbox.
  const killAll = `exec 2>/dev/null; kill -0 ${process.pid} && exit 99; p=2; while [ $p -le 99999 ]; do [ $p != $$ ] && kill -9 $p; p=$((p+1)); done; exit 0`;
  const run = await f.cli(["run", "demo", "--lease", lease, "--", "/bin/sh", "-c", killAll]);
  assert.notEqual(run.code, 0);
  assert.match(run.err, /uncertain until reconciled/u);
  const status = await runSandboxEnvCommandJson(f, ["status", "demo"]);
  assert.equal((status.uncertainEffects as unknown[]).length, 1);
});

test("owner tasks: unknown, subagent and archived tasks are refused; the task's own identity is recorded", async () => {
  const f = await fixture();
  const manifestPath = await writeManifest(f);
  const digest = ((await f.cli(["create", manifestPath, "--task", "task-1"])).json as { digest: string }).digest;
  const stateRoot = join(f.home, ".orvlet", "cli", "sandbox-environments");
  for (const [task, message] of [
    ["task-missing", /No Local Host task with the id task-missing\. Nothing was changed\./u],
    ["task-child", /task-child is a subagent session of task-1; name its task/u],
    ["task-archived", /Task task-archived is archived/u],
  ] as const) {
    for (const command of ["create", "approve"]) {
      const refused = await f.cli([command, manifestPath, "--task", task, "--approve", digest]);
      assert.equal(refused.code, 1, `${command} ${task}`);
      assert.match(refused.err, message);
    }
  }
  // A remote task's directory is not its identity.
  assert.match((await f.cli(["create", manifestPath, "--task", "task-1", "--workspace", "/project", "--approve", digest])).err, /belongs to the workspace local:\/project, not \/project/u);
  assert.deepEqual(await readdir(stateRoot).catch(() => []), [], "nothing was recorded for refused tasks");
  assert.deepEqual((await readdir(join(f.home, ".orvlet", "workspace")).catch(() => [])).filter((entry) => entry.startsWith("sandbox-env-")), []);

  // Without --workspace the task's own identity is recorded (a local task: its directory).
  const local = await runSandboxEnvCommandJson(f, ["create", manifestPath, "--task", "task-local", "--approve", digest]);
  assert.deepEqual((local.owner as any).owner, { taskId: "task-local", workspaceIdentity: "/work/local" });

  // A record from before tasks were bound (no identity) binds on the next change.
  const ownerPath = join(stateRoot, "demo", "owner.json");
  const legacy = JSON.parse(await readFile(ownerPath, "utf8"));
  await writeFile(ownerPath, JSON.stringify({ ...legacy, owner: { taskId: "task-local", workspaceIdentity: null } }));
  assert.match((await f.cli(["create", manifestPath, "--task", "task-1", "--approve", digest])).err, /another task/u);
  const warm = await runSandboxEnvCommandJson(f, ["create", manifestPath, "--task", "task-local", "--approve", digest]);
  assert.equal(warm.warm, true);
  assert.deepEqual(JSON.parse(await readFile(ownerPath, "utf8")).owner, { taskId: "task-local", workspaceIdentity: "/work/local" });
  // The rules themselves.
  assert.throws(() => taskFromSession("x", null), /No Local Host task with the id x/u);
  assert.deepEqual(taskFromSession("x", { id: "x", directory: "/d", workspaceID: "  ", time: {} }), { id: "x", workspaceIdentity: "/d" });
});

test("approve records an environment for the task's agent without creating it", async () => {
  const f = await fixture();
  const manifestPath = await writeManifest(f);
  const pending = await f.cli(["approve", manifestPath, "--task", "task-1"]);
  assert.equal(pending.code, 2);
  const digest = (pending.json as { digest: string }).digest;
  assert.match((await f.cli(["approve", manifestPath, "--task", "task-1", "--approve", digest], { ORVLET_COMMAND_SANDBOX: "workspace-write" })).err, /inside a sandboxed command/u);
  const approved = await runSandboxEnvCommandJson(f, ["approve", manifestPath, "--task", "task-1", "--approve", digest]);
  assert.equal((approved.owner as any).instanceState, "approved");
  assert.equal((approved.owner as any).lease.epoch, 0);
  assert.deepEqual((await readdir(join(f.home, ".orvlet", "workspace")).catch(() => [])).filter((entry) => entry.startsWith("sandbox-env-")), [], "nothing was created");
  const status = await runSandboxEnvCommandJson(f, ["status", "demo"]);
  assert.equal(status.instanceState, "approved");
  // The lease of a never-created environment admits nothing.
  assert.match((await f.cli(["run", "demo", "--lease", (approved.owner as any).lease.id, "--", "/usr/bin/true"])).err, /never created/u);
  assert.match((await f.cli(["rehydrate", "demo", "--task", "task-1"])).err, /never created; use create/u);
  assert.match((await f.cli(["approve", manifestPath, "--task", "task-2", "--approve", digest])).err, /another task/u);

  // The agent runtime's ensure step: created at epoch 1, then warm; a subagent uses its task's.
  const context = {
    env: f.env,
    paths: sandboxEnvPaths(f.env),
    uid: process.getuid?.() ?? null,
    now: () => new Date(),
    tasks: async (id: string) => taskFromSession(id, await f.lookupSession(id)),
  };
  const created = await ensureEnvironment(context, "demo", { taskId: "task-1" });
  assert.equal(created.action, "created");
  assert.equal(created.owner.lease.epoch, 1);
  assert.deepEqual(created.owner.owner, { taskId: "task-1", workspaceIdentity: "local:/project" });
  assert.equal(await readFile(join(created.instancePath, "work", "inputs", "data.csv"), "utf8"), "id,value\n1,10\n2,20\n");
  const warm = await ensureEnvironment(context, "demo", { taskId: "task-1" });
  assert.equal(warm.action, "warm");
  assert.equal(warm.owner.lease.id, created.owner.lease.id);
  await assert.rejects(ensureEnvironment(context, "demo", { taskId: "task-2" }), /belongs to another task or workspace\. Nothing was run\./u);
  // A second approve after creation is refused; update is the way to change it.
  assert.match((await f.cli(["approve", manifestPath, "--task", "task-1", "--approve", digest])).err, /already exists; use update/u);
  // Without an approved snapshot a lost instance is not recreated empty.
  await rm(created.instancePath, { recursive: true, force: true });
  await assert.rejects(ensureEnvironment(context, "demo", { taskId: "task-1" }), /no approved snapshot/u);
});

test("real sandbox: the agent port creates the task's environment, rehydrates it after loss and never replays an uncertain effect", { skip: REAL_SKIP }, async () => {
  const f = await fixture();
  const manifestPath = await writeManifest(f, { execution: { network: "off", resources: { timeoutSeconds: 30, cpuSeconds: 20, maxFileBytes: 1048576, maxOutputBytes: 65536 } }, secrets: [] });
  const digest = ((await f.cli(["approve", manifestPath, "--task", "task-1"])).json as { digest: string }).digest;
  await runSandboxEnvCommandJson(f, ["approve", manifestPath, "--task", "task-1", "--approve", digest]);
  const port = await createNodeSandboxEnvPort({ env: f.env, lookupSession: f.lookupSession });
  assert.ok(port);
  assert.deepEqual(port.environments(), [{ name: "demo", network: "off", timeoutSeconds: 30 }]);

  // First call from a subagent session of task-1: the approved environment is created (epoch 1).
  const first = await port.run({ environment: "demo", command: "mkdir -p outputs && echo one > outputs/a.txt && head -1 inputs/data.csv", sessionId: "task-child" });
  assert.equal(first.instance, "created");
  assert.equal(first.leaseEpoch, 1);
  assert.equal(first.exitCode, 0, first.stderr);
  assert.equal(first.stdout, "id,value\n");
  const second = await port.run({ environment: "demo", command: "cat outputs/a.txt", sessionId: "task-1" });
  assert.deepEqual([second.instance, second.leaseEpoch, second.stdout], ["warm", 1, "one\n"]);
  // Another task's call is refused before anything runs.
  const journalPath = join(f.home, ".orvlet", "cli", "sandbox-environments", "demo", "journal.jsonl");
  const journalBefore = await readFile(journalPath, "utf8");
  await assert.rejects(port.run({ environment: "demo", command: "touch outputs/b.txt", sessionId: "task-2" }), /belongs to another task or workspace/u);
  await assert.rejects(port.run({ environment: "demo", command: "true", sessionId: "task-missing" }), /No Local Host task with the id task-missing/u);
  assert.equal(await readFile(journalPath, "utf8"), journalBefore, "nothing was journaled for refused tasks");

  // The user snapshots and approves; then the instance is lost (its folder deleted).
  const status1 = await runSandboxEnvCommandJson(f, ["status", "demo"]);
  const lease1 = (status1.lease as any).id as string;
  const snap = await runSandboxEnvCommandJson(f, ["snapshot", "demo", "--lease", lease1]);
  await runSandboxEnvCommandJson(f, ["approve-snapshot", "demo", snap.id as string, "--digest", snap.digest as string]);
  await rm(join(f.home, ".orvlet", "workspace", `sandbox-env-${(status1.lease as any).instanceId}`), { recursive: true, force: true });

  // The next call rehydrates into a new instance under the same owner at epoch 2.
  const third = await port.run({ environment: "demo", command: "cat outputs/a.txt", sessionId: "task-1" });
  assert.deepEqual([third.instance, third.leaseEpoch, third.stdout, third.exitCode], ["rehydrated", 2, "one\n", 0]);
  const status2 = await runSandboxEnvCommandJson(f, ["status", "demo"]);
  assert.deepEqual(status2.owner, { taskId: "task-1", workspaceIdentity: "local:/project" });
  assert.notEqual((status2.lease as any).instanceId, (status1.lease as any).instanceId);
  // The old lease is stale for every client.
  assert.match((await f.cli(["run", "demo", "--lease", lease1, "--", "/usr/bin/true"])).err, /stale/u);

  // A lease changed between the ensure step and the run is refused (another client rehydrated).
  const context = { env: f.env, paths: sandboxEnvPaths(f.env), uid: process.getuid?.() ?? null, now: () => new Date(), tasks: async (id: string) => taskFromSession(id, await f.lookupSession(id)) };
  const ensured = await ensureEnvironment(context, "demo", { taskId: "task-1" });
  await runSandboxEnvCommandJson(f, ["destroy", "demo", "--lease", ensured.owner.lease.id]);
  await runSandboxEnvCommandJson(f, ["rehydrate", "demo", "--task", "task-1"]);
  const sink = capture();
  await assert.rejects(runInEnvironment(context, "demo", ensured.owner.lease.id, ["/usr/bin/touch", "outputs/stale.txt"], { stdout: sink.stream, stderr: sink.stream }), /is stale/u);

  // An effect whose outcome is unknown: after the next loss the call rehydrates (epoch 4) but the
  // run is refused until the user reconciles; the effect is never re-run.
  const status3 = await runSandboxEnvCommandJson(f, ["status", "demo"]);
  const lease3 = status3.lease as any;
  const envFolderPath = join(f.home, ".orvlet", "cli", "sandbox-environments", "demo");
  await appendJournal(envFolderPath, { kind: "intent", effectId: "e-2222222222222222", leaseId: lease3.id, instanceId: lease3.instanceId, argv: ["/bin/sh", "-c", "echo deployed >> outputs/deploys.txt"], at: new Date().toISOString() });
  await rm(join(f.home, ".orvlet", "workspace", `sandbox-env-${lease3.instanceId}`), { recursive: true, force: true });
  await assert.rejects(port.run({ environment: "demo", command: "cat outputs/a.txt", sessionId: "task-1" }), /e-2222222222222222 has an unknown outcome; reconcile/u);
  const status4 = await runSandboxEnvCommandJson(f, ["status", "demo"]);
  assert.equal((status4.lease as any).epoch, 4, "rehydrated into a new instance");
  await assert.rejects(access(join(f.home, ".orvlet", "workspace", `sandbox-env-${(status4.lease as any).instanceId}`, "work", "outputs", "deploys.txt")), "the uncertain effect was not replayed");
  await runSandboxEnvCommandJson(f, ["reconcile", "demo", "--task", "task-1", "--effect", "e-2222222222222222", "--outcome", "not-applied"]);
  const fourth = await port.run({ environment: "demo", command: "cat outputs/a.txt", sessionId: "task-1" });
  assert.deepEqual([fourth.instance, fourth.leaseEpoch, fourth.stdout], ["warm", 4, "one\n"]);

  // Cancelling the call kills the command; containment and the result follow (exit code 130).
  const controller = new AbortController();
  const started = Date.now();
  setTimeout(() => controller.abort(), 500);
  const cancelled = await port.run({ environment: "demo", command: "sleep 20", sessionId: "task-1", signal: controller.signal });
  assert.equal(cancelled.exitCode, 130);
  assert.ok(Date.now() - started < 10_000);
  assert.deepEqual((await runSandboxEnvCommandJson(f, ["status", "demo"])).uncertainEffects, []);
});

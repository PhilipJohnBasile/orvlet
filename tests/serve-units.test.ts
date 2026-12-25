// Run with: pnpm exec tsx --test tests/serve-units.test.ts
// Units of specs/headless-server.md: signed run grants, token hashing and lockout, Host/Origin
// checks, cron matching, routine scheduling, configuration validation and the runner ssh command.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ServeAuthenticator } from "../apps/orvlet-cli/packages/cli/src/serve/auth.ts";
import { DevicesStore } from "../apps/orvlet-cli/packages/cli/src/serve/devices-store.ts";
import { checkRequestOrigin } from "../apps/orvlet-cli/packages/cli/src/serve/http-server.ts";
import { parseCron, RoutineScheduler } from "../apps/orvlet-cli/packages/cli/src/serve/routines.ts";
import { environmentSchema, serveConfigSchema } from "../apps/orvlet-cli/packages/cli/src/serve/config-files.ts";
import { localAcpCommand, runnerAcpCommand, sshProcessEnv } from "../apps/orvlet-cli/packages/cli/src/serve/acp-launch.ts";
import { remotePathExpression, runnerWorkspaceIdentity } from "../apps/orvlet-cli/packages/cli/src/serve/runner-handoff.ts";

async function withStore<T>(body: (store: DevicesStore, auth: ServeAuthenticator) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-serve-unit-"));
  try {
    const store = new DevicesStore(join(dir, "serve"));
    return await body(store, new ServeAuthenticator(store));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("device tokens are stored only as hashes and resolve to their role", async () => {
  await withStore(async (store, auth) => {
    const ownerToken = await store.ensureOwnerToken();
    assert.equal(await store.ensureOwnerToken(), ownerToken, "the owner token is stable");
    const { token } = await store.add("phone", "view");
    const text = await readFile(store.devicesPath, "utf8");
    assert.ok(!text.includes(token.split(".")[2]!));
    assert.equal((await auth.authenticate(token, "a")).role, "view");
    assert.equal((await auth.authenticate(ownerToken, "a")).role, "admin");
    await store.revoke("phone");
    await assert.rejects(auth.authenticate(token, "a"), /not valid/u);
  });
});

test("ten failed attempts throttle that source, but a valid token is never locked out", async () => {
  await withStore(async (store, auth) => {
    const ownerToken = await store.ensureOwnerToken();
    for (let attempt = 0; attempt < 10; attempt += 1) await assert.rejects(auth.authenticate("orvs1.bad", "peer-1"));
    await assert.rejects(auth.authenticate("orvs1.bad", "peer-1"), (error: Error & { code?: string }) => error.code === "locked_out");
    await assert.rejects(auth.authenticate("orvs1.bad", "peer-2"), (error: Error & { code?: string }) => error.code === "unauthenticated");
    // Failures count per source: any further bad token from it is refused early.
    await assert.rejects(auth.authenticate("orvs1.other", "peer-1"), (error: Error & { code?: string }) => error.code === "locked_out");
    assert.equal((await auth.authenticate(ownerToken, "peer-1")).role, "admin", "the owner is never locked out");
  });
});

test("a flood of bad tokens from many sources stays bounded and fast", async () => {
  await withStore(async (store, auth) => {
    const ownerToken = await store.ensureOwnerToken();
    const started = Date.now();
    for (let index = 0; index < 60_000; index += 1) {
      await auth.authenticate(`orvs1.bad${index}`, `peer-${index}`).catch(() => undefined);
    }
    const elapsed = Date.now() - started;
    assert.ok(elapsed < 10_000, `60,000 failures took ${elapsed} ms`);
    const failures = (auth as unknown as { failures: Map<string, unknown> }).failures;
    assert.ok(failures.size <= 10_000, `the table holds ${failures.size} sources`);
    assert.equal((await auth.authenticate(ownerToken, "peer-1")).role, "admin");
  });
});

test("run grants are bound to one run and one device, and die with the key or the device", async () => {
  await withStore(async (store, auth) => {
    await store.ensureOwnerToken();
    const a = await store.add("a", "start");
    const b = await store.add("b", "start");
    const principalA = await auth.authenticate(a.token, "x");
    const principalB = await auth.authenticate(b.token, "x");
    const grant = await auth.issueGrant("run-1", principalA.deviceId);
    await auth.verifyGrant(grant, "run-1", principalA);
    await assert.rejects(auth.verifyGrant(grant, "run-2", principalA), /another run/u);
    await assert.rejects(auth.verifyGrant(grant, "run-1", principalB), /another device/u);
    await assert.rejects(auth.verifyGrant(`${grant}x`, "run-1", principalA), /signature/u);
    await assert.rejects(auth.verifyGrant(undefined, "run-1", principalA), /needs its grant/u);
    await store.rotateSigningKey();
    await assert.rejects(auth.verifyGrant(grant, "run-1", principalA), /signature/u, "rotation voids old grants");
    const fresh = await auth.issueGrant("run-1", principalA.deviceId);
    await store.revoke("a");
    await assert.rejects(auth.verifyGrant(fresh, "run-1", principalA), /revoked/u);
    assert.throws(() => auth.addEphemeralDevice("sidecar:x", "admin"), /cannot be administrators/u);
  });
});

test("Host must name this loopback listener and Origin must be its own", () => {
  assert.equal(checkRequestOrigin({ host: "127.0.0.1:4747" }, 4747), null);
  assert.equal(checkRequestOrigin({ host: "localhost:4747", origin: "http://localhost:4747" }, 4747), null);
  assert.equal(checkRequestOrigin({ host: "[::1]:4747" }, 4747), null);
  assert.ok(checkRequestOrigin({ host: "evil.example:4747" }, 4747));
  assert.ok(checkRequestOrigin({ host: "127.0.0.1:1" }, 4747));
  assert.ok(checkRequestOrigin({ host: "127.0.0.1:4747", origin: "null" }, 4747));
  assert.ok(checkRequestOrigin({ host: "127.0.0.1:4747", origin: "http://localhost:4747" }, 4747));
  assert.ok(checkRequestOrigin({}, 4747));
});

test("cron expressions match minutes, ranges, steps and weekdays", () => {
  const weekdays3am = parseCron("0 3 * * 1-5");
  assert.ok(weekdays3am.matches(new Date(2026, 8, 29, 3, 0))); // Tuesday
  assert.ok(!weekdays3am.matches(new Date(2026, 8, 27, 3, 0))); // Sunday
  assert.ok(!weekdays3am.matches(new Date(2026, 8, 29, 3, 1)));
  const quarter = parseCron("*/15 * * * *");
  assert.ok(quarter.matches(new Date(2026, 0, 1, 10, 45)));
  assert.ok(!quarter.matches(new Date(2026, 0, 1, 10, 46)));
  assert.ok(parseCron("0 0 * * 7").matches(new Date(2026, 8, 27, 0, 0)), "7 is Sunday");
  assert.ok(parseCron("0 0 1 * 1").matches(new Date(2026, 8, 28, 0, 0)), "either day field matches when both are set");
  assert.throws(() => parseCron("61 * * * *"), /out of range/u);
  assert.throws(() => parseCron("* * *"), /five fields/u);
});

test("a routine never overlaps itself", async () => {
  let now = Date.UTC(2026, 0, 1, 0, 0, 30);
  const started: string[] = [];
  let busy = false;
  const runs = {
    ownerBusy: () => busy,
    start: async (input: { prompt: string }) => {
      started.push(input.prompt);
      busy = true;
      return { id: `run-${started.length}` };
    },
  };
  const logs: string[] = [];
  const auth = { addEphemeralDevice: () => ({ deviceId: "routine-device", token: "t" }), removeEphemeralDevice: () => undefined };
  const scheduler = new RoutineScheduler(
    [{ name: "r", schedule: { everyMinutes: 1 }, agent: "default", cwd: "/tmp", prompt: "tick", mode: "build" }],
    { auth: auth as never, runs: runs as never, log: (line) => logs.push(line), now: () => now },
  );
  await scheduler.tick();
  assert.equal(started.length, 0, "not due yet");
  now += 60_000;
  await scheduler.tick();
  assert.equal(started.length, 1);
  now += 60_000;
  await scheduler.tick();
  assert.equal(started.length, 1, "skipped while the previous run is busy");
  assert.match(logs.at(-1)!, /skipped/u);
  busy = false;
  now += 60_000;
  await scheduler.tick();
  assert.equal(started.length, 2);
});

test("configuration files reject reserved variables, Full access and unknown keys", () => {
  assert.ok(environmentSchema.safeParse({ env: { GREETING: "x" } }).success);
  for (const name of ["PATH", "HOME", "ORVLET_TOKEN", "SSH_AUTH_SOCK", "lower"])
    assert.ok(!environmentSchema.safeParse({ env: { [name]: "x" } }).success, name);
  assert.ok(!environmentSchema.safeParse({ extra: true }).success);
  const routine = { name: "r", schedule: { cron: "0 3 * * *" }, cwd: "/tmp/x", prompt: "p" };
  assert.ok(serveConfigSchema.safeParse({ version: 1, routines: [routine] }).success);
  assert.ok(!serveConfigSchema.safeParse({ version: 1, routines: [{ ...routine, mode: "yolo" }] }).success, "no Full access");
  assert.ok(!serveConfigSchema.safeParse({ version: 1, sidecars: [{ name: "s", command: "relative", role: "start" }] }).success);
  assert.ok(!serveConfigSchema.safeParse({ version: 1, sidecars: [{ name: "s", command: "/bin/true", role: "admin" }] }).success, "sidecars are never admins");
});

test("ACP children never inherit the server's token; runners get a hardened ssh with a minimal environment", () => {
  const local = localAcpCommand({ HOME: "/h", ORVLET_SERVE_TOKEN: "secret", OPENAI_API_KEY: "k" }, { env: { GREETING: "hi" } }, "/w");
  assert.equal(local.env.ORVLET_SERVE_TOKEN, undefined);
  assert.equal(local.env.GREETING, "hi");
  assert.deepEqual(local.args.slice(-1), ["acp"]);
  // Device runs are offered no memory tools (specs/headless-server.md, "Device runs get no memory tools").
  assert.equal(local.env.ORVLET_DISABLE_MEMORY_TOOLS, undefined);
  assert.equal(localAcpCommand({ HOME: "/h" }, undefined, "/w", { disableMemoryTools: true }).env.ORVLET_DISABLE_MEMORY_TOOLS, "1");

  const runner = { host: "build.example", port: 2222, user: "me", orvletCommand: "orvlet", workspaceRoot: "~/runs", identityFile: "~/.ssh/id" };
  const baseEnv = { HOME: "/h", PATH: "/bin", OPENAI_API_KEY: "sk-local", ANTHROPIC_API_KEY: "sk-ant", SSH_AUTH_SOCK: "/agent", LANG: "en_US.UTF-8", LC_ALL: "C" };
  const remote = runnerAcpCommand(runner, baseEnv, { env: { GREETING: "it's" } });
  assert.equal(remote.file, "ssh");
  const args = remote.args.join(" ");
  for (const option of ["BatchMode=yes", "StrictHostKeyChecking=yes", "ForwardAgent=no", "ClearAllForwardings=yes", "ForwardX11=no", "PermitLocalCommand=no"])
    assert.ok(args.includes(option), option);
  assert.ok(args.includes("-i /h/.ssh/id"));
  assert.equal(remote.args.at(-1), "env GREETING='it'\\''s' orvlet acp");
  assert.deepEqual(Object.keys(remote.env).sort(), ["HOME", "PATH", "SSH_AUTH_SOCK"]);
  assert.ok(!JSON.stringify(remote).includes("sk-local") && !JSON.stringify(remote).includes("sk-ant"), "no local credential reaches the runner");
  assert.deepEqual(Object.keys(sshProcessEnv(baseEnv)).sort(), ["HOME", "PATH", "SSH_AUTH_SOCK"]);
  assert.equal(remotePathExpression("~/runs"), `"$HOME"/'runs'`);
  assert.equal(remotePathExpression("/srv/x y"), "'/srv/x y'");
  assert.equal(runnerWorkspaceIdentity(runner, "/home/me/runs/p"), "remote:ssh:build.example:2222:me:/home/me/runs/p");
});

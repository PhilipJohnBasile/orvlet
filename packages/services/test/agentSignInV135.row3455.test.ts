// Run with: pnpm exec tsx --test packages/services/test/agentSignInV135.row3455.test.ts
// Row 3455 (specs/external-agents.md): Desktop Host sign-in bindings for ACP v1.35.0
// `AuthMethodTerminal` and `auth/logout` over a real stdio subprocess peer.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import test from "node:test";
import { createAgentSignInManager } from "../src/external-agents/agentSignIn.js";
import { createAgentSessionOps } from "../src/external-agents/agentSessionOps.js";

const FAKE_V135_SIGNIN_AGENT = `
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

const logPath = process.env.FAKE_V135_LOG;
const record = (entry) => { if (logPath) appendFileSync(logPath, JSON.stringify(entry) + "\\n"); };
const send = (value) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...value }) + "\\n");
const mode = process.env.FAKE_V135_MODE ?? "v135-logout";

createInterface({ input: process.stdin }).on("line", (line) => {
  if (!line.trim()) return;
  const message = JSON.parse(line);
  record(message);
  if (message.method === "initialize") {
    const authMethods = [
      { type: "terminal", methodId: "cli-subcmd", displayName: "CLI Subcommand", command: "login", args: ["--device"], supportsLogout: true },
      { type: "terminal", methodId: "cli-no-logout", displayName: "CLI Read-Only Token", command: "token-login", args: [], supportsLogout: false },
      { type: "terminal", methodId: "evil-path", displayName: "Untrusted Binary", command: "/bin/sh", args: ["-c", "echo pwned"], supportsLogout: true },
      { type: "terminal", methodId: "evil-ctrl", displayName: "Control Chars", command: "login\\nrm", args: [], supportsLogout: true },
      { type: "terminal", methodId: "evil-display-ctrl", displayName: "Bad\\u0007Display", command: "login", args: [], supportsLogout: true },
      { type: "terminal", methodId: "malformed-extra", displayName: "Extra Field", command: "login", args: [], extra: 1 },
    ];
    const agentCapabilities =
      mode === "no-logout"
        ? { schemaVersion: "1.35.0" }
        : mode === "legacy-empty-logout"
          ? { auth: { logout: {} } }
          : { schemaVersion: "1.35.0", auth: { logout: { method: "auth/logout" } } };
    const selectedMethods =
      mode === "only-nonlogout-method"
        ? [authMethods[1]]
        : mode === "empty-methods" || mode === "legacy-empty-logout"
          ? []
          : mode === "all-rejected"
            ? [authMethods[2], authMethods[4]]
            : authMethods;
    send({
      id: message.id,
      result: {
        protocolVersion: 1,
        agentCapabilities,
        authMethods: selectedMethods,
      },
    });
    return;
  }
  if (message.method === "authenticate") {
    send({ id: message.id, result: {} });
    return;
  }
  if (message.method === "auth/logout" || message.method === "logout") {
    send({ id: message.id, result: { revoked: true } });
    return;
  }
  send({ id: message.id, error: { code: -32601, message: "Method not found: " + message.method } });
});
`;

async function setupAgentScript(t: test.TestContext): Promise<{ dir: string; scriptPath: string; logPath: string }> {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-v135-signin-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const scriptPath = join(dir, "fake-v135-signin.mjs");
  const logPath = join(dir, "wire.jsonl");
  await writeFile(scriptPath, FAKE_V135_SIGNIN_AGENT, "utf8");
  return { dir, scriptPath, logPath };
}

async function waitUntil<T>(read: () => T | undefined, label: string): Promise<T> {
  for (let i = 0; i < 80; i += 1) {
    const value = read();
    if (value !== undefined) return value;
    await sleep(25);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

test("ACP v1.35 AuthMethodTerminal parses safe subcommands, rejects arbitrary paths/control chars, and pins executable", async (t) => {
  const { dir, scriptPath, logPath } = await setupAgentScript(t);
  const ops = createAgentSessionOps({
    resolveInstalled: async () =>
      ({
        entry: { id: "v135-agent", title: "V135 Agent", env: [] },
        command: process.execPath,
        args: [scriptPath],
        executablePath: process.execPath,
        protocol: "acp",
      }) as never,
    env: () => ({ PATH: process.env.PATH ?? "", FAKE_V135_LOG: logPath, FAKE_V135_MODE: "v135-logout" }) as never,
    importsPath: () => join(dir, "imports.json"),
  });

  const started = await ops.startAgentSignIn({ id: "v135-agent" });
  t.after(() => ops.closeAgentSignIn({ sessionId: started.sessionId }));

  assert.deepEqual(
    started.methods.map((method) => [method.id, method.name, method.kind, method.supportsLogout]),
    [
      ["cli-subcmd", "CLI Subcommand", "terminal", true],
      ["cli-no-logout", "CLI Read-Only Token", "terminal", false],
    ],
    "only schema-valid safe terminal methods survive; untrusted binary paths, control chars, and extra fields are rejected",
  );
  assert.equal(started.canSignOut, true);

  const prepared = await ops.prepareSignInTerminal({
    id: "v135-agent",
    sessionId: started.sessionId,
    methodId: "cli-subcmd",
    cwd: dir,
  });
  const launch = ops.takeSignInLaunch(prepared.launchId);
  assert.equal(launch?.file, process.execPath, "executable is always pinned to Orvlet's resolved binary");
  assert.deepEqual(launch?.args, ["login", "--device"]);
  assert.match(prepared.commandLine, /login --device$/u);

  await assert.rejects(
    ops.prepareSignInTerminal({
      id: "v135-agent",
      sessionId: started.sessionId,
      methodId: "evil-path",
      cwd: dir,
    }),
    /no terminal sign-in method named evil-path/u,
  );
});

test("ACP v1.35 auth/logout sends validated params only when advertised and supported by the method", async (t) => {
  const { dir, scriptPath, logPath } = await setupAgentScript(t);
  const manager = createAgentSignInManager();
  t.after(() => manager.closeAll());

  const session = await manager.open({
    title: "V135 Agent",
    command: process.execPath,
    args: [scriptPath],
    env: { PATH: process.env.PATH ?? "", FAKE_V135_LOG: logPath, FAKE_V135_MODE: "v135-logout" },
  });

  manager.authenticate(session.sessionId, "cli-subcmd");
  await waitUntil(() => (manager.state(session.sessionId).phase === "signedIn" ? true : undefined), "signedIn");

  // Refuses logout on a method that explicitly sets supportsLogout: false.
  await assert.rejects(
    manager.signOut(session.sessionId, { methodId: "cli-no-logout" }),
    /does not support sign-out for CLI Read-Only Token/u,
  );

  const signedOut = await manager.signOut(session.sessionId, { revokeRemoteSession: false });
  assert.equal(signedOut.phase, "ready");
  assert.match(signedOut.message ?? "", /signed out/u);

  const wire = (await readFile(logPath, "utf8"))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as { method?: string; params?: Record<string, unknown> });
  const logoutCalls = wire.filter((message) => message.method === "auth/logout");
  assert.equal(logoutCalls.length, 1);
  assert.deepEqual(logoutCalls[0]?.params, { methodId: "cli-subcmd", revokeRemoteSession: false });
  assert.equal(wire.some((message) => message.method === "logout"), false, "v1.35 agent uses auth/logout, not legacy logout");

  // Agent without advertised auth.logout refuses sign-out without sending anything on the wire.
  const withoutLogout = await manager.open({
    title: "No Logout Agent",
    command: process.execPath,
    args: [scriptPath],
    env: { PATH: process.env.PATH ?? "", FAKE_V135_MODE: "no-logout" },
  });
  assert.equal(withoutLogout.canSignOut, false);
  await assert.rejects(manager.signOut(withoutLogout.sessionId), /no sign-out Orvlet can call/u);

  // Agent advertising auth.logout whose only method has supportsLogout: false reports canSignOut: false.
  const nonLogoutOnly = await manager.open({
    title: "Non-Logout Method Agent",
    command: process.execPath,
    args: [scriptPath],
    env: { PATH: process.env.PATH ?? "", FAKE_V135_MODE: "only-nonlogout-method" },
  });
  assert.equal(nonLogoutOnly.canSignOut, false);
  await assert.rejects(manager.signOut(nonLogoutOnly.sessionId), /no sign-out Orvlet can call/u);

  // v1.35 agent advertising auth.logout with empty authMethods reports canSignOut: false instead of throwing later.
  const emptyMethods = await manager.open({
    title: "Empty Methods V135",
    command: process.execPath,
    args: [scriptPath],
    env: { PATH: process.env.PATH ?? "", FAKE_V135_MODE: "empty-methods" },
  });
  assert.equal(emptyMethods.canSignOut, false);
  await assert.rejects(manager.signOut(emptyMethods.sessionId), /no sign-out Orvlet can call/u);

  // v1.35 agent whose terminal methods all fail validation (evil path / displayName control char) reports canSignOut: false.
  const allRejected = await manager.open({
    title: "Rejected Methods V135",
    command: process.execPath,
    args: [scriptPath],
    env: { PATH: process.env.PATH ?? "", FAKE_V135_MODE: "all-rejected" },
  });
  assert.deepEqual(allRejected.methods, []);
  assert.equal(allRejected.canSignOut, false);

  // Legacy v1.23 agent advertising auth.logout with empty authMethods keeps canSignOut: true and calls legacy logout.
  const legacyLog = join(dir, "wire-legacy-logout.jsonl");
  const legacyEmpty = await manager.open({
    title: "Legacy Empty Logout",
    command: process.execPath,
    args: [scriptPath],
    env: { PATH: process.env.PATH ?? "", FAKE_V135_LOG: legacyLog, FAKE_V135_MODE: "legacy-empty-logout" },
  });
  assert.equal(legacyEmpty.canSignOut, true);
  await manager.signOut(legacyEmpty.sessionId);
  const legacyWire = (await readFile(legacyLog, "utf8"))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as { method?: string });
  assert.equal(legacyWire.some((m) => m.method === "logout"), true);
  assert.equal(legacyWire.some((m) => m.method === "auth/logout"), false);
});

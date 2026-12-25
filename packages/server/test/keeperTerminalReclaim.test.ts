// specs/ssh-remote-workspaces.md ("Reclaiming live keeper PTYs and scrollback",
// "Refreshing runtime preferences and environment on keeper attach"):
// End-to-end keeper server over a Unix socket with real createStdioServer, createKeeperConnectionServer,
// performHandshake, RemoteServiceAccess, real node-pty, and runtime preference refresh across reconnects.
// Run with: pnpm exec tsx --test packages/server/test/keeperTerminalReclaim.test.ts
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { connect, type Socket } from "node:net";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import test, { after } from "node:test";
import { ChannelClient, SocketProtocol } from "@orvlet/rpc";
import { RemoteServiceAccess } from "@orvlet/client";
import { disposeServiceResourcesAndWait } from "@orvlet/services/node";
import {
  ORVLET_APP_VERSION_ENV,
  ORVLET_DESKTOP_CONTEXT_PROMPT_ENABLED_ENV,
  ORVLET_DYNAMIC_WORKFLOW_MODE_ENV,
  ORVLET_VERSION,
  type HelloAckRuntimeEnv,
} from "@orvlet/shared";
import { ORVLET_APPLICATION_RUN_ID_ENV } from "@orvlet/shared/application-run";
import { createStdioServices } from "../src/stdioServices.js";
import { startKeeperServer } from "../src/keeper/keeperServer.js";
import { createKeeperConnectionServer } from "../src/keeper/keeperConnection.js";
import { deriveKeeperKey } from "../src/keeper/keeperProtocol.js";
import { performHandshake } from "../src/remote/handshake.js";
import { createCloseEventController } from "../src/remote/closeEvent.js";
import { buildRemoteHandshakeRuntimeEnv, connectRemote } from "../src/remote/connect.js";
import type { IRemoteBackend, StdioStream } from "../src/remote/backend.js";
import { wrapDuplexStreams } from "../src/stdio.js";

const SCRATCH_ROOT = mkdtempSync(join("/tmp", "kp-pty-"));
const SCRATCH_HOME = join(SCRATCH_ROOT, "home");
const WORKSPACE_DIR = join(SCRATCH_ROOT, "repo");
const originalEnv = {
  HOME: process.env.HOME,
  ORVLET_DESKTOP_HOME_DIR: process.env.ORVLET_DESKTOP_HOME_DIR,
  ENV: process.env.ENV,
  PS1: process.env.PS1,
  PATH: process.env.PATH,
  SHELL: process.env.SHELL,
  [ORVLET_DYNAMIC_WORKFLOW_MODE_ENV]: process.env[ORVLET_DYNAMIC_WORKFLOW_MODE_ENV],
  [ORVLET_DESKTOP_CONTEXT_PROMPT_ENABLED_ENV]: process.env[ORVLET_DESKTOP_CONTEXT_PROMPT_ENABLED_ENV],
  [ORVLET_APPLICATION_RUN_ID_ENV]: process.env[ORVLET_APPLICATION_RUN_ID_ENV],
  [ORVLET_APP_VERSION_ENV]: process.env[ORVLET_APP_VERSION_ENV],
};

process.env.HOME = SCRATCH_HOME;
process.env.ORVLET_DESKTOP_HOME_DIR = SCRATCH_HOME;
process.env.ENV = "";
process.env.PS1 = "keeper$ ";
process.env.PATH = "/usr/bin:/bin:/usr/sbin:/sbin";
process.env.SHELL = "/bin/sh";

after(() => {
  for (const [key, value] of Object.entries(originalEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(SCRATCH_ROOT, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

async function waitFor(predicate: () => boolean | Promise<boolean>, label: string, timeoutMs = 8_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 30));
  }
  assert.fail(`timed out waiting for ${label}`);
}

async function connectKeeperRpcClient(
  socketPath: string,
  clientId: string,
  runtimeEnv?: HelloAckRuntimeEnv,
) {
  const rawSocket = await new Promise<Socket>((resolve, reject) => {
    const s = connect(socketPath);
    s.once("connect", () => resolve(s));
    s.once("error", reject);
  });
  const stderr = new PassThrough();
  const onClose = createCloseEventController();
  rawSocket.once("close", () => onClose.fire(0));
  const stream: StdioStream = {
    stdin: rawSocket,
    stdout: rawSocket,
    stderr,
    onClose: onClose.event,
  };
  const { hello, remaining } = await performHandshake(stream, clientId, 5_000, runtimeEnv);
  if (remaining && remaining.length > 0) {
    rawSocket.unshift(remaining);
  }
  const rpcSocket = wrapDuplexStreams(rawSocket, rawSocket);
  const protocol = new SocketProtocol(rpcSocket);
  const client = new ChannelClient(protocol);
  const services = new RemoteServiceAccess(client);
  return {
    hello,
    services,
    disconnect() {
      client.dispose();
      protocol.dispose();
      rawSocket.destroy();
    },
  };
}

test("keeper reclaims live abandoned PTY with scrollback across SSH disconnect/reconnect, isolates workspaces, and refreshes runtime preferences", async () => {
  await mkdir(SCRATCH_HOME, { recursive: true });
  await mkdir(WORKSPACE_DIR, { recursive: true });
  const builtinProviderConfigFilePath = join(SCRATCH_ROOT, "builtin-providers.json");
  await writeFile(
    builtinProviderConfigFilePath,
    JSON.stringify({
      schemaVersion: 1,
      revision: 1,
      config: {
        providerConfigRules: { templateRules: [], providerRules: [] },
        modelConfigRules: {
          modelRules: [],
          modelApiRules: [],
          providerSiteRules: [],
          templateModelRules: [],
          builtinProviderModelRules: [],
        },
      },
    }),
    "utf8",
  );

  const runId1 = "11111111-1111-4111-8111-111111111111";
  const runId2 = "22222222-2222-4222-8222-222222222222";
  process.env[ORVLET_DYNAMIC_WORKFLOW_MODE_ENV] = "disabled";
  process.env[ORVLET_DESKTOP_CONTEXT_PROMPT_ENABLED_ENV] = "0";
  process.env[ORVLET_APPLICATION_RUN_ID_ENV] = runId1;

  const { services } = createStdioServices({
    env: {
      ...process.env,
      ORVLET_SERVICE_AUTHORITY_MODE: "desktop-attached-remote",
    },
    orvletBuiltinProviderConfigFilePath: builtinProviderConfigFilePath,
  });
  const postInitPath = process.env.PATH;

  const runtimeRoot = join(SCRATCH_ROOT, "runtime");
  const key = deriveKeeperKey("test-keeper-pty", "ssh-host-a");
  const logs: unknown[][] = [];
  const handle = await startKeeperServer({
    runtimeRoot,
    key,
    version: ORVLET_VERSION,
    log: (...args) => logs.push(args),
    serveConnection: (socket, ack) =>
      createKeeperConnectionServer(services, socket, ack, (...args) => logs.push(args)),
    shutdown: () => disposeServiceResourcesAndWait(services),
    hasWork: async () => true,
    exit: () => undefined,
  });
  assert.ok(handle, "keeper server started");

  const workspaceA = `remote:ssh:alice@host-a:22:${WORKSPACE_DIR}`;
  const workspaceB = `remote:ssh:alice@host-b:22:${WORKSPACE_DIR}`;

  try {
    // 1. First SSH client connects, checks initial dynamic workflow mode, and starts a live PTY.
    const client1 = await connectKeeperRpcClient(handle.socketPath, "ssh-client-1", {
      [ORVLET_DYNAMIC_WORKFLOW_MODE_ENV]: "disabled",
      [ORVLET_APPLICATION_RUN_ID_ENV]: runId1,
    });
    assert.equal(client1.hello.keeper?.resumed, false);
    const initialConfig = await client1.services.clientConfigService.getSnapshot();
    assert.equal(initialConfig.dynamicWorkflow.mode, "disabled");
    assert.equal(initialConfig.dynamicWorkflow.enabled, false);

    const created = await client1.services.terminalService.create({
      cols: 80,
      rows: 24,
      cwd: WORKSPACE_DIR,
      workspaceKey: workspaceA,
    });
    let client1Output = "";
    client1.services.terminalService.onDynamicData(created.id)((chunk) => {
      client1Output += chunk;
    });
    await client1.services.terminalService.write({ id: created.id, data: "echo FIRST_CONN_$((100+11))\n" });
    await waitFor(() => client1Output.includes("FIRST_CONN_111"), "first client terminal output");

    // Emit computed output AFTER the SSH client drops while the keeper holds the live PTY.
    await client1.services.terminalService.write({
      id: created.id,
      data: "(sleep 0.2; echo DETACHED_WHILE_AWAY_$((200+22))) &\n",
    });

    // 2. SSH client disconnects: RPC server stops, keeper stays alive with live PTY.
    client1.disconnect();
    await new Promise((resolve) => setTimeout(resolve, 450));

    // 3. New SSH client reconnects with updated runtime preferences (plus an unallowlisted key that must be ignored).
    const client2 = await connectKeeperRpcClient(
      handle.socketPath,
      "ssh-client-2",
      {
        [ORVLET_DYNAMIC_WORKFLOW_MODE_ENV]: "alwaysOn",
        [ORVLET_DESKTOP_CONTEXT_PROMPT_ENABLED_ENV]: "1",
        [ORVLET_APPLICATION_RUN_ID_ENV]: runId2,
        ...({ PATH: "/tmp/should-be-ignored" } as Record<string, string>),
      },
    );
    try {
      assert.equal(client2.hello.keeper?.resumed, true, "rejoined the running keeper");

      // Runtime preferences and allowlisted env refreshed without restarting the keeper.
      const refreshedConfig = await client2.services.clientConfigService.getSnapshot();
      assert.equal(refreshedConfig.dynamicWorkflow.mode, "alwaysOn");
      assert.equal(refreshedConfig.dynamicWorkflow.enabled, true);
      assert.equal(process.env[ORVLET_DESKTOP_CONTEXT_PROMPT_ENABLED_ENV], "1");
      assert.equal(process.env[ORVLET_APPLICATION_RUN_ID_ENV], runId2);
      assert.equal(process.env.PATH, postInitPath, "non-allowlisted keys are never applied");

      // Strict workspace identity isolation over RPC (same cwd path, different remote identity).
      assert.deepEqual(
        await client2.services.terminalService.listBackgroundTerminals({ workspaceKey: workspaceB }),
        { unattached: 0 },
      );
      assert.deepEqual(
        await client2.services.terminalService.listBackgroundTerminals({ workspaceKey: workspaceA }),
        { unattached: 1 },
      );

      // Reattach reclaims the live PTY with both pre-disconnect and while-disconnected scrollback.
      const reattached = await client2.services.terminalService.create({
        cols: 96,
        rows: 28,
        cwd: WORKSPACE_DIR,
        workspaceKey: workspaceA,
        reattach: true,
      });
      assert.notEqual(reattached.id, created.id);
      assert.ok(reattached.restored);
      assert.equal(reattached.restored.exited, null);
      assert.match(reattached.restored.scrollback, /FIRST_CONN_111/);
      assert.match(reattached.restored.scrollback, /DETACHED_WHILE_AWAY_222/);
      assert.deepEqual(
        await client2.services.terminalService.listBackgroundTerminals({ workspaceKey: workspaceA }),
        { unattached: 0 },
      );

      let client2Live = "";
      const client2Exits: number[] = [];
      client2.services.terminalService.onDynamicData(reattached.id)((chunk) => {
        client2Live += chunk;
      });
      client2.services.terminalService.onDynamicExit(reattached.id)((code) => {
        client2Exits.push(code);
      });

      await new Promise((resolve) => setTimeout(resolve, 100));
      assert.equal(
        client2Live.includes("DETACHED_WHILE_AWAY_222"),
        false,
        "scrollback already delivered on create is not duplicated on subscribe",
      );

      await client2.services.terminalService.write({ id: reattached.id, data: "echo RECONNECTED_$((300+33))\n" });
      await waitFor(() => client2Live.includes("RECONNECTED_333"), "live output after keeper reconnect");
      assert.equal(
        client2Live.match(/RECONNECTED_333/g)?.length ?? 0,
        1,
        `expected computed output once, got ${JSON.stringify(client2Live)}`,
      );

      await client2.services.terminalService.write({ id: reattached.id, data: "exit 0\n" });
      await waitFor(() => client2Exits.length === 1, "clean exit after keeper reconnect");
      assert.deepEqual(client2Exits, [0]);
    } finally {
      client2.disconnect();
    }
  } finally {
    await handle.stop();
    await rm(runtimeRoot, { recursive: true, force: true });
  }
});

test("connectRemote sends sanitized allowlisted runtimeEnv in orvlet-hello-ack and omits secrets", async () => {
  const runId = "33333333-3333-4333-8333-333333333333";
  const built = buildRemoteHandshakeRuntimeEnv(
    {
      appVersion: "2026.11.20",
      remoteRuntimeEnv: {
        [ORVLET_DYNAMIC_WORKFLOW_MODE_ENV]: "onDemand",
        [ORVLET_APPLICATION_RUN_ID_ENV]: runId,
        OPENAI_API_KEY: "secret-should-not-pass",
      },
    },
    undefined,
  );
  assert.deepEqual(built, {
    [ORVLET_DYNAMIC_WORKFLOW_MODE_ENV]: "onDemand",
    [ORVLET_APPLICATION_RUN_ID_ENV]: runId,
    [ORVLET_APP_VERSION_ENV]: "2026.11.20",
  });

  const ackLines: string[] = [];
  const backend: IRemoteBackend = {
    detect: async () => ({ platform: "linux", arch: "x64" }),
    upload: async () => undefined,
    exists: async () => true,
    readFile: async () => "",
    dispose: () => undefined,
    async exec(): Promise<StdioStream> {
      const stdout = new PassThrough();
      const stdin = new PassThrough();
      const stderr = new PassThrough();
      stdin.on("data", (chunk: Buffer) => ackLines.push(chunk.toString("utf8")));
      const onClose = createCloseEventController();
      queueMicrotask(() =>
        stdout.write(
          `${JSON.stringify({
            type: "orvlet-hello",
            version: ORVLET_VERSION,
            platform: "linux",
            arch: "x64",
            pid: 9001,
            keeper: { key: "0123456789abcdef0123456789abcdef", resumed: true, startedAt: 1, detachedMs: 5_000 },
          })}\n`,
        ),
      );
      return { stdin, stdout, stderr, onClose: onClose.event };
    },
  };
  const connection = await connectRemote(backend, {
    skipDeploy: true,
    keeperKey: "0123456789abcdef0123456789abcdef",
    clientId: "desktop-reconnect",
    appVersion: "2026.11.20",
    remoteRuntimeEnv: {
      [ORVLET_DYNAMIC_WORKFLOW_MODE_ENV]: "alwaysOn",
      [ORVLET_APPLICATION_RUN_ID_ENV]: runId,
      SECRET_TOKEN: "must-not-leak",
    },
  });
  const parsedAck = JSON.parse(ackLines.join("").split("\n")[0]!) as {
    type: string;
    runtimeEnv?: Record<string, string>;
  };
  assert.equal(parsedAck.type, "orvlet-hello-ack");
  assert.deepEqual(parsedAck.runtimeEnv, {
    [ORVLET_DYNAMIC_WORKFLOW_MODE_ENV]: "alwaysOn",
    [ORVLET_APPLICATION_RUN_ID_ENV]: runId,
    [ORVLET_APP_VERSION_ENV]: "2026.11.20",
  });
  connection.dispose();
});

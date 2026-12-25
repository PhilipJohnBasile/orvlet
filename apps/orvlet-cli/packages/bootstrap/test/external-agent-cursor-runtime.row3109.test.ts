// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/external-agent-cursor-runtime.row3109.test.ts
// Row 3109 (specs/cursor-local-agent-row3109.md): end-to-end Orvlet runtime tests for built-in
// Cursor (`cursor-local`): CommandInbox queued messages, Restart agent session preserving transcript
// and handing off bounded history, isolated CURSOR_API_KEY delivery, and read-only executionRole.
import assert from "node:assert/strict";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { fileURLToPath } from "node:url";
import { createConfig } from "@orvlet/adapters/config";
import { SqliteSessionStore } from "@orvlet/adapters/storage";
import {
  EXTERNAL_AGENT_SESSION_ENTRY_TYPE,
  SessionEventType,
  type SessionEvent,
} from "@orvlet/contracts";
import { commandPayloadSchemas, sessionConfigStateSchema } from "@orvlet/shared/orvlet-protocol-v4";
import {
  agentSecretEnvKey,
  sanitizeOrvletRuntimeEnvInPlace,
} from "@orvlet/shared/runtime-env";
import { createOrvletApp } from "../src/app/create-app.ts";
import { parseExternalAgentBinding } from "../src/app/external-agent-binding.ts";
import { startProcessProviderRegistryRuntime } from "../src/app/process-provider-registry-runtime.ts";
import { getSessionDbPath } from "../src/app/session-store.ts";
import { NATIVE_HANDLERS } from "../src/orvlet-protocol-v4/commands/handlers/index.ts";
import { ProductProjection } from "../src/orvlet-protocol-v4/product-projection.ts";
import { createAcpHome, type AcpHome } from "./acp-harness.ts";

const FAKE_CURSOR = fileURLToPath(new URL("../../adapters/test/fixtures/fake-cursor-local.row3109.mjs", import.meta.url));
const FAKE_ACP = fileURLToPath(new URL("../../adapters/test/fixtures/fake-acp-agent.mjs", import.meta.url));

let home: AcpHome;
let store: SqliteSessionStore;
let providerRuntime: Awaited<ReturnType<typeof startProcessProviderRegistryRuntime>>;
let binDir: string;
let cursorLogPath: string;

before(async () => {
  home = await createAcpHome(1);
  binDir = join(home.home, "cursor-shims");
  await mkdir(binDir, { recursive: true });
  cursorLogPath = join(home.home, "cursor-runtime.log");
  await writeFile(cursorLogPath, "");
  const shimPath = join(binDir, "cursor-agent");
  await writeFile(
    shimPath,
    `#!/bin/sh\nexport FAKE_CURSOR_LOG="${cursorLogPath}"\nexport FAKE_CURSOR_ECHO_KEY="1"\nexec "${process.execPath}" "${FAKE_CURSOR}" "$@"\n`,
  );
  await chmod(shimPath, 0o755);

  await writeFile(
    join(home.home, ".orvlet", "cli", "external-agents.json"),
    JSON.stringify({
      version: 1,
      agents: [
        {
          id: "other-agent",
          title: "Other Agent",
          command: process.execPath,
          args: [FAKE_ACP],
          env: ["FAKE_ACP_LOG", "FAKE_ACP_ECHO_ENV"],
        },
      ],
    }),
  );

  const env = { ...home.env, PATH: `${binDir}:/usr/bin:/bin` };
  providerRuntime = await startProcessProviderRegistryRuntime(env);
  store = await SqliteSessionStore.openStartup({ dbPath: getSessionDbPath(createConfig({ env })) });
});

after(async () => {
  store.close();
  providerRuntime.dispose();
  await home.cleanup();
});

test("built-in Cursor task supports queued messages, Restart agent session with transcript handoff, and v4 command handler", async () => {
  const log = join(home.home, "cursor-restart.log");
  await writeFile(log, "");
  const env: NodeJS.ProcessEnv = {
    ...home.env,
    PATH: `${binDir}:/usr/bin:/bin`,
    FAKE_CURSOR_LOG: log,
  };
  const app = await createOrvletApp({
    env,
    version: "test",
    sessionStore: store,
    providerRegistry: providerRuntime.runtime.registryService,
    permissionBroker: { async requestPermission() { return { decision: "allow", reason: "ok" }; } },
    externalAgent: { agentId: "cursor", useWorktree: false },
    runtimeConfig: { mode: "build", modelStreaming: "on", workingDirectory: home.workspace },
  });
  const events: SessionEvent[] = [];
  app.runtime.subscribeEvents({ onSessionEvent: (event) => void events.push(event) });

  try {
    // 1. First turn + queued follow-up input admitted through runtime queue while turn is active.
    const firstTurn = app.submitPrompt({ text: "slow-turn first" });
    await new Promise((resolve) => setTimeout(resolve, 25));
    const queued = await app.enqueueDeferredInput!("slow-turn second");
    assert.equal(queued.kind, "queued");
    assert.ok(queued.pendingInputId);
    // Restart is refused while a turn is still running.
    await assert.rejects(
      app.restartExternalAgent!(),
      /Stop the running turn before restarting/u,
    );
    const firstResult = await firstTurn;
    assert.equal(firstResult.response, "echo:slow-turn first");
    assert.ok(
      events.some((e) => e.type === SessionEventType.TurnSteerQueued),
      "queued input during active Cursor turn emits TurnSteerQueued",
    );
    assert.equal(await app.removeQueueItem(queued.pendingInputId), true);
    const secondResult = await app.submitPrompt({ text: "slow-turn second" });
    assert.equal(secondResult.response, "echo:slow-turn second");

    const entriesBefore = await store.sessionEntries!({
      sessionID: app.sessionId,
      type: EXTERNAL_AGENT_SESSION_ENTRY_TYPE,
    });
    const sessionBefore = (entriesBefore.at(-1)!.data as { acpSessionId?: string }).acpSessionId;
    assert.ok(sessionBefore);

    // 2. Validate v4 command schema and invoke restartExternalAgent handler.
    assert.equal(commandPayloadSchemas.restartExternalAgent.safeParse({}).success, true);
    await NATIVE_HANDLERS.restartExternalAgent(
      {
        getRecord: () => ({ app, persistence: "persisted", traceContext: { traceId: "t" } }),
      } as never,
      {
        type: "restartExternalAgent",
        sessionId: app.sessionId,
        payload: {},
      } as never,
    );

    const entriesAfter = await store.sessionEntries!({
      sessionID: app.sessionId,
      type: EXTERNAL_AGENT_SESSION_ENTRY_TYPE,
    });
    const sessionAfter = (entriesAfter.at(-1)!.data as { acpSessionId?: string }).acpSessionId;
    assert.ok(sessionAfter);
    assert.notEqual(sessionAfter, sessionBefore, "restart must persist a fresh Cursor session id");
    assert.ok(
      events.some(
        (e) =>
          e.type === SessionEventType.ContextReloaded &&
          /restarted with a fresh session/u.test(String((e.payload as { summary?: string }).summary ?? "")),
      ),
    );

    // 3. Transcript history stays intact and the next turn receives bounded handoff.
    const transcript = await app.loadSessionTranscript();
    assert.ok(transcript.length >= 4, "earlier user and assistant turns remain in transcript");
    const afterRestart = await app.submitPrompt({ text: "continue after restart" });
    assert.match(afterRestart.response, /received-handoff/u);
  } finally {
    await app.close();
  }
});

test("stored CURSOR_API_KEY carrier reaches only the Cursor subprocess and never another agent", async () => {
  const SECRET = "cur_live_secret_canary_3109";
  const carrierKey = agentSecretEnvKey("cursor", "CURSOR_API_KEY");
  process.env[carrierKey] = SECRET;

  const otherLog = join(home.home, "other-key.log");
  await writeFile(cursorLogPath, "");
  await writeFile(otherLog, "");

  try {
    sanitizeOrvletRuntimeEnvInPlace(process.env);
    assert.equal(process.env[carrierKey], undefined, "runtime strips carrier from process.env");

    const cursorApp = await createOrvletApp({
      env: {
        ...home.env,
        PATH: `${binDir}:/usr/bin:/bin`,
      },
      version: "test",
      sessionStore: store,
      providerRegistry: providerRuntime.runtime.registryService,
      permissionBroker: { async requestPermission() { return { decision: "allow", reason: "ok" }; } },
      externalAgent: { agentId: "cursor", useWorktree: false },
      runtimeConfig: { mode: "build", modelStreaming: "on", workingDirectory: home.workspace },
    });
    await cursorApp.submitPrompt({ text: "hello" });
    await cursorApp.close();

    const otherApp = await createOrvletApp({
      env: {
        ...home.env,
        PATH: `${binDir}:/usr/bin:/bin`,
        FAKE_ACP_LOG: otherLog,
        FAKE_ACP_ECHO_ENV: "CURSOR_API_KEY",
      },
      version: "test",
      sessionStore: store,
      providerRegistry: providerRuntime.runtime.registryService,
      permissionBroker: { async requestPermission() { return { decision: "allow", reason: "ok" }; } },
      externalAgent: { agentId: "other-agent", useWorktree: false },
      runtimeConfig: { mode: "build", modelStreaming: "on", workingDirectory: home.workspace },
    });
    await otherApp.submitPrompt({ text: "hello" });
    await otherApp.close();

    const cursorEntries = (await readFile(cursorLogPath, "utf8"))
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { event?: string; cursorApiKey?: string | null });
    assert.equal(cursorEntries.find((e) => e.event === "started")?.cursorApiKey, SECRET);

    const otherEntries = (await readFile(otherLog, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { method?: string; values?: Record<string, string | null> });
    assert.equal(otherEntries.find((e) => e.method === "env-echo")?.values?.CURSOR_API_KEY, null);
  } finally {
    delete process.env[carrierKey];
  }
});

test("executionRole=read-only is immutable on Cursor tasks, rejected for non-Cursor agents, and projected in snapshot", async () => {
  const parsed = parseExternalAgentBinding({
    version: 1,
    agentId: "cursor",
    title: "Cursor",
    useWorktree: false,
    executionRole: "read-only",
  });
  assert.equal(parsed?.executionRole, "read-only");

  const projection = new ProductProjection("sess_ro", "epoch");
  projection.applyEvent({
    id: "evt_ro",
    sessionId: "sess_ro",
    type: SessionEventType.ExternalAgentChanged,
    timestamp: new Date(),
    traceId: "trace",
    sequenceNumber: 1,
    payload: {
      externalAgent: { id: "cursor", title: "Cursor", executionRole: "read-only" },
    },
  } as unknown as SessionEvent);
  assert.equal(projection.getSnapshot().config.externalAgent?.executionRole, "read-only");
  assert.equal(sessionConfigStateSchema.safeParse(projection.getSnapshot().config).success, true);

  const env: NodeJS.ProcessEnv = { ...home.env, PATH: `${binDir}:/usr/bin:/bin` };
  // Non-Cursor ACP agent cannot be created with read-only role.
  await assert.rejects(
    createOrvletApp({
      env,
      version: "test",
      sessionStore: store,
      providerRegistry: providerRuntime.runtime.registryService,
      permissionBroker: { async requestPermission() { return { decision: "allow", reason: "ok" }; } },
      externalAgent: { agentId: "other-agent", useWorktree: false, executionRole: "read-only" },
      runtimeConfig: { mode: "build", modelStreaming: "on", workingDirectory: home.workspace },
    }),
    /cannot start an enforced read-only task/u,
  );

  const app = await createOrvletApp({
    env,
    version: "test",
    sessionStore: store,
    providerRegistry: providerRuntime.runtime.registryService,
    permissionBroker: { async requestPermission() { return { decision: "allow", reason: "ok" }; } },
    externalAgent: { agentId: "cursor", useWorktree: false, executionRole: "read-only" },
    runtimeConfig: { mode: "build", modelStreaming: "on", workingDirectory: home.workspace },
  });
  try {
    await assert.rejects(
      app.switchExternalAgent!(null),
      /read-only task cannot switch/u,
    );
    const res = await app.submitPrompt({ text: "permission-write" });
    assert.match(res.response, /write-outcome:deny/u);
  } finally {
    await app.close();
  }
});

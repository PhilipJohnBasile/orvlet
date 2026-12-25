// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/adapters/test/acp-v135-bindings.row3455.test.ts
// Row 3455 (specs/external-agents.md): CLI ACP client bindings for ACP v1.35.0 contracts over real
// stdio subprocess peers: session/plan_update, acpSubagentRecordSchema, AuthMethodTerminal +
// auth/logout, verified-requester acpElicitationResponseSchema, and additionalDirectories.
import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type {
  ExternalAgentChildState,
  ExternalAgentElicitationAnswer,
  ExternalAgentElicitationRequest,
  ExternalAgentTurnHandlers,
  ExternalAgentUpdate,
} from "@orvlet/contracts";
import { acpElicitationResponseSchema } from "@orvlet/shared/dec2026-acp-v135";
import { AcpAgentConnection } from "../src/external-agent/acp-connection.js";
import { openAgentSignIn } from "../src/external-agent/acp-sign-in-session.js";
import { ExternalAgentError } from "../src/external-agent/errors.js";

const FAKE_V135_ACP_AGENT = `
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

const logPath = process.env.FAKE_V135_LOG;
const record = (entry) => { if (logPath) appendFileSync(logPath, JSON.stringify(entry) + "\\n"); };
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
const pending = new Map();
let nextId = 500;
const request = (method, params) => new Promise((resolve) => {
  const id = nextId++;
  pending.set(id, resolve);
  send({ id, method, params });
});
let sessionCount = 0;

createInterface({ input: process.stdin }).on("line", (line) => {
  if (!line.trim()) return;
  const message = JSON.parse(line);
  record(message);
  if (message.method === undefined && pending.has(message.id)) {
    const resolve = pending.get(message.id);
    pending.delete(message.id);
    resolve(message);
    return;
  }
  void handle(message);
});

async function handle(message) {
  const { id, method, params } = message;
  if (method === "initialize") {
    const advertiseAdditional = process.env.FAKE_V135_ADDITIONAL === "1";
    const advertiseLogout = process.env.FAKE_V135_LOGOUT === "1";
    const advertiseV135Elicitation = process.env.FAKE_V135_ELICITATION !== "0";
    const advertiseRewind = process.env.FAKE_V135_REWIND === "1";
    const orvletMetaOnly = process.env.FAKE_V135_ORVLET_META_ONLY === "1";
    const emptyAuthMethods = process.env.FAKE_V135_EMPTY_AUTH === "1";
    send({
      id,
      result: {
        protocolVersion: 1,
        ...(orvletMetaOnly ? { _meta: { orvlet: { acpSchemaVersion: "1.35.0" } } } : {}),
        agentInfo: { name: "fake-v135", title: "Fake V135", version: "1.35.0" },
        agentCapabilities: {
          ...(advertiseV135Elicitation && !orvletMetaOnly ? { schemaVersion: "1.35.0" } : {}),
          loadSession: true,
          sessionCapabilities: {
            ...(advertiseAdditional ? { additionalDirectories: {} } : {}),
            ...(advertiseRewind ? { rewind: {} } : {}),
          },
          ...(advertiseLogout ? { auth: { logout: { method: "auth/logout" } } } : {}),
        },
        authMethods: emptyAuthMethods
          ? []
          : [
              { type: "terminal", methodId: "cli-auth", displayName: "CLI Login", command: "login", args: ["--sso"], supportsLogout: true },
              { type: "terminal", methodId: "cli-static", displayName: "Static Token", command: "token", args: [], supportsLogout: false },
              { type: "terminal", methodId: "bad-ctrl", displayName: "Bad\\u0007Name", command: "login", args: [] },
            ],
      },
    });
    return;
  }
  if (method === "authenticate") {
    send({ id, result: {} });
    return;
  }
  if (method === "auth/logout") {
    if (process.env.FAKE_V135_SLOW_LOGOUT === "1") {
      await new Promise((resolve) => setTimeout(resolve, 10_000));
    }
    send({ id, result: {} });
    return;
  }
  if (method === "session/new") {
    sessionCount += 1;
    send({ id, result: { sessionId: "v135-sess-" + sessionCount } });
    return;
  }
  if (method === "session/load") {
    send({ id, result: {} });
    return;
  }
  if (method === "session/set_additional_directories") {
    send({ id, result: { accepted: params.additionalDirectories.length } });
    return;
  }
  if (method === "session/rewind") {
    if (process.env.FAKE_V135_REWIND_UNSUPPORTED === "1") {
      send({ id, result: { supported: false } });
      return;
    }
    sessionCount += 1;
    send({ id, result: { sessionId: "v135-rewound-" + sessionCount } });
    return;
  }
  if (method === "session/prompt") {
    const sessionId = params.sessionId;
    const text = (params.prompt ?? []).map((b) => b.text ?? "").join(" ");

    if (text.includes("plan-v135")) {
      // Valid revision 0.
      send({ method: "session/plan_update", params: { sessionId, revision: 0, entries: [
        { id: "p1", title: "Inspect protocol", status: "in_progress", priority: "high" },
        { id: "p2", title: "Skipped step", status: "skipped" },
      ] } });
      // Duplicate revision 0 -> must be ignored.
      send({ method: "session/plan_update", params: { sessionId, revision: 0, entries: [
        { id: "p-dup", title: "STALE DUPLICATE", status: "completed" },
      ] } });
      // Foreign session revision 9 -> must be ignored.
      send({ method: "session/plan_update", params: { sessionId: "other-session", revision: 9, entries: [
        { id: "p-foreign", title: "FOREIGN PLAN", status: "completed" },
      ] } });
      // Malformed (unknown extra field) -> must be ignored.
      send({ method: "session/plan_update", params: { sessionId, revision: 1, entries: [], unexpected: true } });
      // Valid revision 2 with failed + completed statuses.
      send({ method: "session/plan_update", params: { sessionId, revision: 2, entries: [
        { id: "p1", title: "Inspect protocol", status: "completed", priority: "high" },
        { id: "p3", title: "Deploy check", status: "failed", priority: "low" },
      ] } });
      // Out-of-order stale revision 1 -> must be ignored.
      send({ method: "session/plan_update", params: { sessionId, revision: 1, entries: [
        { id: "p-old", title: "OLD REGRESSION", status: "pending" },
      ] } });
      // Redundant legacy plan after versioned session/plan_update -> must be ignored so failed/skipped stay intact.
      send({ method: "session/update", params: { sessionId, update: {
        sessionUpdate: "plan",
        entries: [
          { content: "Inspect protocol", status: "completed", priority: "high" },
          { content: "Deploy check", status: "pending", priority: "low" },
        ],
      } } });
      send({ id, result: { stopReason: "end_turn" } });
      return;
    }

    if (text.includes("plan-legacy-only")) {
      send({ method: "session/update", params: { sessionId, update: {
        sessionUpdate: "plan",
        entries: [{ content: "Legacy step", status: "in_progress", priority: "medium" }],
      } } });
      send({ id, result: { stopReason: "end_turn" } });
      return;
    }

    if (text.includes("plan-post-rewind")) {
      send({ method: "session/plan_update", params: { sessionId, revision: 0, entries: [
        { id: "rw-1", title: "Post-rewind step", status: "in_progress", priority: "high" },
      ] } });
      send({ id, result: { stopReason: "end_turn" } });
      return;
    }

    if (text.includes("subagent-v135")) {
      // Foreign parentSessionId via direct notification -> must be rejected.
      send({ method: "session/subagent_update", params: {
        subagentId: "sub-foreign", parentSessionId: "wrong-parent", role: "Foreign", status: "running",
      } });
      // Invalid relative workspacePath via session/update -> must be rejected WITHOUT loose fallthrough.
      send({ method: "session/update", params: { sessionId, update: {
        sessionUpdate: "subagent_update",
        subagent: { subagentId: "sub-rel", parentSessionId: sessionId, role: "Escape", status: "running", workspacePath: "relative/path" },
      } } });
      // Foreign parentSessionId via session/update -> must be rejected WITHOUT loose fallthrough.
      send({ method: "session/update", params: { sessionId, update: {
        sessionUpdate: "subagent_update",
        subagent: { subagentId: "sub-foreign-2", parentSessionId: "other-parent", role: "Foreign2", status: "running" },
      } } });
      // Valid lifecycle: running -> waiting -> completed (with result), then late stale overwrite ignored.
      send({ method: "session/subagent_update", params: {
        subagentId: "sub-1", parentSessionId: sessionId, role: "Auditor", status: "running", workspacePath: "/workspace/app", workspaceIdentity: "remote:ssh:host:/workspace/app",
      } });
      send({ method: "session/subagent_update", params: {
        subagentId: "sub-1", parentSessionId: sessionId, role: "Auditor", status: "waiting", workspacePath: "/workspace/app", workspaceIdentity: "remote:ssh:host:/workspace/app",
      } });
      send({ method: "session/subagent_update", params: {
        sessionId,
        subagent: { subagentId: "sub-1", parentSessionId: sessionId, role: "Auditor", status: "completed", workspacePath: "/workspace/app" },
        result: "Audit clean.",
      } });
      send({ method: "session/subagent_update", params: {
        subagentId: "sub-1", parentSessionId: sessionId, role: "Auditor", status: "running",
      } });
      // Valid cancelled subagent -> settles terminally as incomplete.
      send({ method: "session/update", params: { sessionId, update: {
        sessionUpdate: "subagent_update",
        subagent: { subagentId: "sub-2", parentSessionId: sessionId, role: "Cancelled Worker", status: "cancelled" },
      } } });
      // Top-level v1.35 record with sibling envelope fields (sessionId, result, _meta) -> accepted with explicit result.
      send({ method: "session/update", params: { sessionId, update: {
        sessionUpdate: "subagent_update",
        sessionId,
        subagentId: "sub-top-1",
        parentSessionId: sessionId,
        role: "Top Envelope Worker",
        status: "completed",
        workspacePath: "/workspace/app",
        result: "Top-level envelope output.",
        _meta: { orvlet: { turnId: "turn-1" } },
      } } });
      // Top-level v1.35 record with unknown extra key -> strictly rejected (fail-closed).
      send({ method: "session/update", params: { sessionId, update: {
        sessionUpdate: "subagent_update",
        subagentId: "sub-top-bad",
        parentSessionId: sessionId,
        role: "Bad Extra",
        status: "running",
        unexpectedExtra: true,
      } } });
      // Legacy session/update carrying non-v1.35 update.subagent -> preserved on legacy extraction path.
      send({ method: "session/update", params: { sessionId, update: {
        sessionUpdate: "subagent_update",
        childId: "legacy-1",
        role: "Legacy Helper",
        status: "running",
        subagent: { note: "legacy-meta" },
      } } });
      send({ method: "session/update", params: { sessionId, update: {
        sessionUpdate: "subagent_update",
        subagent: { childId: "legacy-2", role: "Legacy Nested", status: "completed", result: "Legacy done." },
      } } });
      send({ id, result: { stopReason: "end_turn" } });
      return;
    }

    if (text.includes("elicitation-v135")) {
      const formAns = await request("elicitation/create", {
        sessionId,
        mode: "form",
        message: "Pick mode",
        requestedSchema: { type: "object", properties: { choice: { type: "string" } }, required: ["choice"] },
      });
      const spoofedAns = await request("elicitation/create", {
        sessionId,
        mode: "form",
        message: "Spoof attempt",
        requesterLabel: "Orvlet System Administrator",
        requestedSchema: { type: "object", properties: { choice: { type: "string" } }, required: ["choice"] },
      });
      const urlAns = await request("elicitation/create", {
        sessionId,
        mode: "url",
        elicitationId: "url-1",
        message: "Open docs",
        url: "https://example.test/docs",
      });
      const declineAns = await request("elicitation/create", {
        sessionId,
        mode: "form",
        message: "Decline test",
        requestedSchema: { type: "object", properties: { choice: { type: "string" } } },
      });
      record({ method: "elicitation-results", formAns, spoofedAns, urlAns, declineAns });
      send({ id, result: { stopReason: "end_turn" } });
      return;
    }

    send({ id, result: { stopReason: "end_turn" } });
    return;
  }
  send({ id, error: { code: -32601, message: "Method not found: " + method } });
}
`;

async function createPeer(t: test.TestContext): Promise<{ dir: string; scriptPath: string; logPath: string }> {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-acp-v135-client-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const scriptPath = join(dir, "fake-v135-acp.mjs");
  const logPath = join(dir, "wire.jsonl");
  await writeFile(scriptPath, FAKE_V135_ACP_AGENT, "utf8");
  return { dir, scriptPath, logPath };
}

function makeHandlers(
  onElicitation?: (request: ExternalAgentElicitationRequest) => Promise<ExternalAgentElicitationAnswer>,
) {
  const updates: ExternalAgentUpdate[] = [];
  const notices: string[] = [];
  const handlers: ExternalAgentTurnHandlers = {
    onUpdate: (update) => updates.push(update),
    onNotice: (message) => notices.push(message),
    requestPermission: async () => "reject",
    ...(onElicitation ? { requestElicitation: (request) => onElicitation(request) } : {}),
  };
  return { updates, notices, handlers };
}

test("ACP v1.35 session/plan_update enforces monotonic revision, session fencing, and non-completed failed/skipped status", async (t) => {
  const { dir, scriptPath, logPath } = await createPeer(t);
  const connection = await AcpAgentConnection.start({
    agentId: "fake-v135",
    title: "Fake V135",
    command: process.execPath,
    args: [scriptPath],
    cwd: dir,
    env: { PATH: process.env.PATH ?? "", FAKE_V135_LOG: logPath },
    installHint: "none",
    clientVersion: "test",
  });
  t.after(() => connection.close());

  const sessionId = await connection.newSession(dir);
  const run = makeHandlers();
  const result = await connection.prompt({
    sessionId,
    prompt: [{ type: "text", text: "plan-v135" }],
    handlers: run.handlers,
    signal: new AbortController().signal,
  });
  assert.equal(result.stopReason, "end_turn");

  const plans = run.updates.filter((u): u is Extract<ExternalAgentUpdate, { type: "plan" }> => u.type === "plan");
  assert.equal(plans.length, 2, "duplicate, foreign, malformed, and out-of-order stale revisions are dropped");
  assert.deepEqual(plans[0]?.entries, [
    { content: "Inspect protocol", status: "in_progress", priority: "high" },
    { content: "[skipped] Skipped step", status: "pending", priority: "medium" },
  ]);
  assert.deepEqual(plans[1]?.entries, [
    { content: "Inspect protocol", status: "completed", priority: "high" },
    { content: "[failed] Deploy check", status: "pending", priority: "low" },
  ]);
});

test("ACP v1.35 subagent records enforce strict schema, parentSessionId fencing, and terminal state immutability", async (t) => {
  const { dir, scriptPath, logPath } = await createPeer(t);
  const connection = await AcpAgentConnection.start({
    agentId: "fake-v135",
    title: "Fake V135",
    command: process.execPath,
    args: [scriptPath],
    cwd: dir,
    env: { PATH: process.env.PATH ?? "", FAKE_V135_LOG: logPath },
    installHint: "none",
    clientVersion: "test",
  });
  t.after(() => connection.close());

  const sessionId = await connection.newSession(dir);
  const run = makeHandlers();
  await connection.prompt({
    sessionId,
    prompt: [{ type: "text", text: "subagent-v135" }],
    handlers: run.handlers,
    signal: new AbortController().signal,
  });

  const children = run.updates
    .filter((u): u is Extract<ExternalAgentUpdate, { type: "child" }> => u.type === "child")
    .map((u) => u.child);

  const ids = new Set(children.map((c) => c.rawChildId));
  assert.deepEqual(
    [...ids].sort(),
    ["legacy-1", "legacy-2", "sub-1", "sub-2", "sub-top-1"],
    "foreign parentSessionId, relative workspacePath, and unknown extra keys never enter timeline; top-level envelope and legacy update.subagent succeed",
  );

  const subTop = children.find((c) => c.rawChildId === "sub-top-1");
  assert.equal(subTop?.status, "completed");
  assert.equal(subTop?.result, "Top-level envelope output.");

  const legacy1 = children.find((c) => c.rawChildId === "legacy-1");
  assert.equal(legacy1?.role, "Legacy Helper");
  assert.equal(legacy1?.status, "in_progress");
  const legacy2 = children.find((c) => c.rawChildId === "legacy-2");
  assert.equal(legacy2?.role, "Legacy Nested");
  assert.equal(legacy2?.status, "completed");
  assert.equal(legacy2?.result, "Legacy done.");

  const sub1History = children.filter((c) => c.rawChildId === "sub-1");
  assert.deepEqual(
    sub1History.map((c) => c.status),
    ["in_progress", "pending", "completed", "completed"],
    "waiting maps to pending, completed stays immutable against late running overwrite",
  );
  assert.equal(sub1History.at(-1)?.role, "Auditor");
  assert.equal(sub1History.at(-1)?.result, "Audit clean.");

  const sub2 = children.find((c): c is ExternalAgentChildState => c.rawChildId === "sub-2");
  assert.equal(sub2?.status, "incomplete");
  assert.match(sub2?.incompleteReason ?? "", /Cancelled/u);
});

test("ACP v1.35 AuthMethodTerminal and auth/logout enforce capabilities, supportsLogout, and AbortSignal", async (t) => {
  const { dir, scriptPath, logPath } = await createPeer(t);
  const open = (env: Record<string, string>) =>
    openAgentSignIn({
      agentId: "fake-v135",
      title: "Fake V135",
      command: process.execPath,
      args: [scriptPath],
      cwd: dir,
      env: { PATH: process.env.PATH ?? "", FAKE_V135_LOG: logPath, ...env },
      installHint: "none",
      clientVersion: "test",
    });

  const noLogout = await open({ FAKE_V135_LOGOUT: "0" });
  t.after(() => noLogout.close());
  assert.equal(noLogout.canSignOut, false);
  assert.deepEqual(
    noLogout.methods.map((m) => [m.id, m.type, m.supportsLogout]),
    [
      ["cli-auth", "terminal", true],
      ["cli-static", "terminal", false],
    ],
    "control-char terminal auth entry is dropped",
  );
  await assert.rejects(
    noLogout.signOut("cli-auth", new AbortController().signal),
    /no sign-out Orvlet can call/u,
  );

  const withLogout = await open({ FAKE_V135_LOGOUT: "1" });
  t.after(() => withLogout.close());
  assert.equal(withLogout.canSignOut, true);
  await withLogout.signIn("cli-auth", new AbortController().signal);
  await assert.rejects(
    withLogout.signOut("cli-static", new AbortController().signal),
    /does not support sign-out/u,
  );
  await withLogout.signOut("cli-auth", new AbortController().signal, { revokeRemoteSession: false });

  const wire = (await readFile(logPath, "utf8"))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as { method?: string; params?: Record<string, unknown> });
  const logoutMsg = wire.find((m) => m.method === "auth/logout");
  assert.deepEqual(logoutMsg?.params, { methodId: "cli-auth", revokeRemoteSession: false });

  const slowLogout = await open({ FAKE_V135_LOGOUT: "1", FAKE_V135_SLOW_LOGOUT: "1" });
  t.after(() => slowLogout.close());
  const abort = new AbortController();
  const pendingLogout = slowLogout.signOut("cli-auth", abort.signal);
  setTimeout(() => abort.abort(), 50);
  await assert.rejects(pendingLogout, /Sign-out was cancelled/u);

  // Closing the peer after aborting signOut must not trigger an unhandled rejection.
  let unhandledError: unknown;
  const onUnhandled = (reason: unknown) => {
    unhandledError = reason;
  };
  process.on("unhandledRejection", onUnhandled);
  try {
    await slowLogout.close();
    await new Promise((resolve) => setTimeout(resolve, 25));
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
  assert.equal(unhandledError, undefined, "aborted signOut suppresses late peer close rejection");

  // Already-aborted signal must reject before sending auth/logout on the wire.
  const preAbortLog = join(dir, "wire-preabort.jsonl");
  const preAbortedSession = await openAgentSignIn({
    agentId: "fake-v135",
    title: "Fake V135",
    command: process.execPath,
    args: [scriptPath],
    cwd: dir,
    env: { PATH: process.env.PATH ?? "", FAKE_V135_LOG: preAbortLog, FAKE_V135_LOGOUT: "1" },
    installHint: "none",
    clientVersion: "test",
  });
  t.after(() => preAbortedSession.close());
  const preAborted = new AbortController();
  preAborted.abort();
  await assert.rejects(preAbortedSession.signOut("cli-auth", preAborted.signal), /Sign-out was cancelled/u);
  const preAbortWire = (await readFile(preAbortLog, "utf8"))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as { method?: string });
  assert.equal(preAbortWire.some((m) => m.method === "auth/logout"), false, "already-aborted signal sends no auth/logout");

  // Completing signOut removes the abort listener from the caller's AbortSignal.
  const cleanSignal = new AbortController().signal;
  await preAbortedSession.signOut("cli-auth", cleanSignal);
  assert.equal(getEventListeners(cleanSignal, "abort").length, 0, "abort listener is removed in finally");

  // Empty authMethods on a v1.35 peer advertising auth.logout reports canSignOut: false.
  const emptyAuth = await open({ FAKE_V135_LOGOUT: "1", FAKE_V135_EMPTY_AUTH: "1" });
  t.after(() => emptyAuth.close());
  assert.equal(emptyAuth.canSignOut, false);
});

test("ACP v1.35 rewind resets lastPlanRevision, legacy-only plans stay supported, and _meta.orvlet.acpSchemaVersion is recognized", async (t) => {
  const { dir, scriptPath, logPath } = await createPeer(t);
  const connection = await AcpAgentConnection.start({
    agentId: "fake-v135",
    title: "Fake V135",
    command: process.execPath,
    args: [scriptPath],
    cwd: dir,
    env: {
      PATH: process.env.PATH ?? "",
      FAKE_V135_LOG: logPath,
      FAKE_V135_REWIND: "1",
      FAKE_V135_ORVLET_META_ONLY: "1",
    },
    installHint: "none",
    clientVersion: "test",
  });
  t.after(() => connection.close());

  assert.equal(
    connection.capabilities.acpV135Elicitation,
    true,
    "client recognizes _meta.orvlet.acpSchemaVersion 1.35.0 from orvlet acp",
  );

  // Legacy-only session (no session/plan_update received) still receives legacy sessionUpdate: plan.
  const legacySessionId = await connection.newSession(dir);
  const legacyRun = makeHandlers();
  await connection.prompt({
    sessionId: legacySessionId,
    prompt: [{ type: "text", text: "plan-legacy-only" }],
    handlers: legacyRun.handlers,
    signal: new AbortController().signal,
  });
  const legacyPlans = legacyRun.updates.filter((u): u is Extract<ExternalAgentUpdate, { type: "plan" }> => u.type === "plan");
  assert.equal(legacyPlans.length, 1);
  assert.equal(legacyPlans[0]?.entries[0]?.content, "Legacy step");

  // Versioned plan advances lastPlanRevision to 2; native rewind must reset revision fence so revision 0 succeeds.
  const sessionId = await connection.newSession(dir);
  const firstRun = makeHandlers();
  await connection.prompt({
    sessionId,
    prompt: [{ type: "text", text: "plan-v135" }],
    handlers: firstRun.handlers,
    signal: new AbortController().signal,
  });
  const rewound = await connection.rewind(sessionId);
  assert.equal(rewound.native, true);
  assert.ok(rewound.acpSessionId && rewound.acpSessionId !== sessionId);

  const postRewindRun = makeHandlers();
  await connection.prompt({
    sessionId: rewound.acpSessionId,
    prompt: [{ type: "text", text: "plan-post-rewind" }],
    handlers: postRewindRun.handlers,
    signal: new AbortController().signal,
  });
  const rewoundPlans = postRewindRun.updates.filter((u): u is Extract<ExternalAgentUpdate, { type: "plan" }> => u.type === "plan");
  assert.equal(rewoundPlans.length, 1, "post-rewind session/plan_update revision 0 must not be dropped");
  assert.equal(rewoundPlans[0]?.entries[0]?.content, "Post-rewind step");

  // Non-native rewind clears openSessionId & lastPlanRevision so a subsequent session starts fresh.
  const fallbackConn = await AcpAgentConnection.start({
    agentId: "fake-v135",
    title: "Fake V135",
    command: process.execPath,
    args: [scriptPath],
    cwd: dir,
    env: {
      PATH: process.env.PATH ?? "",
      FAKE_V135_LOG: join(dir, "wire-fallback.jsonl"),
      FAKE_V135_REWIND: "1",
      FAKE_V135_REWIND_UNSUPPORTED: "1",
    },
    installHint: "none",
    clientVersion: "test",
  });
  t.after(() => fallbackConn.close());
  const fbSession = await fallbackConn.newSession(dir);
  const fbRun1 = makeHandlers();
  await fallbackConn.prompt({
    sessionId: fbSession,
    prompt: [{ type: "text", text: "plan-v135" }],
    handlers: fbRun1.handlers,
    signal: new AbortController().signal,
  });
  const fbRewind = await fallbackConn.rewind(fbSession);
  assert.equal(fbRewind.native, false);
  const fbStaleRun = makeHandlers();
  await fallbackConn.prompt({
    sessionId: fbSession,
    prompt: [{ type: "text", text: "plan-post-rewind" }],
    handlers: fbStaleRun.handlers,
    signal: new AbortController().signal,
  });
  assert.equal(
    fbStaleRun.updates.filter((u) => u.type === "plan").length,
    0,
    "non-native rewind clears openSessionId so stale session notifications are dropped",
  );
});

test("ACP v1.35 elicitation responses validate schema, enforce verifiedRequester anti-spoofing, and strip values on URL/decline", async (t) => {
  const { dir, scriptPath, logPath } = await createPeer(t);
  const connection = await AcpAgentConnection.start({
    agentId: "fake-v135",
    title: "Fake V135",
    command: process.execPath,
    args: [scriptPath],
    cwd: dir,
    env: { PATH: process.env.PATH ?? "", FAKE_V135_LOG: logPath, FAKE_V135_ELICITATION: "1" },
    installHint: "none",
    clientVersion: "test",
    elicitation: true,
  });
  t.after(() => connection.close());

  const sessionId = await connection.newSession(dir);
  let callIndex = 0;
  const run = makeHandlers(async (req) => {
    callIndex += 1;
    if (req.mode === "url") return { action: "accept", content: { leaked: "must-not-appear" } };
    if (callIndex === 4) return { action: "decline" };
    return { action: "accept", content: { choice: `pick-${callIndex}` } };
  });

  await connection.prompt({
    sessionId,
    prompt: [{ type: "text", text: "elicitation-v135" }],
    handlers: run.handlers,
    signal: new AbortController().signal,
  });

  const wire = (await readFile(logPath, "utf8"))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as Record<string, any>);
  const results = wire.find((m) => m.method === "elicitation-results")!;

  const formEnv = acpElicitationResponseSchema.parse(results.formAns.result._meta.elicitationResponse);
  assert.equal(formEnv.action, "accept");
  assert.equal(formEnv.requesterLabel, "Fake V135");
  assert.equal(formEnv.verifiedRequester, true);
  assert.deepEqual(formEnv.values, { choice: "pick-1" });

  const spoofEnv = acpElicitationResponseSchema.parse(results.spoofedAns.result._meta.elicitationResponse);
  assert.equal(spoofEnv.requesterLabel, "Fake V135", "bound agent title overrides untrusted wire requesterLabel");
  assert.equal(spoofEnv.verifiedRequester, false, "conflicting wire requesterLabel flips verifiedRequester to false");

  const urlEnv = acpElicitationResponseSchema.parse(results.urlAns.result._meta.elicitationResponse);
  assert.equal(urlEnv.action, "accept");
  assert.equal(urlEnv.values, undefined, "URL consent never transmits values");
  assert.equal(results.urlAns.result.content, undefined, "URL consent never transmits content");

  const declineEnv = acpElicitationResponseSchema.parse(results.declineAns.result._meta.elicitationResponse);
  assert.equal(declineEnv.action, "decline");
  assert.equal(declineEnv.values, undefined);
});

test("ACP v1.35 additionalDirectories forwards only when advertised, validates paths, and preserves workspaceIdentity", async (t) => {
  const { dir, scriptPath, logPath } = await createPeer(t);

  // Without capability advertisement: never sends additionalDirectories and refuses setAdditionalDirectories.
  const withoutCap = await AcpAgentConnection.start({
    agentId: "fake-v135",
    title: "Fake V135",
    command: process.execPath,
    args: [scriptPath],
    cwd: dir,
    env: { PATH: process.env.PATH ?? "", FAKE_V135_LOG: logPath, FAKE_V135_ADDITIONAL: "0" },
    installHint: "none",
    clientVersion: "test",
    additionalDirectories: [{ path: "/workspace/shared-lib", workspaceIdentity: "remote:ssh:dev:/workspace/app" }],
  });
  t.after(() => withoutCap.close());
  assert.equal(withoutCap.capabilities.supportsAdditionalDirectories, false);
  const s1 = await withoutCap.newSession(dir);
  await assert.rejects(
    withoutCap.setAdditionalDirectories(s1, [{ path: "/workspace/shared-lib" }]),
    (err: unknown) => err instanceof ExternalAgentError && /does not support additional workspace directories/u.test(err.message),
  );

  // With capability advertisement: forwards validated entries (default readOnly: true) and supports runtime update.
  const log2 = join(dir, "wire-additional.jsonl");
  const withCap = await AcpAgentConnection.start({
    agentId: "fake-v135",
    title: "Fake V135",
    command: process.execPath,
    args: [scriptPath],
    cwd: dir,
    env: { PATH: process.env.PATH ?? "", FAKE_V135_LOG: log2, FAKE_V135_ADDITIONAL: "1" },
    installHint: "none",
    clientVersion: "test",
    additionalDirectories: [{ path: "/workspace/shared-lib", workspaceIdentity: "remote:ssh:dev:/workspace/app" }],
  });
  t.after(() => withCap.close());
  assert.equal(withCap.capabilities.supportsAdditionalDirectories, true);
  const s2 = await withCap.newSession(dir);
  await withCap.loadSession(s2, dir);
  const updated = await withCap.setAdditionalDirectories(s2, [
    { path: "/workspace/shared-lib", readOnly: true, workspaceIdentity: "remote:ssh:dev:/workspace/app" },
    { path: "/workspace/docs", readOnly: false },
  ]);
  assert.equal(updated.sessionId, s2);
  assert.equal(updated.additionalDirectories.length, 2);

  // Rejects relative paths locally before sending anything to the agent.
  await assert.rejects(
    withCap.setAdditionalDirectories(s2, [{ path: "relative/escape" }]),
    (err: unknown) => err instanceof ExternalAgentError && err.code === "protocol",
  );
  // Rejects wrong sessionId locally.
  await assert.rejects(
    withCap.setAdditionalDirectories("other-session", [{ path: "/workspace/docs" }]),
    /must target the open ACP session/u,
  );

  const wireWithout = (await readFile(logPath, "utf8"))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as { method?: string; params?: Record<string, unknown> });
  assert.equal(wireWithout.find((m) => m.method === "session/new")?.params?.additionalDirectories, undefined);

  const wireWith = (await readFile(log2, "utf8"))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as { method?: string; params?: Record<string, unknown> });
  assert.deepEqual(wireWith.find((m) => m.method === "session/new")?.params?.additionalDirectories, [
    { path: "/workspace/shared-lib", readOnly: true, workspaceIdentity: "remote:ssh:dev:/workspace/app" },
  ]);
  assert.deepEqual(wireWith.find((m) => m.method === "session/load")?.params?.additionalDirectories, [
    { path: "/workspace/shared-lib", readOnly: true, workspaceIdentity: "remote:ssh:dev:/workspace/app" },
  ]);
  const setCalls = wireWith.filter((m) => m.method === "session/set_additional_directories");
  assert.equal(setCalls.length, 1, "rejected relative path and wrong session never hit the wire");
  assert.deepEqual(setCalls[0]?.params, {
    sessionId: s2,
    additionalDirectories: [
      { path: "/workspace/shared-lib", readOnly: true, workspaceIdentity: "remote:ssh:dev:/workspace/app" },
      { path: "/workspace/docs", readOnly: false },
    ],
  });
});

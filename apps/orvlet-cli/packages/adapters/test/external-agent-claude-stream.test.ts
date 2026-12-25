// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/adapters/test/external-agent-claude-stream.test.ts
// Regression tests for Claude Code 2.1.329 stream-json error frames, billing/org classification,
// /compact refusal handling, and NativeExternalAgent.lastTurnEndedAt gating (specs/external-agents.md).
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { ExternalAgentTurnHandlers, ExternalAgentUpdate } from "@orvlet/contracts";
import { claudeStreamDriver } from "../src/external-agent/claude-stream-driver.ts";
import {
  classifyClaudeCompactOutcome,
  classifyClaudeResultError,
  isClaudeApiErrorAssistantFrame,
} from "../src/external-agent/claude-stream-errors.ts";
import { ExternalAgentError } from "../src/external-agent/errors.ts";
import { NativeExternalAgent, type NativeProtocolSession } from "../src/external-agent/native-agent.ts";

const ORG_BILLING_TEXT =
  "OAuth authentication is currently not allowed for this organization. This is usually because a payment is past due or your organization has disabled OAuth. Please contact your administrator or use an Anthropic API key instead.";

const FAKE_CLAUDE_21329_SCRIPT = [
  "#!/usr/bin/env node",
  'import { createInterface } from "node:readline";',
  'const send = (m) => process.stdout.write(JSON.stringify(m) + "\\n");',
  'const sessionId = process.argv[process.argv.indexOf("--session-id") + 1] ?? process.argv[process.argv.indexOf("--resume") + 1] ?? "claude-21329";',
  "let compactMode = process.env.FAKE_CLAUDE_COMPACT_MODE ?? 'not-enough';",
  "let interrupted;",
  'createInterface({ input: process.stdin }).on("line", async (line) => {',
  "  const m = JSON.parse(line);",
  '  if (m.type === "control_request") {',
  '    if (m.request.subtype === "initialize") {',
  '      return send({ type: "control_response", response: { subtype: "success", request_id: m.request_id, response: { commands: [{ name: "compact", description: "Compact" }], models: [{ value: "default", displayName: "Default" }] } } });',
  "    }",
  '    if (m.request.subtype === "interrupt") {',
  "      interrupted?.();",
  '      return send({ type: "control_response", response: { subtype: "success", request_id: m.request_id, response: {} } });',
  "    }",
  "  }",
  '  if (m.type !== "user") return;',
  '  const prompt = m.message.content.map((b) => b.text ?? "").join(" ");',
  '  send({ type: "system", subtype: "init", session_id: sessionId });',
  '  if (prompt === "/compact") {',
  '    if (compactMode === "not-enough") {',
  '      return send({ type: "result", subtype: "success", is_error: false, result: "Not enough messages to compact.", session_id: sessionId });',
  "    }",
  '    if (compactMode === "local-command-refusal") {',
  '      send({ type: "assistant", message: { id: "c-refuse", role: "assistant", content: [{ type: "text", text: "<local-command-stdout>Nothing to compact.</local-command-stdout>" }] } });',
  '      return send({ type: "result", subtype: "success", is_error: false, result: "", session_id: sessionId });',
  "    }",
  '    if (compactMode === "boundary-with-discussion") {',
  '      send({ type: "system", subtype: "compact_boundary", session_id: sessionId });',
  '      return send({ type: "result", subtype: "success", is_error: false, result: "Summary: fixed not enough messages to compact handling.", session_id: sessionId });',
  "    }",
  '    return send({ type: "result", subtype: "success", is_error: false, result: "Compacted conversation.", session_id: sessionId });',
  "  }",
  '  if (prompt === "org-billing-403") {',
  '    send({ type: "assistant", is_api_error_message: true, error: "oauth_org_not_allowed", message: { model: "<synthetic>", content: [{ type: "text", text: ' + JSON.stringify(ORG_BILLING_TEXT) + " }] } });",
  '    return send({ type: "result", subtype: "success", is_error: true, api_error_code: "oauth_not_allowed_for_organization", result: ' + JSON.stringify(ORG_BILLING_TEXT) + ", session_id: sessionId });",
  "  }",
  '  if (prompt === "synthetic-fallback-only") {',
  '    send({ type: "assistant", is_api_error_message: true, error: "oauth_org_not_allowed", message: { model: "<synthetic>", content: [{ type: "text", text: ' + JSON.stringify(ORG_BILLING_TEXT) + " }] } });",
  '    return send({ type: "result", subtype: "error_during_execution", is_error: true, result: "", errors: [], session_id: sessionId });',
  "  }",
  '  if (prompt === "synthetic-error-code-only") {',
  '    send({ type: "assistant", error: "billing_error", message: { model: "<synthetic>", content: [{ type: "text", text: "Your credit balance is too low. Visit Billing or use an API key." }] } });',
  '    return send({ type: "result", subtype: "error_during_execution", is_error: true, result: "Your credit balance is too low. Visit Billing or use an API key.", session_id: sessionId });',
  "  }",
  '  if (prompt === "auth-not-logged-in") {',
  '    send({ type: "assistant", is_api_error_message: true, error: "authentication_failed", message: { model: "<synthetic>", content: [{ type: "text", text: "Not logged in · Please run /login" }] } });',
  '    return send({ type: "result", subtype: "success", is_error: true, result: "Not logged in · Please run /login", session_id: sessionId });',
  "  }",
  '  if (prompt === "hang") {',
  "    await new Promise((resolve) => { interrupted = resolve; });",
  '    return send({ type: "result", subtype: "error_during_execution", is_error: true, result: "interrupted", session_id: sessionId });',
  "  }",
  '  send({ type: "stream_event", event: { type: "message_start", message: { id: "ok-1" } } });',
  '  send({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "Ready." } } });',
  '  send({ type: "assistant", message: { id: "ok-1", role: "assistant", content: [{ type: "text", text: "Ready." }] } });',
  '  return send({ type: "result", subtype: "success", is_error: false, result: "Ready.", session_id: sessionId, usage: { input_tokens: 4, output_tokens: 2 } });',
  "});",
].join("\n");

async function setupClaude(t: test.TestContext, compactMode = "not-enough") {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-claude-21329-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const scriptPath = join(dir, "fake-claude-21329.mjs");
  await writeFile(scriptPath, FAKE_CLAUDE_21329_SCRIPT);
  const agent = new NativeExternalAgent({
    binding: { version: 1, agentId: "claude-code", title: "Claude Code", useWorktree: false },
    workspacePath: dir,
    driver: claudeStreamDriver,
    resolveLaunch: async () => ({
      command: process.execPath,
      args: [scriptPath],
      env: { PATH: process.env.PATH ?? "", HOME: dir, FAKE_CLAUDE_COMPACT_MODE: compactMode },
      installHint: "Install Claude Code.",
    }),
    directoryExists: async () => true,
    clientVersion: "test",
  });
  t.after(() => agent.close());
  return { agent, dir };
}

function recorder() {
  const updates: ExternalAgentUpdate[] = [];
  const handlers: ExternalAgentTurnHandlers = {
    onUpdate: (update) => updates.push(update),
    onNotice: () => undefined,
    requestPermission: async () => "reject",
  };
  return { updates, handlers };
}

test("claude 2.1.329: synthetic is_api_error_message frame does not emit assistant text, preserves org/billing error as agent_error, and leaves lastTurnEndedAt unset", async (t) => {
  const { agent, dir } = await setupClaude(t);
  const run = recorder();
  let capturedError: unknown;
  await assert.rejects(
    agent.runTurn({
      prompt: [{ type: "text", text: "org-billing-403" }],
      cwd: dir,
      signal: new AbortController().signal,
      handlers: run.handlers,
    }),
    (error: unknown) => {
      capturedError = error;
      return true;
    },
  );
  assert.ok(capturedError instanceof ExternalAgentError);
  assert.equal(capturedError.code, "agent_error", "403 billing/org error must not be misclassified as auth_required");
  assert.match(capturedError.message, /payment is past due/u);
  assert.doesNotMatch(capturedError.message, /needs you to sign in/u);
  assert.deepEqual(
    run.updates.filter((u) => u.type === "text"),
    [],
    "synthetic API error assistant frame must not duplicate into assistant text updates",
  );
  assert.equal(
    agent.binding().lastTurnEndedAt,
    undefined,
    "a failing turn must not arm lastTurnEndedAt for idle compaction",
  );
});

test("claude 2.1.329: synthetic error text is retained only as fallback detail when result omits text", async (t) => {
  const { agent, dir } = await setupClaude(t);
  const run = recorder();
  await assert.rejects(
    agent.runTurn({
      prompt: [{ type: "text", text: "synthetic-fallback-only" }],
      cwd: dir,
      signal: new AbortController().signal,
      handlers: run.handlers,
    }),
    (error: unknown) =>
      error instanceof ExternalAgentError &&
      error.code === "agent_error" &&
      error.message.includes(ORG_BILLING_TEXT),
  );
  assert.deepEqual(
    run.updates.filter((u) => u.type === "text"),
    [],
    "fallback error frame must still not emit ordinary assistant text",
  );
});

test("claude 2.1.329: assistant frame with string error code without is_api_error_message does not emit assistant text or auth_required", async (t) => {
  const { agent, dir } = await setupClaude(t);
  const run = recorder();
  await assert.rejects(
    agent.runTurn({
      prompt: [{ type: "text", text: "synthetic-error-code-only" }],
      cwd: dir,
      signal: new AbortController().signal,
      handlers: run.handlers,
    }),
    (error: unknown) =>
      error instanceof ExternalAgentError &&
      error.code === "agent_error" &&
      /credit balance is too low/u.test(error.message),
  );
  assert.deepEqual(run.updates.filter((u) => u.type === "text"), []);
});

test("claude 2.1.329: genuine unauthenticated error still classifies as auth_required without leaking synthetic assistant text", async (t) => {
  const { agent, dir } = await setupClaude(t);
  const run = recorder();
  await assert.rejects(
    agent.runTurn({
      prompt: [{ type: "text", text: "auth-not-logged-in" }],
      cwd: dir,
      signal: new AbortController().signal,
      handlers: run.handlers,
    }),
    (error: unknown) =>
      error instanceof ExternalAgentError &&
      error.code === "auth_required" &&
      /needs you to sign in/u.test(error.message) &&
      /Not logged in/u.test(error.message),
  );
  assert.deepEqual(run.updates.filter((u) => u.type === "text"), []);
});

test("claude 2.1.329: /compact returning 'Not enough messages to compact.' reports supported: false instead of fabricating success", async (t) => {
  const { agent, dir } = await setupClaude(t, "not-enough");
  await agent.runTurn({
    prompt: [{ type: "text", text: "hello" }],
    cwd: dir,
    signal: new AbortController().signal,
    handlers: recorder().handlers,
  });
  const compact = await agent.compactContext();
  assert.equal(compact.supported, false);
  assert.equal(compact.message, "Claude Code did not compact its context: Not enough messages to compact.");
  assert.notEqual(compact.message, "Claude Code compacted its context.");
});

test("claude 2.1.329: /compact local-command refusal in assistant text reports supported: false; compact_boundary confirms success", async (t) => {
  const refused = await setupClaude(t, "local-command-refusal");
  await refused.agent.runTurn({
    prompt: [{ type: "text", text: "hello" }],
    cwd: refused.dir,
    signal: new AbortController().signal,
    handlers: recorder().handlers,
  });
  const refusal = await refused.agent.compactContext();
  assert.deepEqual(refusal, {
    supported: false,
    message: "Claude Code did not compact its context: Nothing to compact.",
  });

  const compacted = await setupClaude(t, "boundary-with-discussion");
  await compacted.agent.runTurn({
    prompt: [{ type: "text", text: "hello" }],
    cwd: compacted.dir,
    signal: new AbortController().signal,
    handlers: recorder().handlers,
  });
  const ok = await compacted.agent.compactContext();
  assert.deepEqual(ok, {
    supported: true,
    message: "Claude Code compacted its context.",
  });
});

test("native-agent: lastTurnEndedAt is set only on completed turns, never on failed, cancelled, or refused turns", async (t) => {
  const { agent, dir } = await setupClaude(t);

  // 1. Failing turn leaves lastTurnEndedAt unset.
  await assert.rejects(
    agent.runTurn({
      prompt: [{ type: "text", text: "org-billing-403" }],
      cwd: dir,
      signal: new AbortController().signal,
      handlers: recorder().handlers,
    }),
  );
  assert.equal(agent.binding().lastTurnEndedAt, undefined);

  // 2. Cancelled turn leaves lastTurnEndedAt unset.
  const controller = new AbortController();
  const cancelledTurn = agent.runTurn({
    prompt: [{ type: "text", text: "hang" }],
    cwd: dir,
    signal: controller.signal,
    handlers: recorder().handlers,
  });
  await new Promise((resolve) => setTimeout(resolve, 150));
  controller.abort();
  const cancelled = await cancelledTurn;
  assert.equal(cancelled.stopReason, "cancelled");
  assert.equal(agent.binding().lastTurnEndedAt, undefined);

  // 3. Succeeding turn sets lastTurnEndedAt >= lastPromptAt.
  const ok = await agent.runTurn({
    prompt: [{ type: "text", text: "hello" }],
    cwd: dir,
    signal: new AbortController().signal,
    handlers: recorder().handlers,
  });
  assert.equal(ok.stopReason, "end_turn");
  const afterSuccess = agent.binding();
  assert.equal(typeof afterSuccess.lastTurnEndedAt, "number");
  assert.ok(afterSuccess.lastTurnEndedAt! >= afterSuccess.lastPromptAt!);

  // 4. Subsequent failing turn clears and does not re-arm lastTurnEndedAt.
  await assert.rejects(
    agent.runTurn({
      prompt: [{ type: "text", text: "org-billing-403" }],
      cwd: dir,
      signal: new AbortController().signal,
      handlers: recorder().handlers,
    }),
  );
  assert.equal(agent.binding().lastTurnEndedAt, undefined);

  // 5. Refusal stopReason does not set lastTurnEndedAt.
  const refusalSession: NativeProtocolSession = {
    sessionId: "refusal-session",
    isAlive: true,
    prompt: async () => ({ stopReason: "refusal" }),
    close: async () => undefined,
  };
  const refusalAgent = new NativeExternalAgent({
    binding: { version: 1, agentId: "claude-code", title: "Claude Code", useWorktree: false },
    workspacePath: dir,
    driver: async () => refusalSession,
    resolveLaunch: async () => ({ command: "unused", args: [], env: {}, installHint: "" }),
    directoryExists: async () => true,
    clientVersion: "test",
  });
  t.after(() => refusalAgent.close());
  const refusalResult = await refusalAgent.runTurn({
    prompt: [{ type: "text", text: "hello" }],
    cwd: dir,
    signal: new AbortController().signal,
    handlers: recorder().handlers,
  });
  assert.equal(refusalResult.stopReason, "refusal");
  assert.equal(refusalAgent.binding().lastTurnEndedAt, undefined);
});

test("claude-stream-errors: pure classifiers distinguish billing/org/rate-limit from auth_required and compact refusals from success", () => {
  assert.equal(
    isClaudeApiErrorAssistantFrame({
      type: "assistant",
      is_api_error_message: true,
      error: "oauth_org_not_allowed",
      message: { model: "<synthetic>", content: [{ type: "text", text: ORG_BILLING_TEXT }] },
    }),
    true,
  );
  assert.equal(
    isClaudeApiErrorAssistantFrame({
      type: "assistant",
      message: { id: "m1", role: "assistant", content: [{ type: "text", text: "Normal reply" }] },
    }),
    false,
  );

  // Billing/org mentioning API key without error codes -> agent_error
  const pastDueTextOnly = classifyClaudeResultError({
    title: "Claude Code",
    message: {
      is_error: true,
      result: "Payment is past due for this account. Update billing or use an Anthropic API key instead.",
    },
  });
  assert.equal(pastDueTextOnly.code, "agent_error");

  // Rate limit -> agent_error
  const rateLimit = classifyClaudeResultError({
    title: "Claude Code",
    message: { is_error: true, error: "rate_limit", result: "Rate limit exceeded." },
  });
  assert.equal(rateLimit.code, "agent_error");

  // Genuine auth errors -> auth_required
  for (const message of [
    { is_error: true, result: "Invalid API key · Fix external API key" },
    { is_error: true, result: "API Error: 401 {\"error\":{\"type\":\"authentication_error\"}}" },
    { is_error: true, error: "authentication_failed", result: "Please log in." },
  ]) {
    const err = classifyClaudeResultError({ title: "Claude Code", message });
    assert.equal(err.code, "auth_required", `expected auth_required for ${JSON.stringify(message)}`);
  }

  // Compact refusals -> supported: false
  for (const refusal of [
    "Not enough messages to compact.",
    "Nothing to compact.",
    "Cannot compact right now.",
    "Failed to compact conversation: empty transcript.",
  ]) {
    const outcome = classifyClaudeCompactOutcome({
      title: "Claude Code",
      resultText: refusal,
      sawCompactBoundary: false,
    });
    assert.equal(outcome.supported, false, `expected refusal for ${refusal}`);
    assert.ok(outcome.message.includes(refusal));
  }
});

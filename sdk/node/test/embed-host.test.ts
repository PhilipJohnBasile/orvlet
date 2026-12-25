// Copyright 2026 The Orvlet contributors
// SPDX-License-Identifier: Apache-2.0
//
// Run with: pnpm exec tsx --test sdk/node/test/embed-host.test.ts (from the repository root; needs
// the built CLI bundle). OrvletEmbedHost (specs/embedded-chat-ui.md) against the real `orvlet acp`,
// a scripted model on 127.0.0.1 and an isolated HOME: streaming, attachments, host and embed
// approvals, refused self-granting, cancellation, stored identity and resume in a new agent process.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, before } from "node:test";
import {
  CLI_BUNDLE,
  cliBundleAvailable,
  createTestHome,
  startFakeModel,
  waitFor,
  type FakeModel,
  type TestHome,
} from "../../../tests/support/headlessServer.ts";
import {
  fileEmbedSessionStore,
  OrvletAcpClient,
  OrvletEmbedHost,
  type EmbedEvent,
  type EmbedResponse,
  type OrvletEmbedPolicy,
  type PermissionRequest,
} from "../src/index.ts";
import { answerMemoryExtraction, lastConversationRequest } from "./support/conversationModel.ts";

const skip = !cliBundleAvailable;
let model: FakeModel;
let home: TestHome;
let data: string;

before(async () => {
  if (skip) return;
  model = await startFakeModel([], { respond: answerMemoryExtraction });
  home = await createTestHome(model.port, "orvlet-embed-host-");
  data = await mkdtemp(join(tmpdir(), "orvlet-embed-data-"));
});

after(async () => {
  if (skip) return;
  await model?.close();
  await home?.cleanup();
  await rm(data, { recursive: true, force: true });
});

function policy(overrides: Partial<OrvletEmbedPolicy> = {}): OrvletEmbedPolicy {
  return {
    cwd: home.workspace,
    approvals: "host",
    attachments: { maxCount: 2, maxBytes: 4096 },
    sessions: "resume",
    cancel: true,
    showToolInput: true,
    ...overrides,
  };
}

interface Harness {
  host: OrvletEmbedHost;
  events: EmbedEvent[];
  rejected: Array<{ method: string; code: string }>;
  raw: PermissionRequest[];
  call(method: string, params?: Record<string, unknown>): Promise<EmbedResponse>;
  ok(method: string, params?: Record<string, unknown>): Promise<any>;
  refused(method: string, params: Record<string, unknown> | undefined, code: string): Promise<void>;
  turn(): Promise<EmbedEvent>;
}

async function harness(p: OrvletEmbedPolicy, hostApproval?: (request: PermissionRequest & { approvalId: string }) => Promise<string | null>): Promise<Harness> {
  const events: EmbedEvent[] = [];
  const rejected: Array<{ method: string; code: string }> = [];
  const raw: PermissionRequest[] = [];
  const host = new OrvletEmbedHost({
    policy: p,
    store: fileEmbedSessionStore(join(data, "sessions.json")),
    ...(hostApproval ? { hostApproval } : {}),
    onRejected: (rejection) => rejected.push(rejection),
  });
  // Record what the runtime offered, then let the embed host decide.
  host.attach(await OrvletAcpClient.start({
    command: [process.execPath, CLI_BUNDLE],
    env: home.env,
    cwd: home.workspace,
    approvalHandler: (request) => {
      raw.push(request);
      return host.approvalHandler(request);
    },
  }));
  host.subscribe((event) => events.push(event));
  let id = 1;
  const call = (method: string, params?: Record<string, unknown>) => host.handle({ id: id++, method, ...(params ? { params } : {}) });
  return {
    host,
    events,
    rejected,
    raw,
    call,
    ok: async (method, params) => {
      const response = await call(method, params);
      assert.equal(response.ok, true, `${method}: ${JSON.stringify(response)}`);
      return (response as { result: unknown }).result;
    },
    refused: async (method, params, code) => {
      const response = await call(method, params);
      assert.equal(response.ok, false, `${method} must be refused`);
      assert.equal((response as { error: { code: string } }).error.code, code, `${method}: ${JSON.stringify(response)}`);
    },
    turn: () => waitFor(() => events.findLast((event) => event.event === "turn_end"), 60_000, "turn end"),
  };
}

function updates(events: EmbedEvent[], kind: string, event = "update") {
  return events.filter((entry) => entry.event === event && entry.data.kind === kind).map((entry) => entry.data);
}

test("host approvals: streaming, attachments, refused self-granting, cancellation and stored identity", { skip, timeout: 240_000 }, async () => {
  const hostDecisions: Array<(optionId: string | null) => void> = [];
  const hostRequests: Array<PermissionRequest & { approvalId: string }> = [];
  const h = await harness(policy(), (request) => {
    hostRequests.push(request);
    return new Promise((resolve) => hostDecisions.push(resolve));
  });
  let sessionId: string;
  try {
    const hello = await h.ok("hello");
    assert.deepEqual(hello.capabilities, { approvals: "host", attachments: { maxCount: 2, maxBytes: 4096 }, sessions: "resume", cancel: true });

    // Nothing outside the declared methods, and no way to widen the session.
    for (const method of ["credentials.read", "permissions.grant", "session.setMode", "policy.update", "env.get"]) await h.refused(method, undefined, "undeclared");
    await h.refused("session.new", { permissionProfile: "full-access" }, "invalid_params");
    await h.refused("session.new", { cwd: "/" }, "invalid_params");
    await h.refused("prompt", { text: "hi" }, "no_session");
    assert.equal((await h.host.handle({ method: "hello" })).ok, false);

    sessionId = (await h.ok("session.new")).sessionId;
    assert.ok(h.events.some((event) => event.event === "session" && event.data.sessionId === sessionId && event.data.resumed === false));
    const storePath = join(data, "sessions.json");
    const stored = JSON.parse(await readFile(storePath, "utf8"));
    assert.deepEqual(stored.sessions.map((entry: any) => [entry.sessionId, entry.cwd, entry.workspaceIdentity]), [[sessionId, home.workspace, home.workspace]]);
    assert.equal((await stat(storePath)).mode & 0o777, 0o600);

    // Streaming with a text attachment that reaches the model as context.
    // Local OpenAI-compatible streams hold the first 256 characters back to detect bare </think>
    // tags (think-tag-reasoning.ts), so the answer is long enough to stream past that window.
    const intro = `Read your notes: pelican. ${Array.from({ length: 30 }, (_, n) => `item ${n * 7 + 3}`).join(", ")}. `;
    model.script.push({ text: [intro, "Second part. ", "Third part."], delayMs: 400 });
    await h.ok("prompt", { text: "What is the codeword?", attachments: [{ name: "notes.txt", mimeType: "text/plain", text: "codeword: pelican-1520" }] });
    await h.refused("prompt", { text: "again" }, "busy");
    assert.equal((await h.turn()).data.stopReason, "end_turn");
    const chunks = updates(h.events, "agent_message_chunk").map((entry) => entry.text);
    assert.equal(chunks.join(""), `${intro}Second part. Third part.`);
    assert.ok(chunks.length >= 2, `streamed in more than one update: ${JSON.stringify(chunks)}`);
    assert.match(JSON.stringify(lastConversationRequest(model.turnRequests)), /codeword: pelican-1520/u);

    // An image attachment reaches the runtime as an image (stored in its image cache). The scripted
    // model has no vision, so the runtime describes it to the model as an unreadable image. The
    // source line names the cached file and, for a stored image, its artifact address (row 1882).
    const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
    model.script.push({ text: ["An image."] });
    h.events.length = 0;
    await h.ok("prompt", { text: "Describe", attachments: [{ name: "dot.png", mimeType: "image/png", data: png }] });
    await h.turn();
    assert.match(JSON.stringify(lastConversationRequest(model.turnRequests)), /\[Image: source: [^\];]*image-cache[^\];]*\.png; artifact: orvlet-artifact:\/\/[^\]\s]+\]/u);

    // Attachment policy.
    await h.refused("prompt", { text: "x", attachments: [1, 2, 3].map((n) => ({ name: `${n}.txt`, mimeType: "text/plain", text: "x" })) }, "not_permitted");
    await h.refused("prompt", { text: "x", attachments: [{ name: "big.txt", mimeType: "text/plain", text: "x".repeat(5000) }] }, "not_permitted");
    await h.refused("prompt", { text: "x", attachments: [{ name: "../escape.txt", mimeType: "text/plain", text: "x" }] }, "invalid_params");
    await h.refused("prompt", { text: "x", attachments: [{ name: "a.svg", mimeType: "image/svg+xml", data: "PHN2Zy8+" }] }, "not_permitted");

    // A tool call: the host decides; the embed sees the request but cannot answer it.
    const allowed = join(home.workspace, "embed-host-allowed.txt");
    model.script.push({ toolCall: { id: "call_embed_host_ok", name: "Write", arguments: { file_path: allowed, content: "host approved\n" } } }, { text: ["Wrote it."] });
    h.events.length = 0;
    await h.ok("prompt", { text: "Write the file" });
    const approval = await waitFor(() => h.events.find((event) => event.event === "approval"), 60_000, "approval");
    assert.equal(approval.data.decidedBy, "host");
    assert.deepEqual(approval.data.options, []);
    assert.match(String(approval.data.input), /embed-host-allowed\.txt/u);
    await h.refused("approval.answer", { approvalId: String(approval.data.approvalId), optionId: "allow_once" }, "not_permitted");
    const offered = hostRequests.at(-1)!;
    assert.equal(offered.approvalId, approval.data.approvalId);
    hostDecisions.at(-1)!(offered.options.find((option) => option.kind === "allow_once")!.optionId);
    assert.equal((await h.turn()).data.stopReason, "end_turn");
    assert.equal(await readFile(allowed, "utf8"), "host approved\n");
    const tool = updates(h.events, "tool_call_update").findLast((entry) => entry.status === "completed");
    assert.ok(tool, JSON.stringify(h.events));
    assert.match(String(tool.output), /host approved/u);
    assert.ok(h.events.some((event) => event.event === "approval_resolved" && event.data.outcome === "selected" && event.data.optionKind === "allow_once"));

    // Cancel while the host has not decided: the approval is withdrawn and nothing is written.
    const cancelled = join(home.workspace, "embed-host-cancelled.txt");
    model.script.push({ toolCall: { id: "call_embed_host_cancel", name: "Write", arguments: { file_path: cancelled, content: "no\n" } } });
    h.events.length = 0;
    await h.ok("prompt", { text: "Write another file" });
    const pending = await waitFor(() => h.events.find((event) => event.event === "approval"), 60_000, "approval");
    await h.ok("cancel");
    assert.equal((await h.turn()).data.stopReason, "cancelled");
    await waitFor(() => h.events.find((event) => event.event === "approval_resolved" && event.data.approvalId === pending.data.approvalId && event.data.outcome === "withdrawn"), 10_000, "withdrawn");
    hostDecisions.at(-1)!(hostRequests.at(-1)!.options.find((option) => option.kind === "allow_once")!.optionId);
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(existsSync(cancelled), false);
    await h.refused("cancel", undefined, "no_session");

    // Refusals are logged without their params.
    assert.ok(h.rejected.length >= 10);
    assert.ok(!JSON.stringify(h.rejected).includes("escape.txt"));
  } finally {
    await h.host.close();
  }

  // A new agent process: the stored identity is listed and resumed with its transcript.
  const other = await harness(policy());
  try {
    // A record with the same folder but another identity is neither listed nor resumable.
    await fileEmbedSessionStore(join(data, "sessions.json")).put({
      sessionId: "remote-session-1",
      cwd: home.workspace,
      workspaceIdentity: "remote:ssh:example:22:me:/project",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
    const listed = (await other.ok("session.list")).sessions.map((entry: { sessionId: string }) => entry.sessionId);
    assert.deepEqual(listed, [sessionId!]);
    await other.refused("session.resume", { sessionId: "remote-session-1" }, "not_found");
    await other.refused("session.resume", { sessionId: "not-a-session" }, "not_found");
    await other.ok("session.resume", { sessionId: sessionId! });
    assert.ok(other.events.some((event) => event.event === "session" && event.data.resumed === true));
    const history = other.events.filter((event) => event.event === "history");
    assert.ok(history.some((event) => event.data.kind === "user_message_chunk" && String(event.data.text).includes("What is the codeword?")), JSON.stringify(history));
    assert.ok(history.some((event) => event.data.kind === "agent_message_chunk" && String(event.data.text).includes("pelican")));
    assert.ok(history.some((event) => event.data.kind === "tool_call" && event.data.status === "completed"));
    model.script.push({ text: ["Still here."] });
    await other.ok("prompt", { text: "Continue" });
    assert.equal((await other.turn()).data.stopReason, "end_turn");
    assert.match(JSON.stringify(lastConversationRequest(model.turnRequests)), /What is the codeword\?/u);
    assert.equal(other.host.currentSessionId, sessionId!);
  } finally {
    await other.host.close();
  }
});

test("embed approvals: only one-time options reach the embed and forged answers are refused", { skip, timeout: 180_000 }, async () => {
  const h = await harness(policy({ approvals: "embed", sessions: "single", attachments: false, cancel: false }));
  try {
    await h.refused("session.list", undefined, "not_permitted");
    await h.ok("session.new");
    await h.refused("prompt", { text: "x", attachments: [{ name: "a.txt", mimeType: "text/plain", text: "x" }] }, "not_permitted");
    const target = join(home.workspace, "embed-approved.txt");
    model.script.push({ toolCall: { id: "call_embed_ok", name: "Write", arguments: { file_path: target, content: "embed approved\n" } } }, { text: ["Done."] });
    await h.ok("prompt", { text: "Write it" });
    const approval = await waitFor(() => h.events.find((event) => event.event === "approval"), 60_000, "approval");
    const options = approval.data.options as Array<{ optionId: string; kind: string }>;
    assert.deepEqual(options.map((option) => option.kind).sort(), ["allow_once", "reject_once"]);
    const persistent = h.raw.at(-1)!.options.filter((option) => option.kind === "allow_always");
    assert.ok(persistent.length > 0, "the runtime offered lasting options to the host");
    for (const option of persistent) {
      await h.refused("approval.answer", { approvalId: String(approval.data.approvalId), optionId: option.optionId }, "not_permitted");
    }
    await h.refused("approval.answer", { approvalId: "forged-approval", optionId: options[0]!.optionId }, "not_pending");
    await h.refused("cancel", undefined, "not_permitted");
    await h.ok("approval.answer", { approvalId: String(approval.data.approvalId), optionId: options.find((option) => option.kind === "allow_once")!.optionId });
    await h.turn();
    assert.equal(await readFile(target, "utf8"), "embed approved\n");
    await h.refused("approval.answer", { approvalId: String(approval.data.approvalId), optionId: options[0]!.optionId }, "not_pending");
  } finally {
    await h.host.close();
  }
});

test("deny approvals: every request is denied", { skip, timeout: 120_000 }, async () => {
  const h = await harness(policy({ approvals: "deny" }));
  try {
    await h.ok("session.new");
    const target = join(home.workspace, "embed-denied.txt");
    model.script.push({ toolCall: { id: "call_embed_deny", name: "Write", arguments: { file_path: target, content: "no\n" } } }, { text: ["Denied."] });
    await h.ok("prompt", { text: "Write it" });
    await h.turn();
    assert.equal(existsSync(target), false);
    assert.ok(h.events.some((event) => event.event === "approval_resolved" && event.data.outcome === "denied"));
  } finally {
    await h.host.close();
  }
});

test("the session store never overwrites a file it cannot read", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-embed-store-"));
  try {
    const path = join(dir, "sessions.json");
    await writeFile(path, "{ not json");
    const store = fileEmbedSessionStore(path);
    await assert.rejects(store.list(), /cannot be read/u);
    await assert.rejects(store.put({ sessionId: "s", cwd: "/x", workspaceIdentity: "/x", createdAt: "t", updatedAt: "t" }), /cannot be read/u);
    assert.equal(await readFile(path, "utf8"), "{ not json");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

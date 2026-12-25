// Copyright 2026 The Orvlet contributors
// SPDX-License-Identifier: Apache-2.0
//
// Run with: pnpm exec tsx --test sdk/node/test/embed-resume-transaction.test.ts
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import test from "node:test";
import type { PromptContent, PromptResult, SessionUpdate } from "../src/acp-client.js";
import { startOrvletChat } from "../src/browser/chat-ui.js";
import { OrvletEmbedHost, type EmbedAgentClient } from "../src/embed-host.js";
import type { EmbedEvent } from "../src/embed-protocol.js";
import { memoryEmbedSessionStore } from "../src/embed-session-store.js";

const REPO_ROOT = resolve(import.meta.dirname, "..", "..", "..");
const requireUi = createRequire(resolve(REPO_ROOT, "packages/ui/package.json"));
const { JSDOM } = requireUi("jsdom") as { JSDOM: typeof import("jsdom").JSDOM };

interface ScriptedAgentOptions {
  loadBehavior: (sessionId: string, onUpdate?: (update: SessionUpdate) => void) => Promise<void>;
}

function createScriptedAgent(options: ScriptedAgentOptions) {
  let nextSession = 1;
  const prompted: Array<{ sessionId: string; text: string }> = [];

  const client: EmbedAgentClient = {
    async newSession() {
      const id = nextSession === 1 ? "session-A" : `session-${nextSession}`;
      nextSession += 1;
      return { sessionId: id };
    },
    async loadSession(sessionId, _cwd, onUpdate) {
      await options.loadBehavior(sessionId, onUpdate);
    },
    async prompt(sessionId, input: readonly PromptContent[], onUpdate): Promise<PromptResult> {
      const text = input
        .map((block) => (block.type === "text" ? block.text : ""))
        .filter(Boolean)
        .join("\n");
      prompted.push({ sessionId, text });
      onUpdate?.({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: `Reply from ${sessionId}: ${text}` },
      });
      return { stopReason: "end_turn" };
    },
    cancel() {},
  };

  return { client, prompted };
}

class InMemoryMessagePort {
  onmessage: ((event: { data: unknown }) => void) | null = null;
  peer!: InMemoryMessagePort;
  private started = false;
  private queue: unknown[] = [];

  start(): void {
    this.started = true;
    const queued = this.queue.splice(0);
    for (const data of queued) {
      this.onmessage?.({ data });
    }
  }

  postMessage(data: unknown): void {
    const target = this.peer;
    queueMicrotask(() => {
      if (target.started && target.onmessage) {
        target.onmessage({ data });
      } else {
        target.queue.push(data);
      }
    });
  }

  close(): void {
    this.onmessage = null;
  }
}

function createPortPair(): [InMemoryMessagePort, InMemoryMessagePort] {
  const port1 = new InMemoryMessagePort();
  const port2 = new InMemoryMessagePort();
  port1.peer = port2;
  port2.peer = port1;
  return [port1, port2];
}

async function flushMicrotasks(rounds = 10): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

async function waitUntil(check: () => boolean, label: string): Promise<void> {
  const deadline = Date.now() + 2000;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`Timed out waiting for: ${label}`);
}

test("ASTRA-04 (Host): failed resume after replay updates keeps session A active and emits zero events", async () => {
  let shouldFailB = true;
  const agent = createScriptedAgent({
    loadBehavior: async (sessionId, onUpdate) => {
      onUpdate?.({
        sessionUpdate: "user_message_chunk",
        content: { type: "text", text: `Stored question in ${sessionId}` },
      });
      onUpdate?.({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: `Stored answer in ${sessionId}` },
      });
      if (sessionId === "session-B" && shouldFailB) {
        throw new Error("corrupted transcript tail");
      }
    },
  });

  const store = memoryEmbedSessionStore();
  const now = new Date().toISOString();
  await store.put({
    sessionId: "session-B",
    cwd: "/tmp/embed-workspace",
    workspaceIdentity: "/tmp/embed-workspace",
    createdAt: now,
    updatedAt: now,
    title: "Session B",
  });

  const host = new OrvletEmbedHost({
    policy: {
      cwd: "/tmp/embed-workspace",
      approvals: "deny",
      attachments: false,
      sessions: "resume",
      cancel: true,
      showToolInput: true,
    },
    store,
  });
  host.attach(agent.client);

  const events: EmbedEvent[] = [];
  host.subscribe((event) => events.push(event));

  const created = await host.handle({ id: 1, method: "session.new" });
  assert.equal(created.ok, true);
  assert.equal(host.currentSessionId, "session-A");

  events.length = 0;
  const failedResume = await host.handle({
    id: 2,
    method: "session.resume",
    params: { sessionId: "session-B" },
  });
  assert.equal(failedResume.ok, false);
  assert.equal(host.currentSessionId, "session-A");
  assert.deepEqual(
    events,
    [],
    "failed resume must not emit session or history events before loadSession resolves",
  );

  // Next prompt still routes to session A.
  const promptA = await host.handle({
    id: 3,
    method: "prompt",
    params: { text: "Stay on A" },
  });
  assert.equal(promptA.ok, true);
  await waitUntil(() => events.some((event) => event.event === "turn_end"), "turn_end on A");
  assert.deepEqual(agent.prompted, [{ sessionId: "session-A", text: "Stay on A" }]);

  // Successful resume A -> B emits session + staged history in order and routes next prompt to B.
  shouldFailB = false;
  events.length = 0;
  const okResume = await host.handle({
    id: 4,
    method: "session.resume",
    params: { sessionId: "session-B" },
  });
  assert.equal(okResume.ok, true);
  assert.equal(host.currentSessionId, "session-B");
  assert.deepEqual(
    events.map((event) => [event.event, event.data]),
    [
      ["session", { sessionId: "session-B", resumed: true }],
      ["history", { kind: "user_message_chunk", text: "Stored question in session-B" }],
      ["history", { kind: "agent_message_chunk", text: "Stored answer in session-B" }],
    ],
  );

  const promptB = await host.handle({
    id: 5,
    method: "prompt",
    params: { text: "Continue on B" },
  });
  assert.equal(promptB.ok, true);
  await waitUntil(() => events.some((event) => event.event === "turn_end"), "turn_end on B");
  assert.deepEqual(agent.prompted, [
    { sessionId: "session-A", text: "Stay on A" },
    { sessionId: "session-B", text: "Continue on B" },
  ]);
});

test("ASTRA-04 (Host + chat-ui frame): failed A -> B resume preserves frame transcript/ID and routes next prompt to A, then succeeds on retry", async () => {
  const dom = new JSDOM("<!doctype html><html><body><main></main></body></html>", {
    url: "https://embed.example.test/",
  });
  const previousWindow = globalThis.window;
  const previousDocument = globalThis.document;
  (globalThis as unknown as { window: unknown }).window = dom.window;
  (globalThis as unknown as { document: unknown }).document = dom.window.document;

  try {
    let failB = true;
    let releaseLoadB: (() => void) | undefined;
    const loadBEntered = new Promise<void>((resolve) => {
      releaseLoadB = undefined;
      void resolve;
    });
    let onLoadBStart: (() => void) | undefined;

    const agent = createScriptedAgent({
      loadBehavior: async (sessionId, onUpdate) => {
        onUpdate?.({
          sessionUpdate: "user_message_chunk",
          content: { type: "text", text: "Hello from stored B" },
        });
        onUpdate?.({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Answer from stored B" },
        });
        if (sessionId === "session-B" && failB) {
          onLoadBStart?.();
          await new Promise<void>((resolve) => {
            releaseLoadB = resolve;
          });
          throw new Error("session B failed mid-replay");
        }
      },
    });
    void loadBEntered;

    const store = memoryEmbedSessionStore();
    const now = new Date().toISOString();
    await store.put({
      sessionId: "session-B",
      cwd: "/tmp/embed-workspace",
      workspaceIdentity: "/tmp/embed-workspace",
      createdAt: now,
      updatedAt: now,
      title: "Session B",
    });

    const host = new OrvletEmbedHost({
      policy: {
        cwd: "/tmp/embed-workspace",
        approvals: "deny",
        attachments: false,
        sessions: "resume",
        cancel: true,
        showToolInput: true,
      },
      store,
    });
    host.attach(agent.client);

    const root = dom.window.document.querySelector("main") as HTMLElement;
    startOrvletChat(root);

    const [hostPort, framePort] = createPortPair();
    host.subscribe((event) => {
      hostPort.postMessage({ type: "event", event: event.event, data: event.data });
    });
    hostPort.onmessage = (incoming) => {
      void host.handle(incoming.data).then((response) => {
        hostPort.postMessage({ type: "response", ...response });
      });
    };
    hostPort.start();

    // Handshake: deliver port from parent window.
    const messageEvent = new dom.window.MessageEvent("message", {
      data: { type: "orvlet-embed-port", protocol: 1 },
      source: dom.window.parent,
      ports: [framePort as unknown as MessagePort],
    });
    dom.window.dispatchEvent(messageEvent);

    await waitUntil(() => root.dataset.ready === "true", "chat UI ready");

    const textarea = root.querySelector("textarea") as HTMLTextAreaElement;
    const sendButton = Array.from(root.querySelectorAll("button")).find(
      (btn) => btn.textContent === "Send",
    ) as HTMLButtonElement;
    const openButton = Array.from(root.querySelectorAll("button")).find(
      (btn) => btn.textContent === "Open",
    ) as HTMLButtonElement;
    const picker = root.querySelector("select") as HTMLSelectElement;

    // Start session A by sending first prompt.
    textarea.value = "First message on A";
    sendButton.click();
    await waitUntil(
      () =>
        root.dataset.sessionId === "session-A" &&
        Array.from(root.querySelectorAll(".msg.assistant")).some((node) =>
          node.textContent?.includes("Reply from session-A: First message on A"),
        ),
      "session A turn completes",
    );

    // Trigger A -> B resume that pauses mid-replay, then fails.
    let loadBStarted = false;
    onLoadBStart = () => {
      loadBStarted = true;
    };
    picker.value = "session-B";
    openButton.click();
    await waitUntil(() => loadBStarted, "loadSession(B) started");

    // Controls are disabled while switching, and session A stays visible.
    assert.equal(textarea.disabled, true, "composer input must be disabled during session switch");
    assert.equal(sendButton.disabled, true, "send button must be disabled during session switch");
    assert.equal(openButton.disabled, true, "open button must be disabled during session switch");
    assert.equal(root.dataset.sessionId, "session-A");

    releaseLoadB!();
    await waitUntil(() => !openButton.disabled, "failed resume settled");
    await flushMicrotasks();

    // Frame transcript & active session ID stay on session A.
    assert.equal(host.currentSessionId, "session-A");
    assert.equal(root.dataset.sessionId, "session-A");
    const visibleMessages = Array.from(root.querySelectorAll(".msg")).map((el) => el.textContent);
    assert.deepEqual(visibleMessages, [
      "First message on A",
      "Reply from session-A: First message on A",
    ]);
    assert.ok(
      !root.textContent?.includes("Hello from stored B"),
      "failed replay events from session B must not leak into session A transcript",
    );

    // Next user prompt delivers to session A.
    textarea.value = "Second message on A";
    sendButton.click();
    await waitUntil(
      () =>
        Array.from(root.querySelectorAll(".msg.assistant")).some((node) =>
          node.textContent?.includes("Reply from session-A: Second message on A"),
        ),
      "second session A turn completes",
    );
    assert.deepEqual(agent.prompted, [
      { sessionId: "session-A", text: "First message on A" },
      { sessionId: "session-A", text: "Second message on A" },
    ]);

    // Now succeed on A -> B resume and verify replayed history + routing to B.
    failB = false;
    picker.value = "session-B";
    openButton.click();
    await waitUntil(
      () =>
        root.dataset.sessionId === "session-B" &&
        Array.from(root.querySelectorAll(".msg.assistant")).some((node) =>
          node.textContent?.includes("Answer from stored B"),
        ),
      "successful resume to session B",
    );

    const resumedMessages = Array.from(root.querySelectorAll(".msg")).map((el) => el.textContent);
    assert.deepEqual(resumedMessages, ["Hello from stored B", "Answer from stored B"]);
    assert.equal(host.currentSessionId, "session-B");

    textarea.value = "First new prompt on B";
    sendButton.click();
    await waitUntil(
      () =>
        Array.from(root.querySelectorAll(".msg.assistant")).some((node) =>
          node.textContent?.includes("Reply from session-B: First new prompt on B"),
        ),
      "prompt delivered to session B",
    );
    assert.deepEqual(agent.prompted.at(-1), {
      sessionId: "session-B",
      text: "First new prompt on B",
    });
  } finally {
    (globalThis as unknown as { window: unknown }).window = previousWindow;
    (globalThis as unknown as { document: unknown }).document = previousDocument;
    dom.window.close();
  }
});

test("ASTRA-04 (chat-ui frame defense): frame discards premature session/history events if host fails resume", async () => {
  const dom = new JSDOM("<!doctype html><html><body><main></main></body></html>", {
    url: "https://embed.example.test/",
  });
  const previousWindow = globalThis.window;
  const previousDocument = globalThis.document;
  (globalThis as unknown as { window: unknown }).window = dom.window;
  (globalThis as unknown as { document: unknown }).document = dom.window.document;

  try {
    const root = dom.window.document.querySelector("main") as HTMLElement;
    startOrvletChat(root);

    const [hostPort, framePort] = createPortPair();
    let hostSession = "session-A";
    const promptsReceived: Array<{ sessionId: string; text: string }> = [];

    hostPort.onmessage = (incoming) => {
      const msg = incoming.data as { id: number; method: string; params?: Record<string, unknown> };
      if (msg.method === "hello") {
        hostPort.postMessage({
          type: "response",
          id: msg.id,
          ok: true,
          result: {
            protocol: 1,
            capabilities: { approvals: "deny", attachments: false, sessions: "resume", cancel: false },
            sessionId: hostSession,
            running: false,
          },
        });
      } else if (msg.method === "session.list") {
        hostPort.postMessage({
          type: "response",
          id: msg.id,
          ok: true,
          result: { sessions: [{ sessionId: "session-A" }, { sessionId: "session-B" }] },
        });
      } else if (msg.method === "session.resume") {
        // Simulate a buggy/legacy host that emits resumed + history BEFORE rejecting!
        hostPort.postMessage({
          type: "event",
          event: "session",
          data: { sessionId: "session-B", resumed: true },
        });
        hostPort.postMessage({
          type: "event",
          event: "history",
          data: { kind: "user_message_chunk", text: "Premature leaked B text" },
        });
        hostPort.postMessage({
          type: "response",
          id: msg.id,
          ok: false,
          error: { code: "failed", message: "Resume aborted." },
        });
      } else if (msg.method === "prompt") {
        promptsReceived.push({ sessionId: hostSession, text: String(msg.params?.text ?? "") });
        hostPort.postMessage({ type: "response", id: msg.id, ok: true, result: { accepted: true } });
        hostPort.postMessage({ type: "event", event: "turn_end", data: { stopReason: "end_turn" } });
      }
    };
    hostPort.start();

    dom.window.dispatchEvent(
      new dom.window.MessageEvent("message", {
        data: { type: "orvlet-embed-port", protocol: 1 },
        source: dom.window.parent,
        ports: [framePort as unknown as MessagePort],
      }),
    );

    await waitUntil(() => root.dataset.ready === "true", "chat UI ready");
    // Seed a visible message on session A.
    hostPort.postMessage({
      type: "event",
      event: "update",
      data: { kind: "agent_message_chunk", text: "Session A visible reply" },
    });
    await waitUntil(() => root.textContent?.includes("Session A visible reply") ?? false, "A reply rendered");

    const picker = root.querySelector("select") as HTMLSelectElement;
    const openButton = Array.from(root.querySelectorAll("button")).find(
      (btn) => btn.textContent === "Open",
    ) as HTMLButtonElement;
    picker.value = "session-B";
    openButton.click();

    await waitUntil(() => root.textContent?.includes("Resume aborted.") ?? false, "failure notice rendered");
    await flushMicrotasks();

    assert.equal(root.dataset.sessionId, "session-A");
    assert.ok(root.textContent?.includes("Session A visible reply"));
    assert.ok(!root.textContent?.includes("Premature leaked B text"));

    const textarea = root.querySelector("textarea") as HTMLTextAreaElement;
    const sendButton = Array.from(root.querySelectorAll("button")).find(
      (btn) => btn.textContent === "Send",
    ) as HTMLButtonElement;
    textarea.value = "Prompt after aborted switch";
    sendButton.click();
    await waitUntil(() => promptsReceived.length === 1, "prompt received");
    assert.deepEqual(promptsReceived, [
      { sessionId: "session-A", text: "Prompt after aborted switch" },
    ]);
  } finally {
    (globalThis as unknown as { window: unknown }).window = previousWindow;
    (globalThis as unknown as { document: unknown }).document = previousDocument;
    dom.window.close();
  }
});

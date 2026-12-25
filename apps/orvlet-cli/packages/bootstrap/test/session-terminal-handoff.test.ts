// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/session-terminal-handoff.test.ts
// specs/terminal-handoff.md: `session/terminalHandoff` in a real protocol agent with a scripted
// model. A grant refuses busy tasks, drops the task from memory and blocks every desktop command and
// load; release answers stale / stillRunning / released; after the handback the task works again.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { access } from "node:fs/promises";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import test, { after, before } from "node:test";
import { SESSION_DRIVEN_FROM_TERMINAL_REASON } from "@orvlet/shared/terminal-handoff";
import { claimSessionDriverLeaseForLoad } from "../src/app/session-driver-lease.ts";
import { runOrvletProtocolAgent } from "../src/orvlet-protocol-entrypoint.ts";
import { createAcpHome, startFakeModel, type AcpHome, type FakeModel } from "./acp-harness.ts";

type Message = Record<string, unknown> & { id?: number | string; method?: string; error?: { message?: string } };

class FakeHost {
  readonly input = new PassThrough();
  readonly output = new PassThrough();
  readonly clientId = randomUUID();
  private buffer = "";
  private nextId = 1;
  private readonly waiting = new Map<number | string, (message: Message) => void>();

  constructor() {
    this.output.on("data", (chunk: Buffer) => {
      this.buffer += chunk.toString("utf8");
      let index: number;
      while ((index = this.buffer.indexOf("\n")) >= 0) {
        const line = this.buffer.slice(0, index);
        this.buffer = this.buffer.slice(index + 1);
        if (line.trim()) this.receive(JSON.parse(line) as Message);
      }
    });
  }

  private receive(message: Message): void {
    if (typeof message.method === "string") {
      if (message.id !== undefined) {
        const result =
          message.method === "session/requestRuntimePreferences" ? { nativeSearchEnhancementsEnabled: false } : {};
        this.input.write(`${JSON.stringify({ id: message.id, result })}\n`);
      }
      return;
    }
    if (message.id === undefined || message.id === null) return;
    this.waiting.get(message.id)?.(message);
    this.waiting.delete(message.id);
  }

  call(method: string, params?: unknown, timeoutMs = 20_000): Promise<Message> {
    const id = this.nextId++;
    const response = new Promise<Message>((done, fail) => {
      const timer = setTimeout(() => fail(new Error(`${method} got no response`)), timeoutMs);
      this.waiting.set(id, (message) => {
        clearTimeout(timer);
        done(message);
      });
    });
    this.input.write(`${JSON.stringify({ id, method, ...(params === undefined ? {} : { params }) })}\n`);
    return response;
  }

  async command(type: string, sessionId: string | null, payload: Record<string, unknown>) {
    const response = await this.call("v4/command", {
      commandId: randomUUID(),
      clientId: this.clientId,
      sessionId,
      type,
      payload,
      issuedAt: Date.now(),
    });
    assert.equal(response.error, undefined, JSON.stringify(response.error));
    return response.result as { status: string; reasonCode?: string; result?: unknown };
  }

  async waitForAssistantText(sessionId: string, text: string): Promise<void> {
    const started = Date.now();
    while (Date.now() - started < 30_000) {
      const response = await this.call("session/messages", { sessionId });
      const messages = (response.result as { messages?: Array<{ info: { role: string }; parts: Array<{ type: string; text?: string }> }> })
        ?.messages;
      if (
        messages?.some(
          (message) => message.info.role === "assistant" && message.parts.some((part) => part.type === "text" && part.text?.includes(text)),
        )
      ) {
        return;
      }
      await new Promise((done) => setTimeout(done, 100));
    }
    throw new Error(`no assistant reply containing ${text}`);
  }
}

let model: FakeModel;
let home: AcpHome;

before(async () => {
  model = await startFakeModel([{ text: ["First reply."] }, { text: ["Second reply."] }, { stall: true }]);
  home = await createAcpHome(model.port);
});

after(async () => {
  await model.close();
  for (let attempt = 0; ; attempt += 1) {
    try {
      await home.cleanup();
      return;
    } catch (error) {
      if (attempt >= 20) throw error;
      await new Promise((done) => setTimeout(done, 100));
    }
  }
});

async function exists(path: string): Promise<boolean> {
  return access(path).then(
    () => true,
    () => false,
  );
}

test("grant, refusals while the terminal drives, release and handback", { timeout: 120_000 }, async () => {
  const host = new FakeHost();
  const agent = runOrvletProtocolAgent({
    cwd: home.workspace,
    env: home.env,
    input: host.input,
    output: host.output,
    presentationSurface: "desktop",
    version: "test",
  });
  try {
    await runScenario(host);
  } finally {
    host.input.end();
    await agent.catch(() => undefined);
  }
});

async function runScenario(host: FakeHost): Promise<void> {
  const leaseDir = join(home.home, ".orvlet", "session-drivers");
  const created = await host.command("createSession", null, { workspaceId: home.workspace, config: { mode: "yolo" } });
  const sessionId = (created.result as { sessionId: string }).sessionId;
  await host.command("sendText", sessionId, { text: "Say something" });
  await host.waitForAssistantText(sessionId, "First reply.");

  // Grant: the runtime writes the lease and drops the task from memory.
  const granted = await host.call("session/terminalHandoff", { op: "grant", sessionId });
  assert.equal(granted.error, undefined, JSON.stringify(granted.error));
  const { token } = granted.result as { token: string };
  assert.match(token, /^[A-Za-z0-9_-]{43}$/u);
  assert.ok(await exists(join(leaseDir, `${sessionId}.json`)));

  // One driver: a second grant is refused.
  const again = await host.call("session/terminalHandoff", { op: "grant", sessionId });
  assert.match(String(again.error?.message), /already open in a terminal/u);

  // Desktop commands fail after admission and never reach the model.
  const requestsBefore = model.turnRequests.length;
  // The task is no longer loaded in this runtime, so admission refuses it; a runtime that still had
  // it loaded (another window) fails it in the executor with the handoff reason.
  const REFUSALS = new Set([SESSION_DRIVEN_FROM_TERMINAL_REASON, "proto.sessionNotFound"]);
  const refused = await host.command("sendText", sessionId, { text: "From the desktop" });
  assert.ok(refused.status === "failed" || refused.status === "rejected", JSON.stringify(refused));
  assert.ok(REFUSALS.has(String(refused.reasonCode)), JSON.stringify(refused));
  const refusedStop = await host.command("stop", sessionId, {});
  assert.ok(REFUSALS.has(String(refusedStop.reasonCode)), JSON.stringify(refusedStop));
  // Loading the task (cold resume) is refused too.
  const resumed = await host.call("session/resume", { sessionId, workspace: { workspacePath: home.workspace, workspaceKey: home.workspace } });
  assert.match(String(resumed.error?.message), /driven from the terminal/u);
  assert.equal(model.turnRequests.length, requestsBefore);

  // A terminal program claims the lease with the token (a live stand-in process).
  const tui = spawn("/bin/sleep", ["30"], { stdio: "ignore" });
  assert.ok(tui.pid);
  const claim = await claimSessionDriverLeaseForLoad({ storeDirectory: join(home.home, ".orvlet"), pid: tui.pid! }, sessionId, token);
  assert.ok(claim);

  // Stale token: a no-op. Live claimant: still running.
  const stale = await host.call("session/terminalHandoff", { op: "release", sessionId, token: randomBytes(32).toString("base64url") });
  assert.deepEqual(stale.result, { status: "stale" });
  const running = await host.call("session/terminalHandoff", { op: "release", sessionId, token });
  assert.deepEqual(running.result, { status: "stillRunning" });

  // The terminal program exits: the release goes through and the lease file is gone.
  const exited = new Promise((done) => tui.once("exit", done));
  tui.kill("SIGKILL");
  await exited;
  const released = await host.call("session/terminalHandoff", { op: "release", sessionId, token });
  assert.deepEqual(released.result, { status: "released" });
  assert.equal(await exists(join(leaseDir, `${sessionId}.json`)), false);

  // Handback: the desktop loads the task again from storage and drives it.
  const reloaded = await host.call("session/resume", {
    sessionId,
    workspace: { workspacePath: home.workspace, workspaceKey: home.workspace },
  });
  assert.equal(reloaded.error, undefined, JSON.stringify(reloaded.error));
  const accepted = await host.command("sendText", sessionId, { text: "Back on the desktop" });
  assert.notEqual(accepted.status, "failed");
  await host.waitForAssistantText(sessionId, "Second reply.");

  // Busy: a running turn refuses the grant and leaves no lease behind.
  await host.command("sendText", sessionId, { text: "Keep working" });
  const started = Date.now();
  while (model.turnRequests.length < requestsBefore + 2 && Date.now() - started < 20_000) {
    await new Promise((done) => setTimeout(done, 50));
  }
  const busy = await host.call("session/terminalHandoff", { op: "grant", sessionId });
  assert.match(String(busy.error?.message), /still working/u);
  assert.equal(await exists(join(leaseDir, `${sessionId}.json`)), false);
  await host.command("stop", sessionId, {});
}

// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/v4-interrupted-files.test.ts
// Interrupted turns: working-tree snapshots, Restore files and command output
// (specs/interrupted-turns.md). The real agent runs over stdio against a scripted OpenAI-compatible
// model on 127.0.0.1 in a real Git repository. It is SIGKILLed while a Bash call has changed a
// tracked file, created a file and printed output; the reopened task shows the changed files and the
// output tail; Restore files puts the files back without touching the index, HEAD or refs; Undo
// restore brings the crash state back.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import test, { after, before } from "node:test";
import { runOrvletProtocolAgent } from "../src/orvlet-protocol-entrypoint.ts";
import { createAcpHome, type AcpHome } from "./acp-harness.ts";

type Step =
  | { kind: "hang" }
  | { kind: "slow" }
  | { kind: "text"; text: string }
  | { kind: "toolCall"; id: string; name: string; arguments: Record<string, unknown>; delayMs?: number };

interface Model {
  port: number;
  script: Step[];
  turnBodies: Array<Record<string, unknown>>;
  close(): Promise<void>;
}

async function startModel(): Promise<Model> {
  const model: Model = {
    port: 0,
    script: [],
    turnBodies: [],
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((done) => server.close(() => done()));
    },
  };
  const base = { id: "fixture", created: 1, model: "fixture-model", object: "chat.completion.chunk" };
  const server: Server = createServer((request, response) => {
    void handle(request, response).catch(() => response.destroy());
  });
  async function handle(request: IncomingMessage, response: ServerResponse) {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as Record<string, unknown>;
    const offersTools = Array.isArray(body.tools) && body.tools.length > 0;
    const step: Step = offersTools ? (model.script.shift() ?? { kind: "text", text: "Done." }) : { kind: "text", text: "Fixture title" };
    if (offersTools) model.turnBodies.push(body);
    const closed = new Promise<void>((done) => request.socket.once("close", () => done()));
    if (!body.stream) {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(
        JSON.stringify({
          ...base,
          object: "chat.completion",
          choices: [{ index: 0, message: { role: "assistant", content: step.kind === "text" ? step.text : "Fixture" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        }),
      );
      return;
    }
    if (step.kind === "hang") {
      await closed;
      return;
    }
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.flushHeaders();
    const send = (delta: Record<string, unknown>, finish: string | null = null) =>
      response.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`);
    if (step.kind === "slow") {
      let open = true;
      void closed.then(() => (open = false));
      for (let index = 0; open && index < 10_000; index += 1) {
        send(index === 0 ? { role: "assistant", content: "Line 0.\n" } : { content: `Line ${index}.\n` });
        await new Promise((done) => setTimeout(done, 200));
      }
      if (open) {
        send({}, "stop");
        response.end("data: [DONE]\n\n");
      }
      return;
    }
    if (step.kind === "toolCall" && step.delayMs) await new Promise((done) => setTimeout(done, step.delayMs));
    if (step.kind === "text") {
      send({ role: "assistant", content: step.text });
      send({}, "stop");
    } else {
      send({
        role: "assistant",
        tool_calls: [{ index: 0, id: step.id, type: "function", function: { name: step.name, arguments: JSON.stringify(step.arguments) } }],
      });
      send({}, "tool_calls");
    }
    response.write(`data: ${JSON.stringify({ ...base, choices: [], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } })}\n\n`);
    response.end("data: [DONE]\n\n");
  }
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no port");
  model.port = address.port;
  return model;
}

type Message = Record<string, unknown> & { id?: number | string; method?: string };

class FakeHost {
  readonly input = new PassThrough();
  readonly output = new PassThrough();
  readonly frames: Array<Record<string, unknown>> = [];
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
    if (message.method === "v4/conversation/frame") {
      this.frames.push(message.params as Record<string, unknown>);
      return;
    }
    if (typeof message.method === "string" && message.id !== undefined) {
      const result =
        message.method === "session/requestRuntimePreferences" ? { nativeSearchEnhancementsEnabled: false } : {};
      this.input.write(`${JSON.stringify({ id: message.id, result })}\n`);
      return;
    }
    if (typeof message.method === "string") return;
    if (message.id === undefined || message.id === null) return;
    this.waiting.get(message.id)?.(message);
    this.waiting.delete(message.id);
  }

  call(method: string, params?: unknown, timeoutMs = 60_000): Promise<Message> {
    const id = this.nextId++;
    const response = new Promise<Message>((done, fail) => {
      const timer = setTimeout(() => {
        this.waiting.delete(id);
        fail(new Error(`${method} got no response within ${timeoutMs}ms`));
      }, timeoutMs);
      this.waiting.set(id, (message) => {
        clearTimeout(timer);
        done(message);
      });
    });
    this.input.write(`${JSON.stringify({ id, method, ...(params === undefined ? {} : { params }) })}\n`);
    return response;
  }

  async command(type: string, sessionId: string | null, payload: Record<string, unknown>): Promise<Record<string, unknown>> {
    const response = await this.call("v4/command", {
      commandId: randomUUID(),
      clientId: this.clientId,
      sessionId,
      type,
      payload,
      issuedAt: Date.now(),
    });
    assert.equal(response.error, undefined, JSON.stringify(response.error));
    return response.result as Record<string, unknown>;
  }

  /** Latest value of a top-level snapshot key, folded from snapshots and state patches. */
  state<T>(sessionId: string, key: string): T | undefined {
    let value: unknown;
    for (const wire of this.frames) {
      if (wire.topic !== `conversation/${sessionId}`) continue;
      const payload = (wire as { frame?: { payload?: Record<string, unknown> } }).frame?.payload;
      if (!payload) continue;
      const snapshot = payload.snapshot as Record<string, unknown> | undefined;
      if (payload.kind === "snapshot" && snapshot && key in snapshot) value = snapshot[key];
      for (const delta of (payload.deltas ?? []) as Array<Record<string, unknown>>) {
        const patch = (delta as { patch?: Record<string, unknown> }).patch;
        if (delta.op === "state.updated" && patch && key in patch) {
          value = key === "control" ? { ...(value as object), ...(patch[key] as object) } : patch[key];
        }
      }
    }
    return value as T | undefined;
  }

  async waitFor(predicate: () => boolean, timeoutMs: number, what: string): Promise<void> {
    const started = Date.now();
    while (!predicate()) {
      if (Date.now() - started > timeoutMs) throw new Error(`Timed out waiting for ${what}`);
      await new Promise((done) => setTimeout(done, 25));
    }
  }
}

interface Interruption {
  anchorMessageId: string;
  reason: string;
  unknownToolCalls: Array<{ toolCallId: string; toolName: string; outputTail?: string }>;
  files?: { late: boolean; changedCount: number; changedPaths: string[]; restoredAt?: number };
}

let model: Model;
let home: AcpHome;
const gitIn = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1" } });

before(async () => {
  model = await startModel();
  home = await createAcpHome(model.port);
});

after(async () => {
  await model.close();
  await home.cleanup();
});

function startAgent(cwd: string): { host: FakeHost; stop(): Promise<void> } {
  const host = new FakeHost();
  const agent = runOrvletProtocolAgent({
    cwd,
    env: home.env,
    input: host.input,
    output: host.output,
    presentationSurface: "desktop",
    version: "test",
  });
  return {
    host,
    stop: async () => {
      host.input.end();
      await agent.catch(() => undefined);
    },
  };
}

async function subscribe(host: FakeHost, sessionId: string): Promise<void> {
  const subscribed = await host.call("v4/conversation/subscribe", {
    topic: `conversation/${sessionId}`,
    connectionId: `test-connection-${randomUUID()}`,
    clientMode: "desktop-continuous",
  });
  assert.equal(subscribed.error, undefined, JSON.stringify(subscribed.error));
}

async function killDuring(cwd: string, steps: Step[], text: string, ready: () => boolean): Promise<string> {
  model.script.push(...steps);
  const tsx = fileURLToPath(new URL("../../../../../node_modules/.bin/tsx", import.meta.url));
  const fixture = fileURLToPath(new URL("./v4-stdio-agent-fixture.ts", import.meta.url));
  const child = spawn(tsx, [fixture], { cwd, env: home.env, stdio: ["pipe", "pipe", "ignore"], detached: true });
  const host = new FakeHost();
  host.input.pipe(child.stdin!);
  child.stdout!.pipe(host.output);
  let sessionId = "";
  try {
    const ack = await host.command("createSession", null, { workspaceId: cwd, config: { mode: "yolo" } });
    sessionId = (ack.result as { sessionId: string }).sessionId;
    await subscribe(host, sessionId);
    await host.command("sendText", sessionId, { text });
    await host.waitFor(ready, 60_000, "the kill point");
    await new Promise((done) => setTimeout(done, 300));
  } finally {
    try {
      process.kill(-child.pid!, "SIGKILL");
    } catch {
      child.kill("SIGKILL");
    }
    await once(child, "exit").catch(() => undefined);
  }
  return sessionId;
}

async function reopen(cwd: string, sessionId: string) {
  const agent = startAgent(cwd);
  await subscribe(agent.host, sessionId);
  await agent.host.waitFor(() => agent.host.state(sessionId, "control") !== undefined, 15_000, "the snapshot");
  return agent;
}

test("a crash mid-command: the task lists changed files and output; Restore files and Undo restore", { timeout: 120_000 }, async () => {
  // The project is a subfolder of a larger repository (a monorepo): only it may be restored.
  const repo = home.workspace;
  const top = home.home;
  const { writeFile } = await import("node:fs/promises");
  gitIn(top, "init", "-q", "-b", "main");
  gitIn(top, "config", "user.email", "t@example.com");
  gitIn(top, "config", "user.name", "T");
  await writeFile(join(top, ".gitignore"), ".*\n!.gitignore\n");
  await writeFile(join(repo, "tracked.txt"), "v1\n");
  await writeFile(join(top, "outside.txt"), "outside v1\n");
  gitIn(top, "add", ".gitignore", "outside.txt", join("project", "tracked.txt"));
  gitIn(top, "commit", "-q", "-m", "init");
  const refsBefore = gitIn(top, "for-each-ref", "refs/heads", "refs/tags");
  const headBefore = gitIn(top, "rev-parse", "HEAD");

  const marker = join(top, ".git", `ran-${randomUUID().slice(0, 8)}`);
  const callId = `call_${randomUUID().slice(0, 8)}`;
  // The command also changes a file outside the project (another person's or tool's work).
  const command = `printf 'half-written\\n' > tracked.txt; printf 'made by the turn\\n' > created.txt; printf 'outside edit\\n' > ../outside.txt; printf 'x\\n' > ../outside-new.txt; echo step-1; echo step-2; touch ${marker}; ${JSON.stringify(process.execPath)} -e "setTimeout(() => {}, 30000)"`;
  const sessionId = await killDuring(
    repo,
    // The tool call arrives 1.5 s after the request, after the turn's snapshot finished.
    [{ kind: "toolCall", id: callId, name: "Bash", arguments: { command, description: "Change files" }, delayMs: 1500 }],
    "Change the files",
    () => existsSync(marker),
  );
  assert.equal(readFileSync(join(repo, "tracked.txt"), "utf8"), "half-written\n");

  const second = await reopen(repo, sessionId);
  try {
    const interruption = second.host.state<Interruption | null>(sessionId, "interruption");
    assert.ok(interruption, "the reopened task is Interrupted");
    assert.deepEqual(interruption.unknownToolCalls.map((call) => call.toolCallId), [callId]);
    assert.match(interruption.unknownToolCalls[0]!.outputTail ?? "", /step-1\nstep-2/u, "the command's output survived");
    assert.ok(interruption.files, "the files changed since the turn started are listed");
    assert.equal(interruption.files.late, false);
    assert.deepEqual([...interruption.files.changedPaths].sort(), ["project/created.txt", "project/tracked.txt"]);
    // The snapshot is kept alive by a private ref while the task is Interrupted.
    assert.match(gitIn(top, "for-each-ref", "refs/orvlet"), /refs\/orvlet\/snapshots\/.*\/turn-start/u);

    const restored = await second.host.command("restoreInterruptedFiles", sessionId, {
      anchorMessageId: interruption.anchorMessageId,
      target: "turnStart",
    });
    assert.equal(restored.status, "accepted", JSON.stringify(restored));
    await second.host.waitFor(
      () => second.host.state<Interruption | null>(sessionId, "interruption")?.files?.restoredAt !== undefined,
      10_000,
      "the restored state",
    );
    assert.equal(readFileSync(join(repo, "tracked.txt"), "utf8"), "v1\n");
    assert.equal(existsSync(join(repo, "created.txt")), false);
    assert.equal(readFileSync(join(top, "outside.txt"), "utf8"), "outside edit\n", "outside the project: untouched");
    assert.equal(existsSync(join(top, "outside-new.txt")), true, "outside the project: untouched");
    assert.equal(gitIn(top, "rev-parse", "HEAD"), headBefore, "HEAD unchanged");
    assert.equal(gitIn(top, "for-each-ref", "refs/heads", "refs/tags"), refsBefore, "no branch or tag changed");
    assert.equal(gitIn(top, "diff", "--cached", "--name-only"), "", "the index is unchanged");
    // The interruption is still there: Resume and Discard still work.
    assert.equal(second.host.state<Interruption | null>(sessionId, "interruption")?.anchorMessageId, interruption.anchorMessageId);

    // A second Restore is refused: it would overwrite edits made after the first, with no undo for them.
    writeFileSync(join(repo, "tracked.txt"), "edited after the restore\n");
    const restoredTwice = await second.host.command("restoreInterruptedFiles", sessionId, {
      anchorMessageId: interruption.anchorMessageId,
      target: "turnStart",
    });
    assert.equal(restoredTwice.status, "noop", JSON.stringify(restoredTwice));
    assert.equal(readFileSync(join(repo, "tracked.txt"), "utf8"), "edited after the restore\n", "the later edit is kept");
    writeFileSync(join(repo, "tracked.txt"), "v1\n");

    const undone = await second.host.command("restoreInterruptedFiles", sessionId, {
      anchorMessageId: interruption.anchorMessageId,
      target: "undo",
    });
    assert.equal(undone.status, "accepted", JSON.stringify(undone));
    await second.host.waitFor(
      () => second.host.state<Interruption | null>(sessionId, "interruption")?.files?.restoredAt === undefined,
      10_000,
      "the undone state",
    );
    assert.equal(readFileSync(join(repo, "tracked.txt"), "utf8"), "half-written\n");
    assert.equal(readFileSync(join(repo, "created.txt"), "utf8"), "made by the turn\n");
    assert.equal(readFileSync(join(top, "outside.txt"), "utf8"), "outside edit\n", "Undo left outside alone too");

    // A second undo has nothing to undo.
    const again = await second.host.command("restoreInterruptedFiles", sessionId, {
      anchorMessageId: interruption.anchorMessageId,
      target: "undo",
    });
    assert.equal(again.status, "noop");

    // Discard ends the chance to restore: the private refs are removed.
    const discarded = await second.host.command("discardInterruptedTurn", sessionId, { anchorMessageId: interruption.anchorMessageId });
    assert.equal(discarded.status, "accepted", JSON.stringify(discarded));
    await second.host.waitFor(() => gitIn(top, "for-each-ref", "refs/orvlet") === "", 10_000, "the refs to go");
  } finally {
    await second.stop();
  }
});

test("a folder that is not a Git work tree has no files entry", { timeout: 120_000 }, async () => {
  // Outside any Git work tree (the home folder is a repository in the test above).
  const folder = await import("node:fs/promises").then(({ mkdtemp }) => mkdtemp(join(tmpdir(), "orvlet-plain-")));
  await import("node:fs/promises").then(({ mkdir }) => mkdir(folder, { recursive: true }));
  const marker = join(home.home, `ran-${randomUUID().slice(0, 8)}`);
  const sessionId = await killDuring(
    folder,
    [{ kind: "toolCall", id: `call_${randomUUID().slice(0, 8)}`, name: "Bash", arguments: { command: `echo hi > a.txt; touch ${marker}; ${JSON.stringify(process.execPath)} -e "setTimeout(() => {}, 30000)"`, description: "Write" }, delayMs: 500 }],
    "Write a file",
    () => existsSync(marker),
  );
  const second = await reopen(folder, sessionId);
  try {
    const interruption = second.host.state<Interruption | null>(sessionId, "interruption");
    assert.ok(interruption);
    assert.equal(interruption.files, undefined);
  } finally {
    await second.stop();
  }
});

test("background commands still running when the agent was killed are listed with their output", { timeout: 120_000 }, async () => {
  const folder = await import("node:fs/promises").then(({ mkdtemp }) => mkdtemp(join(tmpdir(), "orvlet-bg-")));
  const marker = join(home.home, `bg-ran-${randomUUID().slice(0, 8)}`);
  const running = `call_${randomUUID().slice(0, 8)}`;
  const finished = `call_${randomUUID().slice(0, 8)}`;
  const foreground = `call_${randomUUID().slice(0, 8)}`;
  const sessionId = await killDuring(
    folder,
    [
      // A short background command that finishes (its completion notice is stored) ...
      { kind: "toolCall", id: finished, name: "Bash", arguments: { command: "echo done-quickly", description: "Quick background job", run_in_background: true } },
      // ... a long one that is still running when the agent is killed ...
      { kind: "toolCall", id: running, name: "Bash", arguments: { command: "echo bg-line-1; echo bg-line-2; sleep 60", description: "Dev server", run_in_background: true }, delayMs: 1500 },
      // ... and a foreground command that is running at the kill.
      { kind: "toolCall", id: foreground, name: "Bash", arguments: { command: `sleep 1; touch ${marker}; ${JSON.stringify(process.execPath)} -e "setTimeout(() => {}, 30000)"`, description: "Wait" }, delayMs: 500 },
    ],
    "Start the jobs",
    () => existsSync(marker),
  );
  const second = await reopen(folder, sessionId);
  try {
    const interruption = second.host.state<Interruption & { backgroundCommands?: Array<{ toolCallId: string; title?: string; outputTail?: string }> } | null>(
      sessionId,
      "interruption",
    );
    assert.ok(interruption, "the reopened task is Interrupted");
    assert.deepEqual(interruption.unknownToolCalls.map((call) => call.toolCallId), [foreground]);
    const background = interruption.backgroundCommands ?? [];
    assert.deepEqual(background.map((call) => call.toolCallId), [running], JSON.stringify(background));
    assert.equal(background[0]!.title, "Dev server");
    // The agent that started it was killed, so its outcome is unknown, not "still running".
    assert.equal((background[0] as { state?: string }).state, "unknown");
    assert.match(background[0]!.outputTail ?? "", /bg-line-1\nbg-line-2/u);
  } finally {
    await second.stop();
  }
});

// Row 3029 (specs/thread-cli.md): `orvlet thread list/start/send/show` over a real Unix-socket bridge
// double. Checks the exact bridge calls, stdin, JSON, the worktree sequence and the 0/1/2 wait codes.
// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/cli/test/thread-command.test.ts
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server as NetServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Readable } from "node:stream";
import { after, before, test } from "node:test";
import { runThreadCommand } from "../src/thread-command.ts";

type Answer = { ok: true; result: unknown } | { ok: false; code: string; message: string };

let dir: string;
let token: string;
let bridgeFile: string;
let bridge: NetServer;
const requests: Array<{ method: string; params: Record<string, unknown> }> = [];
let readQueue: Answer[] = [];
let answer: (method: string, params: Record<string, unknown>) => Answer = () => ({ ok: false, code: "unavailable", message: "unexpected" });

before(async () => {
  dir = await mkdtemp(join(tmpdir(), "orvlet-thread-"));
  token = randomBytes(32).toString("base64url");
  const socketPath = join(dir, "bridge.sock");
  bridgeFile = join(dir, "bridge.json");
  bridge = createServer((socket: Socket) => {
    let buffer = "";
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      let newline = buffer.indexOf("\n");
      while (newline >= 0) {
        const line = JSON.parse(buffer.slice(0, newline));
        buffer = buffer.slice(newline + 1);
        newline = buffer.indexOf("\n");
        if (line.type === "hello") {
          assert.equal(line.token, token);
          socket.write(`${JSON.stringify({ type: "welcome", version: 1, host: { name: "Orvlet", version: "test" } })}\n`);
          continue;
        }
        requests.push({ method: line.method, params: line.params });
        const reply = line.method === "tasks.read" && readQueue.length > 0 ? readQueue.shift()! : answer(line.method, line.params);
        socket.write(
          `${JSON.stringify(
            reply.ok
              ? { type: "response", id: line.id, ok: true, result: reply.result }
              : { type: "response", id: line.id, ok: false, error: { code: reply.code, message: reply.message } },
          )}\n`,
        );
      }
    });
  });
  await new Promise<void>((resolve) => bridge.listen(socketPath, resolve));
  await writeFile(bridgeFile, JSON.stringify({ version: 1, socketPath, token, pid: process.pid }), { mode: 0o600 });
});

after(async () => {
  await new Promise<void>((resolve) => bridge.close(() => resolve()));
  await rm(dir, { recursive: true, force: true });
});

function task(id: string, title: string, since: number, status = "done") {
  return { taskId: id, title, project: "project", workspace: "/work/project", remote: false, status, since, model: "fixture-model" };
}

function detail(status: string, extra: Record<string, unknown> = {}) {
  return {
    taskId: "task-1",
    title: "Fix it",
    status,
    canStop: status === "running",
    canReply: true,
    items: [
      { kind: "user", id: 1, text: "Please fix it", at: 1 },
      { kind: "assistant", id: 2, text: "Working on it", streaming: false, at: 2 },
      { kind: "tool", id: 3, tool: "Read", subject: "src/app.ts", status: "done", at: 3 },
    ],
    olderItemsOmitted: false,
    pending:
      status === "approval"
        ? { kind: "approval", interactionId: "a1", title: "Run the tests", canApprove: true, needsMac: false, canDeny: true }
        : status === "question"
          ? { kind: "question", interactionId: "q1", prompt: "Which file?", canAnswer: true }
          : null,
    ...extra,
  };
}

async function run(argv: string[], stdinText = "") {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let out = "";
  let err = "";
  stdout.on("data", (chunk: Buffer) => (out += chunk.toString("utf8")));
  stderr.on("data", (chunk: Buffer) => (err += chunk.toString("utf8")));
  const code = await runThreadCommand({
    argv: ["--bridge-file", bridgeFile, ...argv],
    stdin: Readable.from([stdinText]),
    stdout,
    stderr,
    env: {},
    cwd: () => dir,
    version: "test",
  });
  return { code, stdout: out, stderr: err };
}

test("list asks for the current project and prints newest first", async () => {
  requests.length = 0;
  answer = (method) =>
    method === "tasks.list"
      ? { ok: true, result: { tasks: [task("old", "Old", 10), task("new", "New", 20)] } }
      : { ok: false, code: "unavailable", message: "unexpected" };
  const result = await run(["list"]);
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(requests, [{ method: "tasks.list", params: { workspace: dir } }]);
  assert.match(result.stdout, /^new\s+done/u);
  assert.ok(result.stdout.indexOf("new") < result.stdout.indexOf("old"));
  const json = await run(["list", "--json"]);
  assert.equal(json.code, 0, json.stderr);
  assert.deepEqual(JSON.parse(json.stdout), { workspace: dir, tasks: [task("new", "New", 20), task("old", "Old", 10)] });
});

test("start passes the project, message, provider and model and prints the task id", async () => {
  requests.length = 0;
  answer = (method, params) =>
    method === "tasks.start"
      ? { ok: true, result: { taskId: "task-1", workspace: params.workspace } }
      : { ok: false, code: "unavailable", message: "unexpected" };
  const result = await run([
    "start", "--project", "/work/project", "--message", "  Fix the parser  ",
    "--provider", "local-a", "--model", "a-1", "--mode", "plan", "--json",
  ]);
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(requests, [{
    method: "tasks.start",
    params: { workspace: "/work/project", prompt: "Fix the parser", mode: "plan", provider: "local-a", model: "a-1" },
  }]);
  assert.deepEqual(JSON.parse(result.stdout), { taskId: "task-1", workspace: "/work/project" });
});

test("start reads the message from stdin", async () => {
  requests.length = 0;
  answer = (_method, params) => ({ ok: true, result: { taskId: "task-2", workspace: params.workspace } });
  const result = await run(["start", "--message", "-"], "from stdin\n");
  assert.equal(result.code, 0, result.stderr);
  assert.equal(requests[0]?.params.prompt, "from stdin");
});

test("start --worktree creates one worktree, registers it and starts there", async () => {
  requests.length = 0;
  const created = join(dir, "worktree");
  answer = (method) => {
    if (method === "worktrees.create") return { ok: true, result: { path: created, branch: "orvlet/fix-it" } };
    if (method === "projects.add") return { ok: true, result: { workspace: created, name: "fix-it", added: true } };
    if (method === "workspaces.list") return { ok: true, result: { workspaces: [{ name: "fix-it", workspace: created, remote: false, noProject: false }] } };
    if (method === "tasks.start") return { ok: true, result: { taskId: "task-3", workspace: created } };
    return { ok: false, code: "unavailable", message: "unexpected" };
  };
  const result = await run(["start", "--message", "Fix it", "--title", "fix-it", "--worktree"]);
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(requests.map((request) => request.method), ["worktrees.create", "projects.add", "workspaces.list", "tasks.start"]);
  assert.deepEqual(requests[0]?.params, { workspace: dir, title: "fix-it" });
  assert.deepEqual(requests[3]?.params, { workspace: created, prompt: "Fix it", mode: "ask" });
  assert.match(result.stdout, /Worktree orvlet\/fix-it/u);
});

test("show prints the latest messages and JSON", async () => {
  requests.length = 0;
  answer = (method) => (method === "tasks.read" ? { ok: true, result: { task: detail("done") } } : { ok: false, code: "unavailable", message: "unexpected" });
  const text = await run(["show", "task-1"]);
  assert.equal(text.code, 0, text.stderr);
  assert.match(text.stdout, /You: Please fix it/u);
  assert.match(text.stdout, /Assistant: Working on it/u);
  assert.match(text.stdout, /Tool Read \(done\): src\/app\.ts/u);
  const json = await run(["show", "task-1", "--json"]);
  assert.deepEqual(JSON.parse(json.stdout).taskId, "task-1");
});

test("send queues the message and --wait exits 0 on done", async () => {
  requests.length = 0;
  readQueue = [{ ok: true, result: { task: detail("done") } }];
  answer = (method) => (method === "tasks.send" ? { ok: true, result: { taskId: "task-1" } } : { ok: false, code: "unavailable", message: "unexpected" });
  const result = await run(["send", "task-1", "Please continue", "--wait"]);
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(requests.map((request) => request.method), ["tasks.send", "tasks.read"]);
  assert.deepEqual(requests[0]?.params, { taskId: "task-1", text: "Please continue" });
  assert.match(result.stdout, /Done: task-1/u);
});

test("--wait exits 1 on failure and 2 when a human is needed", async () => {
  readQueue = [{ ok: true, result: { task: detail("failed") } }];
  answer = (method) => (method === "tasks.send" ? { ok: true, result: { taskId: "task-1" } } : { ok: false, code: "unavailable", message: "unexpected" });
  const failed = await run(["send", "task-1", "go", "--wait", "--json"]);
  assert.equal(failed.code, 1);
  assert.equal(JSON.parse(failed.stdout).status, "failed");

  readQueue = [{ ok: true, result: { task: detail("approval") } }];
  const waiting = await run(["send", "task-1", "go", "--wait"]);
  assert.equal(waiting.code, 2, waiting.stderr);
  assert.match(waiting.stdout, /Waiting for a human answer/u);

  readQueue = [{ ok: true, result: { task: detail("question") } }];
  const question = await run(["send", "task-1", "go", "--wait", "--json"]);
  assert.equal(question.code, 2);
  assert.equal(JSON.parse(question.stdout).status, "question");
});

test("refusals and usage errors exit 1 without inventing a task", async () => {
  answer = () => ({ ok: false, code: "refused", message: "The user did not start the task in Orvlet." });
  const refused = await run(["start", "--message", "hi"]);
  assert.equal(refused.code, 1);
  assert.match(refused.stderr, /did not start the task/u);
  const empty = await run(["send", "task-1", "   "]);
  assert.equal(empty.code, 1);
  assert.match(empty.stderr, /The message is empty/u);
  const usage = await run(["send", "task-1"]);
  assert.equal(usage.code, 1);
  assert.match(usage.stderr, /send takes a task id and one message/u);
});

test("row3222: external child retains exact parent and request without creating a second project", async () => {
  requests.length = 0;
  answer = method => method === "tasks.start"
    ? { ok: true, result: { taskId: "child", workspace: dir } }
    : { ok: false, code: "unavailable", message: "unexpected owner" };
  const result = await run(["start", "--message", "Review independently", "--parent-task", "parent-pi", "--request-id", "assignment-1", "--external-agent", "claude", "--worktree", "--json"]);
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(requests, [{ method: "tasks.start", params: {
    workspace: dir, prompt: "Review independently", mode: "ask",
    delegation: { parentTaskId: "parent-pi", requestId: "assignment-1" },
    externalAgent: { agentId: "claude", useWorktree: true },
  } }]);
});

test("start and send support --output-schema (inline JSON and file) and --wait --json emits output and failure reason", async () => {
  const schema = {
    type: "object",
    required: ["ok"],
    additionalProperties: false,
    properties: { ok: { type: "boolean" } },
  };
  const schemaFile = join(dir, "schema.json");
  await writeFile(schemaFile, JSON.stringify(schema), "utf8");

  // start with inline --output-schema and --wait --json
  requests.length = 0;
  readQueue = [{ ok: true, result: { task: detail("done", { output: { ok: true } }) } }];
  answer = (method, params) =>
    method === "tasks.start"
      ? { ok: true, result: { taskId: "task-out", workspace: params.workspace } }
      : { ok: false, code: "unavailable", message: "unexpected" };
  const started = await run([
    "start",
    "--message",
    "Check build",
    "--output-schema",
    JSON.stringify(schema),
    "--wait",
    "--json",
  ]);
  assert.equal(started.code, 0, started.stderr);
  assert.deepEqual(requests[0], {
    method: "tasks.start",
    params: { workspace: dir, prompt: "Check build", mode: "ask", outputSchema: schema },
  });
  assert.deepEqual(JSON.parse(started.stdout), { taskId: "task-out", status: "done", output: { ok: true } });

  // send with file --output-schema and --wait --json on failure surfaces latestRunFailureReason
  requests.length = 0;
  readQueue = [
    {
      ok: true,
      result: { task: detail("failed", { latestRunFailureReason: "Provider rate limit exceeded" }) },
    },
  ];
  answer = (method) =>
    method === "tasks.send"
      ? { ok: true, result: { taskId: "task-1" } }
      : { ok: false, code: "unavailable", message: "unexpected" };
  const sent = await run(["send", "task-1", "Retry check", "--output-schema", schemaFile, "--wait", "--json"]);
  assert.equal(sent.code, 1);
  assert.deepEqual(requests[0], {
    method: "tasks.send",
    params: { taskId: "task-1", text: "Retry check", outputSchema: schema },
  });
  assert.deepEqual(JSON.parse(sent.stdout), {
    taskId: "task-1",
    status: "failed",
    latestRunFailureReason: "Provider rate limit exceeded",
  });

  // show surfaces output and latestRunFailureReason in both text and --json modes
  requests.length = 0;
  answer = (method) =>
    method === "tasks.read"
      ? {
          ok: true,
          result: {
            task: detail("done", {
              output: { ok: true },
              latestRunFailureReason: "Previous attempt timed out",
            }),
          },
        }
      : { ok: false, code: "unavailable", message: "unexpected" };
  const shownText = await run(["show", "task-1"]);
  assert.equal(shownText.code, 0, shownText.stderr);
  assert.match(shownText.stdout, /Error: Previous attempt timed out/u);
  assert.match(shownText.stdout, /Output:\n\{\n  "ok": true\n\}/u);
  const shownJson = await run(["show", "task-1", "--json"]);
  assert.equal(shownJson.code, 0, shownJson.stderr);
  const parsedShow = JSON.parse(shownJson.stdout);
  assert.deepEqual(parsedShow.output, { ok: true });
  assert.equal(parsedShow.latestRunFailureReason, "Previous attempt timed out");

  // Rejects >32 KB schema locally before calling the bridge
  requests.length = 0;
  const oversizedFile = join(dir, "huge-schema.json");
  await writeFile(oversizedFile, JSON.stringify({ type: "object", description: "x".repeat(33_000) }), "utf8");
  const rejected = await run(["start", "--message", "Hi", "--output-schema", oversizedFile]);
  assert.equal(rejected.code, 1);
  assert.match(rejected.stderr, /32 KB/u);
  assert.equal(requests.length, 0, "invalid/oversized schema must not contact bridge");
});

test("WS-2E: start forwards repeatable --option key=value and --model-options JSON and rejects invalid combinations", async () => {
  requests.length = 0;
  answer = (method, params) =>
    method === "tasks.start"
      ? { ok: true, result: { taskId: "task-opts", workspace: params.workspace } }
      : { ok: false, code: "unavailable", message: "unexpected" };

  const ok = await run([
    "start",
    "--message",
    "Tune response",
    "--provider",
    "anthropic",
    "--model",
    "claude-sonnet-4",
    "--option",
    "reasoningLevel=high",
    "--option",
    "temperature=0.3",
    "--option=fastMode=true",
    "--model-options",
    JSON.stringify({ maxTokens: 4096, cacheControl: false }),
    "--json",
  ]);
  assert.equal(ok.code, 0, ok.stderr);
  assert.deepEqual(requests[0], {
    method: "tasks.start",
    params: {
      workspace: dir,
      prompt: "Tune response",
      mode: "ask",
      provider: "anthropic",
      model: "claude-sonnet-4",
      modelOptions: {
        reasoningLevel: "high",
        temperature: 0.3,
        fastMode: true,
        maxTokens: 4096,
        cacheControl: false,
      },
    },
  });

  // Missing --provider/--model must fail locally without contacting the bridge
  requests.length = 0;
  const missingModel = await run(["start", "--message", "Hi", "--option", "temperature=0.2"]);
  assert.equal(missingModel.code, 1);
  assert.match(missingModel.stderr, /require both --provider and --model/u);
  assert.equal(requests.length, 0);

  // Duplicate keys between --option and --model-options are rejected
  const duplicate = await run([
    "start",
    "--message",
    "Hi",
    "--provider",
    "openai",
    "--model",
    "gpt-5",
    "--option",
    "temperature=0.5",
    "--model-options",
    '{"temperature":0.7}',
  ]);
  assert.equal(duplicate.code, 1);
  assert.match(duplicate.stderr, /Duplicate model option key/u);
  assert.equal(requests.length, 0);
});

test("row3305: start --generate-title generates title, preserves explicit --title precedence, and falls back gracefully on failure", async () => {
  // 1. --generate-title applies generated title via tasks.update after tasks.start.
  requests.length = 0;
  answer = (method, params) => {
    if (method === "tasks.start") return { ok: true, result: { taskId: "task-gen-1", workspace: params.workspace } };
    if (method === "tasks.update") return { ok: true, result: { taskId: params.taskId, title: params.title } };
    return { ok: false, code: "unavailable", message: "unexpected" };
  };
  const stdout1 = new PassThrough();
  const stderr1 = new PassThrough();
  let out1 = "";
  stdout1.on("data", (chunk: Buffer) => (out1 += chunk.toString("utf8")));
  const code1 = await runThreadCommand({
    argv: ["--bridge-file", bridgeFile, "start", "--message", "Please refactor the OAuth token refresh handler", "--generate-title", "--json"],
    stdin: Readable.from([""]),
    stdout: stdout1,
    stderr: stderr1,
    env: {},
    cwd: () => dir,
    version: "test",
    generateTitle: async ({ prompt }) => {
      assert.match(prompt, /OAuth token refresh/u);
      return "Refactor OAuth token refresh";
    },
  });
  assert.equal(code1, 0);
  assert.deepEqual(requests.map((r) => r.method), ["tasks.start", "tasks.update"]);
  assert.deepEqual(requests[1]?.params, { taskId: "task-gen-1", title: "Refactor OAuth token refresh" });
  assert.deepEqual(JSON.parse(out1), { taskId: "task-gen-1", workspace: dir });

  // 2. Explicit --title ALWAYS takes precedence over --generate-title without invoking generator.
  requests.length = 0;
  let generatorCalled = false;
  const code2 = await runThreadCommand({
    argv: ["--bridge-file", bridgeFile, "start", "--message", "Refactor OAuth", "--title", "Explicit Custom Title", "--generate-title"],
    stdin: Readable.from([""]),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    env: {},
    cwd: () => dir,
    version: "test",
    generateTitle: async () => {
      generatorCalled = true;
      return "Should Not Be Used";
    },
  });
  assert.equal(code2, 0);
  assert.equal(generatorCalled, false, "explicit --title must not be overridden by generateTitle");
  assert.deepEqual(requests[1]?.params, { taskId: "task-gen-1", title: "Explicit Custom Title" });

  // 3. Graceful fallback when both title generation throws AND tasks.update fails on the bridge.
  requests.length = 0;
  answer = (method, params) => {
    if (method === "tasks.start") return { ok: true, result: { taskId: "task-gen-fallback", workspace: params.workspace } };
    if (method === "tasks.update") return { ok: false, code: "refused", message: "Title update declined" };
    return { ok: false, code: "unavailable", message: "unexpected" };
  };
  const stdout3 = new PassThrough();
  let out3 = "";
  stdout3.on("data", (chunk: Buffer) => (out3 += chunk.toString("utf8")));
  const code3 = await runThreadCommand({
    argv: ["--bridge-file", bridgeFile, "start", "--message", "# Fix flaky WebSocket reconnect test\nDetails...", "--generate-title", "--json"],
    stdin: Readable.from([""]),
    stdout: stdout3,
    stderr: new PassThrough(),
    env: {},
    cwd: () => dir,
    version: "test",
    generateTitle: async () => {
      throw new Error("sidecar model offline");
    },
  });
  assert.equal(code3, 0, "thread start must still succeed when title generation or update fails");
  assert.deepEqual(requests[1]?.params, { taskId: "task-gen-fallback", title: "Fix flaky WebSocket reconnect test" });
  assert.deepEqual(JSON.parse(out3), { taskId: "task-gen-fallback", workspace: dir });

  // 4. Whitespace-only --title is rejected locally before contacting the bridge.
  requests.length = 0;
  const emptyTitle = await run(["start", "--message", "Hello", "--title", "   "]);
  assert.equal(emptyTitle.code, 1);
  assert.match(emptyTitle.stderr, /The title is empty/u);
  assert.equal(requests.length, 0);
});

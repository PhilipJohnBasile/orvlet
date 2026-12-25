// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Row 2027 (specs/review-and-diff.md, "Last turn"; specs/interrupted-turns.md): a turn's receipt
// includes edits made by shell commands. Real temporary Git repositories; the runtime test drives
// the real AgentRuntime turn path with a scripted model that edits with a file tool and with Bash.
// Run: pnpm exec tsx --tsconfig apps/orvlet-cli/packages/bootstrap/tsconfig.json --test apps/orvlet-cli/packages/bootstrap/test/turn-shell-receipts-row2027.test.ts
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import test, { type TestContext } from "node:test";
import { createNodeExecutionAdapter } from "@orvlet/adapters/exec";
import { NodeFileSystemAdapter } from "@orvlet/adapters/fs";
import { createNodeToolArtifactStore } from "@orvlet/adapters/storage";
import { AgentRuntime } from "@orvlet/core";
import {
  InMemorySessionEventStore,
  SessionEventType,
  type Model,
  type ModelRequest,
  type ModelTextResult,
  type SessionEvent,
  type SessionId,
  type TurnFileChangeSummary,
  type TurnId,
} from "@orvlet/contracts";
import { buildColdFileChangeSummaries, readConversationFileChangesFromEvents } from "../src/orvlet-protocol-v4/cold-file-change-summaries.ts";
import { readShellTreePatch } from "../src/orvlet-protocol/v4-bridge-file-replay.ts";
import { createTurnWorktreeTreePort } from "../src/orvlet-protocol/turn-worktree-tree-port.ts";

const gitIn = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" } });

async function repo(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "orvlet-shell-receipt-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  gitIn(root, "init", "-q", "-b", "main");
  await writeFile(join(root, "notes.txt"), "one\ntwo\nthree\n");
  await writeFile(join(root, "old.txt"), "gone 1\ngone 2\n");
  await writeFile(join(root, "tool.txt"), "before\n");
  await writeFile(join(root, ".gitignore"), "ignored.log\n");
  gitIn(root, "add", ".");
  gitIn(root, "-c", "user.email=t@example.com", "-c", "user.name=T", "commit", "-q", "-m", "init");
  return root;
}

async function gitBytes(root: string) {
  return {
    head: gitIn(root, "rev-parse", "HEAD"),
    refs: gitIn(root, "for-each-ref"),
    index: (await readFile(join(root, ".git", "index"))).toString("hex"),
    reflog: await readFile(join(root, ".git", "logs", "HEAD"), "utf8"),
    status: gitIn(root, "status", "--porcelain"),
  };
}

test("the port reports shell edits with +/- counts and leaves HEAD, the index bytes, refs and the reflog alone", async (t) => {
  const root = await repo(t);
  const port = createTurnWorktreeTreePort();
  await writeFile(join(root, "staged.txt"), "staged\n");
  gitIn(root, "add", "staged.txt");
  const before = await gitBytes(root);
  const start = await port.capture(root);
  assert.equal(start.ok, true);
  assert.deepEqual(await gitBytes(root), before, "capture changes nothing the user sees");

  await writeFile(join(root, "notes.txt"), "one\nTWO\nthree\nfour\n"); // printf-style rewrite: +2 -1
  await writeFile(join(root, "generated.txt"), "a\nb\nc\n"); // generator: new file +3
  await rm(join(root, "old.txt")); // deletion -2
  await writeFile(join(root, "ignored.log"), "ignored\n");
  const end = await port.capture(root);
  assert.equal(end.ok, true);
  assert.deepEqual(await gitBytes(root), { ...before, status: gitIn(root, "status", "--porcelain") }, "HEAD, index, refs and reflog bytes are unchanged");
  if (!start.ok || !end.ok) return;
  const changes = (await port.diff(start.handle, end.handle)).sort((a, b) => a.path.localeCompare(b.path));
  assert.deepEqual(changes, [
    { path: "generated.txt", status: "added", additions: 3, deletions: 0 },
    { path: "notes.txt", status: "modified", additions: 2, deletions: 1 },
    { path: "old.txt", status: "deleted", additions: 0, deletions: 2 },
  ]);
  const hunks = await readShellTreePatch({ root, startTree: start.handle.tree, endTree: end.handle.tree }, "notes.txt");
  assert.ok(hunks.some((hunk) => hunk.lines.includes("-two") && hunk.lines.includes("+TWO")));
});

test("paths that only changed because HEAD moved (a pull) are left out of the turn diff (row 3046)", async (t) => {
  const root = await repo(t);
  const port = createTurnWorktreeTreePort();
  const commit = (message: string) => gitIn(root, "-c", "user.email=t@example.com", "-c", "user.name=T", "commit", "-q", "-m", message);
  // A second commit stands in for what a pull would bring in: notes.txt changes, pulled.txt is new.
  await writeFile(join(root, "notes.txt"), "one\ntwo\npulled\n");
  await writeFile(join(root, "pulled.txt"), "from upstream\n");
  gitIn(root, "add", ".");
  commit("upstream");
  gitIn(root, "checkout", "-q", "HEAD~1");
  const start = await port.capture(root);
  assert.equal(start.ok, true);
  // The turn pulls (HEAD moves to the upstream commit), edits tool.txt, and edits the pulled-in notes.txt further.
  gitIn(root, "checkout", "-q", "main");
  await writeFile(join(root, "tool.txt"), "after\n");
  await writeFile(join(root, "notes.txt"), "one\ntwo\npulled\nmine\n");
  const end = await port.capture(root);
  assert.equal(end.ok, true);
  if (!start.ok || !end.ok) return;
  assert.notEqual(start.handle.head, end.handle.head);
  const changes = (await port.diff(start.handle, end.handle)).sort((a, b) => a.path.localeCompare(b.path));
  // pulled.txt arrived only through HEAD movement and is left out; the turn's own edits stay.
  assert.deepEqual(
    changes.map((change) => change.path),
    ["notes.txt", "tool.txt"],
  );
});

test("outside a Git work tree the port is unavailable and says why", async (t) => {
  const folder = await realpath(await mkdtemp(join(tmpdir(), "orvlet-shell-receipt-plain-")));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const result = await createTurnWorktreeTreePort().capture(folder);
  assert.deepEqual(result, { ok: false, reason: "The working folder is not in a Git work tree." });
});

/** A scripted model: step 1 calls the given tools, step 2 ends the turn. */
async function runTurn(t: TestContext, root: string, toolCalls: Array<{ id: string; name: string; input: Record<string, unknown> }>, withPort = true) {
  const artifacts = await mkdtemp(join(tmpdir(), "orvlet-shell-receipt-art-"));
  t.after(() => rm(artifacts, { recursive: true, force: true }));
  const artifactStore = createNodeToolArtifactStore({ rootDir: join(artifacts, "tool"), imageCacheRootDir: join(artifacts, "img"), videoCacheRootDir: join(artifacts, "vid") });
  const events: SessionEvent[] = [];
  let step = 0;
  const respond = (_request: ModelRequest): ModelTextResult => {
    step += 1;
    return step === 1
      ? { text: "", finishReason: "tool_calls", usage: { inputTokens: 20, outputTokens: 5 }, toolCalls }
      : { text: "Done.", finishReason: "stop", usage: { inputTokens: 20, outputTokens: 5 } };
  };
  const model = {
    providerId: "fixture",
    modelId: "shell-receipt",
    options: {},
    promptProfile: "compact",
    properties: { contextWindow: 131072, supportsToolCall: true, supportsMidConversationSystem: true, inputFormat: { supportsImage: false }, outputFormat: {} },
    optionSpecs: { maxOutputTokens: { max: 2048 }, reasoningLevel: { values: ["default"] } },
    bind() {
      return this;
    },
    async generateText(request: ModelRequest) {
      return respond(request);
    },
    async *streamText(request: ModelRequest) {
      const result = respond(request);
      for (const toolCall of result.toolCalls ?? []) {
        yield { type: "tool_input_start", id: toolCall.id, toolName: toolCall.name };
        yield { type: "tool_input_delta", id: toolCall.id, delta: JSON.stringify(toolCall.input) };
        yield { type: "tool_input_end", id: toolCall.id };
        yield { type: "tool_call", toolCall };
      }
      if (result.text) yield { type: "text_delta", text: result.text };
      yield { type: "finish", finishReason: result.finishReason, usage: result.usage };
    },
  } as unknown as Model;
  const outputRoot = await mkdtemp(join(tmpdir(), "orvlet-shell-receipt-exec-"));
  t.after(() => rm(outputRoot, { recursive: true, force: true }));
  const runtime = new AgentRuntime(
    `shell-receipt-${Math.random().toString(16).slice(2)}` as SessionId,
    {
      mcp: { enabled: false },
      workingDirectory: root,
      promptProfile: "compact",
      modelSelection: { providerId: "fixture", modelId: "shell-receipt" },
      modelStreaming: "off",
      streamingToolExecution: "off",
      mode: "full",
    },
    {
      eventStore: new InMemorySessionEventStore(),
      eventSink: { onSessionEvent: async (event) => void events.push(event) },
      modelFactory: () => model,
      artifactStore,
      fileSystemPort: new NodeFileSystemAdapter(),
      executionPort: createNodeExecutionAdapter({ workspaceScope: { workspaceRoot: root }, outputRootDir: outputRoot }),
      permissionBroker: { requestPermission: async () => ({ decision: "allow", reason: "fixture" }) },
      ...(withPort ? { turnWorktreeTreePort: createTurnWorktreeTreePort() } : {}),
    },
  );
  t.after(() => runtime.beginShutdown());
  await runtime.executeTurn("Edit things.");
  const complete = events.filter((event) => event.type === SessionEventType.ModelComplete).at(-1);
  const capture = () => events.find(event => event.type === SessionEventType.TurnFileChangesCaptured && event.turnId === complete?.turnId);
  if (withPort) {
    for (let i = 0; i < 500 && !capture(); i++) await new Promise(resolve => setTimeout(resolve, 20));
    assert.ok(capture(), "a shell-inclusive receipt must follow the completed turn");
    const terminal = events.find(event => event.type === SessionEventType.TurnComplete && event.turnId === complete?.turnId);
    assert.ok(terminal && events.indexOf(terminal) < events.indexOf(capture()!));
  }
  const summary = ((capture() ?? complete)?.payload as { fileChanges?: TurnFileChangeSummary } | undefined)?.fileChanges;
  return { events, summary, complete, artifactStore };
}

const SCRIPT = [
  "printf 'one\\nTWO\\nthree\\nfour\\n' > notes.txt", // rewrite: +2 -1
  "sed -i.bak 's/gone 1/GONE 1/' old.txt && rm -f old.txt.bak", // sed -i: +1 -1
  "printf 'a\\nb\\nc\\n' > generated.txt", // generator creates a file: +3
  "rm -f tool.txt", // deletion: -1
  "printf 'ignored\\n' > ignored.log", // ignored: not listed
].join("\n");

function toolCalls(root: string) {
  return [
    { id: "write-1", name: "Write", input: { file_path: join(root, "fromtool.txt"), content: "t1\nt2\n" } },
    { id: "bash-1", name: "Bash", input: { command: SCRIPT, description: "Edit files with the shell" } },
  ];
}

test("the real turn path lists Bash edits next to file-tool edits, once each, and leaves HEAD, index and reflog alone", { timeout: 90_000 }, async (t) => {
  const root = await repo(t);
  const before = await gitBytes(root);
  const { summary, events, complete } = await runTurn(t, root, toolCalls(root));
  assert.ok(summary, `a summary is recorded (events: ${events.map((event) => event.type).join(",")})`);
  assert.equal(summary.shell?.status, "tracked");
  const byPath = new Map(summary.items.map((item) => [basename(item.path), item]));
  assert.deepEqual([...byPath.keys()].sort(), ["fromtool.txt", "generated.txt", "notes.txt", "old.txt", "tool.txt"]);
  const view = (name: string) => {
    const item = byPath.get(name)!;
    return `${item.origin ?? "tool"} +${item.additions} -${item.deletions}`;
  };
  assert.equal(view("fromtool.txt"), "tool +2 -0", "a file-tool edit keeps its own entry and counts, once");
  assert.equal(view("generated.txt"), "shell +3 -0");
  assert.equal(view("notes.txt"), "shell +2 -1");
  assert.equal(view("old.txt"), "shell +1 -1");
  assert.equal(view("tool.txt"), "shell +0 -1");
  assert.equal(summary.files, 5);
  assert.equal(summary.additions, 2 + 3 + 2 + 1);
  assert.equal(summary.deletions, 1 + 1 + 1);
  const after = await gitBytes(root);
  assert.equal(after.head, before.head);
  assert.equal(after.index, before.index, ".git/index is byte-identical");
  assert.equal(after.reflog, before.reflog);
  assert.equal(after.refs, before.refs);
  assert.ok(complete?.turnId);
});

test("the Last turn query adds shell-origin files with their hunks to the checkpoint files, once", { timeout: 90_000 }, async (t) => {
  const root = await repo(t);
  const { events, complete, artifactStore } = await runTurn(t, root, toolCalls(root));
  const result = await readConversationFileChangesFromEvents({
    events,
    messageIds: [],
    targetTurnId: complete!.turnId as TurnId,
    readArtifact: async (uri) => (await artifactStore.readToolResultArtifact({ uri })).content,
    readShellPatch: readShellTreePatch,
  });
  assert.equal(result.shell, "tracked");
  const names = result.items.map((item) => `${basename(item.path)}:${item.origin ?? "tool"}`);
  assert.deepEqual(names, ["fromtool.txt:tool", "generated.txt:shell", "notes.txt:shell", "old.txt:shell", "tool.txt:shell"]);
  assert.equal(result.files, 5);
  const notes = result.items.find((item) => item.path.endsWith("notes.txt"))!;
  assert.deepEqual([notes.additions, notes.deletions], [2, 1]);
  assert.ok(notes.patches.some((hunk) => hunk.lines.includes("-two") && hunk.lines.includes("+TWO")));
  // Without the checkpoints (an old event log) the recorded summary alone still lists every file.
  const fallback = await readConversationFileChangesFromEvents({
    events: events.filter((event) => event.type === SessionEventType.TurnFileChangesCaptured)
      .map(event => ({ ...event, type: SessionEventType.ModelComplete })),
    messageIds: [],
    targetTurnId: complete!.turnId as TurnId,
    readArtifact: async () => {
      throw new Error("no artifacts");
    },
    readShellPatch: readShellTreePatch,
  });
  assert.deepEqual(fallback.items.map((item) => basename(item.path)), ["fromtool.txt", "generated.txt", "notes.txt", "old.txt", "tool.txt"]);
  assert.equal(fallback.items.filter((item) => item.origin === "shell").length, 4);
  assert.ok(fallback.items.find((item) => item.path.endsWith("generated.txt"))!.patches.length > 0);
});

test("a working folder outside Git falls back to file-tool-only edits and says so", { timeout: 90_000 }, async (t) => {
  const folder = await realpath(await mkdtemp(join(tmpdir(), "orvlet-shell-receipt-nogit-")));
  t.after(() => rm(folder, { recursive: true, force: true }));
  await mkdir(join(folder, "sub"));
  const { summary } = await runTurn(t, folder, [
    { id: "write-1", name: "Write", input: { file_path: join(folder, "fromtool.txt"), content: "t1\nt2\n" } },
    { id: "bash-1", name: "Bash", input: { command: "printf 'x\\n' > shell.txt", description: "shell edit" } },
  ]);
  assert.ok(summary);
  assert.deepEqual(summary.items.map((item) => basename(item.path)), ["fromtool.txt"]);
  assert.equal(summary.shell?.status, "unavailable");
  assert.match(summary.shell?.reason ?? "", /not in a Git work tree/u);
});

test("without the port a turn's summary is exactly today's file-tool-only one", { timeout: 90_000 }, async (t) => {
  const root = await repo(t);
  const { summary } = await runTurn(t, root, toolCalls(root), false);
  assert.ok(summary);
  assert.equal(summary.shell, undefined);
  assert.deepEqual(summary.items.map((item) => basename(item.path)), ["fromtool.txt"]);
});

test("a task opened again (cold hydration) shows the shell-origin files in the turn's card", { timeout: 90_000 }, async (t) => {
  const root = await repo(t);
  // A turn with Bash edits only: no file-tool checkpoint exists for it.
  const { events, artifactStore } = await runTurn(t, root, [toolCalls(root)[1]!]);
  const started = events.find((event) => event.type === SessionEventType.TurnStarted);
  const messageId = (started?.payload as { messageId?: string } | undefined)?.messageId;
  assert.ok(messageId, "TurnStarted names the user message");
  const summaries = await buildColdFileChangeSummaries({
    events,
    messageIds: [messageId],
    readArtifact: async (uri) => (await artifactStore.readToolResultArtifact({ uri })).content,
  });
  const summary = summaries.get(messageId);
  assert.ok(summary);
  assert.deepEqual(summary.items.map((item) => `${basename(item.path)}:${item.origin}`), [
    "generated.txt:shell",
    "notes.txt:shell",
    "old.txt:shell",
    "tool.txt:shell",
  ]);
  assert.equal(summary.shell?.status, "tracked");
  assert.equal(summary.files, 4);
});

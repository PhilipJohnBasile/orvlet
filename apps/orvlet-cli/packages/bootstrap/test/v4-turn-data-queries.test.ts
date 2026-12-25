// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/v4-turn-data-queries.test.ts
// Read-only turn data through the real protocol agent (fake desktop Host, scripted model on
// 127.0.0.1, isolated home): per-turn file changes (turn header totals and the
// v4/conversation/fileChanges diff of one turn), transcript paging (v4/conversation/rowsRange
// returning older rows before a row id), and local usage analytics (v4/usage/stats: tokens by
// model, tool activity, sessions and turns) computed from the agent database.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { startProtocolAgent, type ModelStep, type ProtocolAgentHarness } from "./v4-host-harness.ts";

let harness: ProtocolAgentHarness;
const script: ModelStep[] = [];

before(async () => {
  harness = await startProtocolAgent(() => script.shift() ?? { text: "Done." });
});

after(async () => {
  await harness.close();
});

async function newSession(mode = "yolo"): Promise<string> {
  const ack = await harness.host.command("createSession", null, { workspaceId: harness.home.workspace, config: { mode } });
  assert.equal(ack.status, "accepted", JSON.stringify(ack));
  const sessionId = (ack.result as { sessionId: string }).sessionId;
  await harness.host.subscribe(sessionId);
  return sessionId;
}

async function turn(sessionId: string, text: string, steps: ModelStep[], answer: string): Promise<void> {
  script.push(...steps, { text: answer });
  const sent = await harness.host.command("sendText", sessionId, { text });
  assert.equal(sent.status, "accepted", JSON.stringify(sent));
  await harness.host.waitForAnswer(sessionId, answer);
}

function turnHeaders(sessionId: string) {
  return harness.host.rows(sessionId).filter((row) => row.kind === "turnHeader");
}

test("each turn reports its own file changes, and the per-turn diff lists that turn's edits", { timeout: 60_000 }, async () => {
  const sessionId = await newSession();
  const notes = join(harness.home.workspace, "notes.txt");
  const todo = join(harness.home.workspace, "todo.txt");
  await turn(
    sessionId,
    "Create notes",
    [{ toolCall: { name: "Write", arguments: { file_path: notes, content: "alpha\nbeta\ngamma\n" } } }],
    "Notes created.",
  );
  await turn(
    sessionId,
    "Update notes and add a todo",
    [
      { toolCall: { name: "Read", arguments: { file_path: notes } } },
      { toolCall: { name: "Edit", arguments: { file_path: notes, old_string: "beta", new_string: "BETA" } } },
      { toolCall: { name: "Write", arguments: { file_path: todo, content: "one\ntwo\n" } } },
    ],
    "Updated.",
  );
  assert.equal(await readFile(notes, "utf8"), "alpha\nBETA\ngamma\n");

  await harness.host.waitFor(
    () => turnHeaders(sessionId).filter((row) => row.fileChanges).length === 2,
    10_000,
    "file change totals on both turn headers",
  );
  const [first, second] = turnHeaders(sessionId);
  // The temporary project is not a Git work tree: shell edits are reported as not tracked
  // (specs/review-and-diff.md, "Last turn"); the file-tool numbers are unchanged.
  assert.deepEqual(first!.fileChanges, { additions: 3, deletions: 0, files: 1, state: "active", shell: "unavailable" });
  assert.deepEqual(second!.fileChanges, { additions: 3, deletions: 1, files: 2, state: "active", shell: "unavailable" });

  const query = await harness.host.call("v4/conversation/fileChanges", {
    sessionId,
    target: { rowId: second!.rowId, entityId: second!.entityId },
    ...harness.host.casBase(sessionId),
  });
  assert.equal(query.error, undefined, JSON.stringify(query.error));
  const result = query.result as {
    files: number;
    items: Array<{ path: string; additions: number; deletions: number; toolNames: string[]; patches: Array<{ lines: string[] }> }>;
  };
  assert.equal(result.files, 2);
  const byPath = new Map(result.items.map((item) => [item.path.split("/").at(-1), item]));
  assert.deepEqual(
    { additions: byPath.get("notes.txt")!.additions, deletions: byPath.get("notes.txt")!.deletions },
    { additions: 1, deletions: 1 },
  );
  assert.deepEqual(byPath.get("notes.txt")!.toolNames, ["Edit"]);
  const notesLines = byPath.get("notes.txt")!.patches.flatMap((patch) => patch.lines);
  assert.ok(notesLines.includes("-beta") && notesLines.includes("+BETA"), JSON.stringify(notesLines));
  assert.equal(byPath.get("todo.txt")!.additions, 2);
  assert.deepEqual(byPath.get("todo.txt")!.toolNames, ["Write"]);

  // `/session` (specs/model-cost-and-budgets.md): two prompts; one assistant message per model
  // response (a tool call, then the answer; three tool calls, then the answer).
  const usage = await harness.host.call("v4/conversation/usage", { sessionId, sessionDetails: true });
  assert.equal(usage.error, undefined, JSON.stringify(usage.error));
  // The ordinary usage read (the cost badge, /cost) does not read the whole task.
  const plain = await harness.host.call("v4/conversation/usage", { sessionId });
  assert.equal((plain.result as { messageCounts?: unknown }).messageCounts, undefined);
  assert.equal((plain.result as { storagePath?: unknown }).storagePath, undefined);
  assert.deepEqual((usage.result as { messageCounts?: unknown }).messageCounts, { user: 2, assistant: 6 });
  // The agent database file that holds the task, inside the isolated home.
  const storagePath = (usage.result as { storagePath?: string }).storagePath;
  assert.ok(storagePath && storagePath.startsWith(harness.home.home), String(storagePath));
  assert.ok((await stat(storagePath)).isFile());
});

test("older transcript rows are paged in before a row id", { timeout: 60_000 }, async () => {
  const sessionId = await newSession("build");
  for (let index = 1; index <= 3; index += 1) {
    await turn(sessionId, `Page question ${index}`, [], `Page answer ${index}`);
  }
  const all = harness.host.rows(sessionId);
  const lastRowId = Number(all.at(-1)!.rowId);
  const page = await harness.host.call("v4/conversation/rowsRange", { sessionId, beforeRowId: lastRowId, limit: 2 });
  assert.equal(page.error, undefined, JSON.stringify(page.error));
  const first = page.result as { rows: Array<{ rowId: number }>; hasMore: boolean };
  assert.equal(first.rows.length, 2);
  assert.ok(first.rows.every((row) => row.rowId < lastRowId));
  assert.ok(first.rows[0]!.rowId < first.rows[1]!.rowId, "rows come in ascending order");
  assert.equal(first.hasMore, true);
  const older = await harness.host.call("v4/conversation/rowsRange", {
    sessionId,
    beforeRowId: first.rows[0]!.rowId,
    limit: 200,
  });
  const rest = older.result as { rows: Array<{ rowId: number; kind: string; text?: string }>; hasMore: boolean };
  assert.equal(rest.hasMore, false);
  // Together the pages hold every row before the last one, each once.
  const paged = [...rest.rows, ...first.rows].map((row) => row.rowId);
  assert.deepEqual(paged, all.map((row) => Number(row.rowId)).filter((rowId) => rowId < lastRowId));
  assert.equal(rest.rows.find((row) => row.kind === "userInput")?.text, "Page question 1");
  const usage = await harness.host.call("v4/conversation/usage", { sessionId, sessionDetails: true });
  assert.deepEqual((usage.result as { messageCounts?: unknown }).messageCounts, { user: 3, assistant: 3 });
});

test("usage analytics count tokens by model, tool calls and sessions from the agent database", { timeout: 60_000 }, async () => {
  const response = await harness.host.call("v4/usage/stats", { range: "all", timeZone: "UTC" });
  assert.equal(response.error, undefined, JSON.stringify(response.error));
  const stats = response.result as {
    source: string;
    summary: { totalSessions: number; totalTurns: number; toolCallCount: number; totalTokens: number; inputTokens: number; outputTokens: number };
    models: Array<{ modelId: string | null; totalTokens: number; requestCount: number; share: number }>;
    tools: Array<{ toolName: string; callCount: number; errorCount: number }>;
    heatmap: { weeks: unknown[] };
    topTasks?: Array<{ sessionId: string; title: string; totalTokens: number; requestCount: number; errorCount?: number; firstActiveAt?: number; lastActiveAt: number }>;
  };
  assert.equal(stats.source, "agent-db");
  // Two sessions above ran: one with 2 turns and 4 tool calls, one with 3 plain turns.
  assert.ok(stats.summary.totalSessions >= 2, JSON.stringify(stats.summary));
  assert.ok(stats.summary.totalTurns >= 5, JSON.stringify(stats.summary));
  assert.equal(stats.summary.toolCallCount, 4);
  const tools = new Map(stats.tools.map((tool) => [tool.toolName, tool]));
  assert.equal(tools.get("Write")?.callCount, 2);
  assert.equal(tools.get("Edit")?.callCount, 1);
  assert.equal(tools.get("Read")?.callCount, 1);
  assert.ok([...tools.values()].every((tool) => tool.errorCount === 0));
  // The fixture reports 10 input + 5 output tokens for each agent request and 1 + 1 for each side
  // request (session titles). The totals are exactly the sum of the recorded requests.
  const agentRequests = harness.model.turnRequests.length;
  const model = stats.models.find((entry) => entry.modelId === "fixture-model");
  assert.ok(model, JSON.stringify(stats.models));
  const sideRequests = model!.requestCount - agentRequests;
  assert.ok(sideRequests >= 0, JSON.stringify(model));
  assert.equal(stats.summary.inputTokens, agentRequests * 10 + sideRequests);
  assert.equal(stats.summary.outputTokens, agentRequests * 5 + sideRequests);
  assert.equal(model!.totalTokens, stats.summary.totalTokens);
  assert.equal(model!.share, 1);
  assert.ok(stats.heatmap.weeks.length > 0);
  // Top tasks: the two sessions, busiest first, whose tokens add up to the recorded requests.
  const topTasks = stats.topTasks ?? [];
  assert.ok(topTasks.length >= 2, JSON.stringify(topTasks));
  assert.ok(topTasks.every((task, index) => index === 0 || topTasks[index - 1]!.totalTokens >= task.totalTokens));
  assert.equal(
    topTasks.reduce((sum, task) => sum + task.totalTokens, 0),
    stats.summary.totalTokens,
  );
  assert.equal(
    topTasks.reduce((sum, task) => sum + task.requestCount, 0),
    model!.requestCount,
  );
  // Session explorer (row 2426): each task also reports its errors and when its first request began.
  assert.ok(topTasks.every((task) => task.errorCount === 0), JSON.stringify(topTasks));
  assert.ok(topTasks.every((task) => typeof task.firstActiveAt === "number" && task.firstActiveAt <= task.lastActiveAt), JSON.stringify(topTasks));
});

test("a turn's header and fileChanges query include a Bash edit when the project is a Git work tree (row 2027)", { timeout: 60_000 }, async () => {
  const workspace = harness.home.workspace;
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: workspace, encoding: "utf8", env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" } });
  git("init", "-q", "-b", "main");
  git("add", ".");
  git("-c", "user.email=t@example.com", "-c", "user.name=T", "commit", "-q", "-m", "init", "--allow-empty");
  const head = git("rev-parse", "HEAD");
  const index = await readFile(join(workspace, ".git", "index"));
  const sessionId = await newSession();
  await turn(
    sessionId,
    "Generate a file with the shell",
    [{ toolCall: { name: "Bash", arguments: { command: "printf 'x\\ny\\n' > shell-made.txt", description: "Generate a file" } } }],
    "Generated.",
  );
  await harness.host.waitFor(() => turnHeaders(sessionId).some((row) => row.fileChanges), 10_000, "shell-made file changes on the turn header");
  const header = turnHeaders(sessionId).find((row) => row.fileChanges)!;
  assert.deepEqual(header.fileChanges, { additions: 2, deletions: 0, files: 1, state: "active", shell: "tracked", shellFiles: 1 });
  // Shell tracking publishes its receipt after the header update, so the CAS base is only
  // current once the revision stops moving; a real client re-syncs on proto.staleRevision.
  let lastRevision = -1;
  let stableReads = 0;
  for (let attempt = 0; attempt < 50 && stableReads < 3; attempt += 1) {
    const revision = harness.host.casBase(sessionId).baseRevision;
    stableReads = revision === lastRevision ? stableReads + 1 : 0;
    lastRevision = revision;
    if (stableReads < 3) await new Promise((done) => setTimeout(done, 100));
  }
  assert.ok(stableReads >= 3, "the conversation revision settled after shell tracking");
  const query = await harness.host.call("v4/conversation/fileChanges", {
    sessionId,
    target: { rowId: header.rowId, entityId: header.entityId },
    ...harness.host.casBase(sessionId),
  });
  assert.equal(query.error, undefined, JSON.stringify(query.error));
  const result = query.result as { shell?: string; items: Array<{ path: string; origin?: string; additions: number; patches: Array<{ lines: string[] }> }> };
  assert.equal(result.shell, "tracked", JSON.stringify(query.result));
  assert.equal(result.items.length, 1);
  assert.equal(result.items[0]!.path.split("/").at(-1), "shell-made.txt");
  assert.equal(result.items[0]!.origin, "shell");
  assert.deepEqual(result.items[0]!.patches.flatMap((patch) => patch.lines), ["+x", "+y"]);
  assert.equal(git("rev-parse", "HEAD"), head, "HEAD is unchanged");
  assert.deepEqual(await readFile(join(workspace, ".git", "index")), index, ".git/index is byte-identical");
});

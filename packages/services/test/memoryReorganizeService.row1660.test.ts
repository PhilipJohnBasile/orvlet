// Run with: pnpm exec tsx --test packages/services/test/memoryReorganizeService.row1660.test.ts
// Row 1660 (specs/memory-reorganize.md, "Host and Settings"): the Host job derives the CLI's memory
// folder, reads only the chosen tasks, refuses a task hidden from memory, drops an entry naming an
// excluded phrase, reports its phases, and cancel, accept and discard go through the service.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { resolveProjectMemoryRoot } from "../../../apps/orvlet-cli/packages/core/src/memory/project-root.ts";
import { createMemoryReorganizeHost } from "../src/memory/memoryReorganizeService.ts";
import { createMemoryService } from "../src/memory/memoryService.ts";
import { projectMemoryDir } from "../src/memory/projectHistoryHost.ts";
import { assistantMessage, createFakeHistoryAgent, SELECTION, userMessage } from "./historyHostFakes.ts";

const sessions = [
  { sessionId: "task-1", title: "Fix flaky upload test", createdAt: 1, updatedAt: 10, messages: [userMessage("u1", "the upload test is flaky; we run tests with pnpm test", 1), assistantMessage([{ type: "text", text: "Fixed the race." }])] },
  { sessionId: "task-2", title: "Add retry", createdAt: 2, updatedAt: 20, messages: [userMessage("u2", "uploads retry three times", 2)] },
  { sessionId: "task-3", title: "Payroll notes", createdAt: 3, updatedAt: 30, messages: [userMessage("u3", "private payroll numbers", 3)] },
  { sessionId: "child", title: "child", createdAt: 4, updatedAt: 40, sessionKind: "subagent_child", messages: [] },
];

async function fixture(t: test.TestContext, replies: string[]) {
  const dataRoot = await mkdtemp(join(tmpdir(), "orvlet-reorg-host-"));
  t.after(() => rm(dataRoot, { recursive: true, force: true }));
  const target = { workspacePath: join(dataRoot, "project") };
  const memoryDir = projectMemoryDir(dataRoot, target);
  await mkdir(memoryDir, { recursive: true });
  await writeFile(join(memoryDir, "tests-before-commit.md"), "---\nname: tests-before-commit\ndescription: \"Run tests\"\n---\n\nRun pnpm test before committing.\n");
  await writeFile(join(memoryDir, "MEMORY.md"), "- [tests-before-commit](tests-before-commit.md) — Run tests\n");
  await writeFile(
    join(memoryDir, ".memory-state.json"),
    JSON.stringify({ version: 1, usage: {}, consolidationLog: [], revision: 1, exclusions: [{ id: "x1", kind: "task", taskId: "task-3", createdAt: 1 }, { id: "x2", kind: "phrase", phrase: "release train", createdAt: 1 }] }),
  );
  const agent = createFakeHistoryAgent(sessions, replies);
  const host = createMemoryReorganizeHost({ agent: agent as never, dataRoot: () => dataRoot, readSelection: async () => SELECTION });
  const service = createMemoryService({ reorganize: host });
  return { dataRoot, target, memoryDir, agent, service };
}

async function settle(service: ReturnType<typeof createMemoryService>, target: { workspacePath: string }) {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const state = await service.getMemoryReorganize(target);
    if (state && state.status !== "reading" && state.status !== "asking-model") return state;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("job did not settle");
}

const REPLY = JSON.stringify({
  memories: [
    { name: "test-command", description: "Run pnpm test", type: "feedback", body: "Run pnpm test before committing.", sources: ["task-1"], from: ["tests-before-commit"] },
    { name: "upload-retry", description: "Uploads retry", type: "project", body: "Uploads retry three times.", sources: ["task-2"], from: [] },
    { name: "release-train", description: "Release train", type: "project", body: "The release train leaves Friday.", sources: ["task-1"], from: [] },
  ],
});

test("the Host derives the CLI's memory folder", () => {
  for (const target of [{ workspacePath: "/Users/me/My Project" }, { workspacePath: "/srv/app", workspaceIdentity: "remote:box:/srv/app" }]) {
    assert.equal(projectMemoryDir("/data", target), resolveProjectMemoryRoot({ cliStorageRoot: "/data/cli", ...target }));
  }
});

test("the picker lists saved main tasks and marks hidden ones; a hidden task is refused", async (t) => {
  const { target, service } = await fixture(t, []);
  const tasks = await service.listReorganizeTasks(target);
  assert.deepEqual(tasks.map((task) => [task.taskId, task.hidden]), [["task-3", true], ["task-2", false], ["task-1", false]]);
  await assert.rejects(() => service.startMemoryReorganize({ ...target, taskIds: ["task-3"] }), /hidden from memory/u);
  await assert.rejects(() => service.startMemoryReorganize({ ...target, taskIds: ["child"] }), /not a saved task/u);
  await assert.rejects(() => service.startMemoryReorganize({ ...target, taskIds: [] }), /at least one/u);
});

test("a job reads only the chosen tasks, drops an excluded phrase, and accepting one entry writes only it", async (t) => {
  const { target, memoryDir, agent, service } = await fixture(t, [REPLY]);
  const before = await readFile(join(memoryDir, "tests-before-commit.md"), "utf8");
  const started = await service.startMemoryReorganize({ ...target, taskIds: ["task-1", "task-2"], instructions: "keep it short" });
  assert.equal(started.status, "reading");
  const done = await settle(service, target);
  assert.equal(done.status, "ready", done.error);
  assert.equal(done.model, "local/qwen3-4b");
  assert.deepEqual(agent.calls.readSession.map((call) => call.sessionId).sort(), ["task-1", "task-2"]);
  // No tools are offered and the model sees the task text, not other tasks.
  const request = agent.calls.generate[0]!;
  assert.equal(request.tools, undefined);
  assert.match(JSON.stringify(request.messages), /upload test is flaky/u);
  assert.doesNotMatch(JSON.stringify(request.messages), /payroll/u);
  const names = done.candidate!.memories.map((memory) => memory.name);
  assert.deepEqual(names, ["test-command", "upload-retry"], "the release-train entry names an excluded phrase");
  assert.equal(await readFile(join(memoryDir, "tests-before-commit.md"), "utf8"), before, "memory is unchanged until Accept");
  const retry = done.candidate!.diff.find((entry) => entry.name === "upload-retry")!;
  const result = await service.acceptMemoryReorganize({ ...target, jobId: done.candidate!.jobId, entryIds: [retry.id] });
  assert.deepEqual(result, { written: ["upload-retry"], archived: [] });
  assert.equal(await readFile(join(memoryDir, "tests-before-commit.md"), "utf8"), before);
  assert.match(await readFile(join(memoryDir, "MEMORY.md"), "utf8"), /upload-retry\.md/u);
  assert.equal(await service.getMemoryReorganize(target), null, "the candidate is gone after Accept");
});

test("cancel leaves no candidate; discard deletes one; a finished candidate is found again", async (t) => {
  const { target, memoryDir, agent, service } = await fixture(t, [REPLY, REPLY]);
  const release = agent.holdNextReply();
  await service.startMemoryReorganize({ ...target, taskIds: ["task-1"] });
  for (let attempt = 0; attempt < 200 && (await service.getMemoryReorganize(target))?.status !== "asking-model"; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  await assert.rejects(() => service.startMemoryReorganize({ ...target, taskIds: ["task-1"] }), /already running/u);
  await service.cancelMemoryReorganize(target);
  release();
  assert.equal((await settle(service, target)).status, "cancelled");
  const candidates = join(memoryDir, "..", ".memory-candidates");
  assert.deepEqual(await readdir(candidates).catch(() => []), []);
  await service.startMemoryReorganize({ ...target, taskIds: ["task-1"] });
  const ready = await settle(service, target);
  assert.equal(ready.status, "ready");
  // A new Host (after a restart) offers the same candidate.
  const restarted = createMemoryService({
    reorganize: createMemoryReorganizeHost({ agent: agent as never, dataRoot: () => join(memoryDir, "..", "..", "..", "..", ".."), readSelection: async () => SELECTION }),
  });
  assert.equal((await restarted.getMemoryReorganize(target))?.candidate?.jobId, ready.candidate!.jobId);
  await service.discardMemoryReorganize({ ...target, jobId: ready.candidate!.jobId });
  assert.deepEqual(await readdir(candidates), []);
});

test("without the Host job the methods say it is unavailable", async () => {
  await assert.rejects(() => createMemoryService().listReorganizeTasks({ workspacePath: "/w" }), /available for memories on this Mac/u);
});

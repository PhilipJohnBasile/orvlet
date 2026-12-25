// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/memory-review-runtime.test.ts
// A running task follows memory revisions (specs/memory-review-corrections.md): its index and pinned
// memories reload and revoked recalled blocks leave its live history at the next turn; an unreadable
// state file fails closed; the Settings review facade refuses foreign folders and applies edits,
// deletions, exclusions and restores; temporary chats and memory off get none of it.
import assert from "node:assert/strict";
import { mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import test from "node:test";
import { createMessageHistory } from "../src/agent/message-history.ts";
import { buildMemoryView, recalledBlockInput } from "../src/memory/memory-views.ts";
import { formatRecalledMemoryBlock } from "../src/memory/recall-format.ts";
import { reviewProjectMemoryFolder, reviseProjectMemoryFolder } from "../src/memory/review-facade.ts";
import { addMemoryExclusion, deleteMemories, editMemoryByUser, supersedeMemories } from "../src/memory/store-revisions.ts";
import { memoryNamesInContext } from "../src/runtime/helpers/project-memory-auto-recall.ts";
import { refreshProjectMemoryContext } from "../src/runtime/helpers/project-memory-freshness.ts";
import { resolveEnabledProjectMemoryRoot } from "../src/runtime/helpers/project-memory.ts";
import { loadProjectMemoryIndexContent } from "../src/runtime/methods/context.ts";
import { memoryTools, reviewFixture, type ReviewFixture } from "./memory-review-harness.ts";

function fakeRuntime(fx: ReviewFixture, clock: { now: number }) {
  return {
    memoryRoot: fx.memoryRoot as string | undefined,
    fileSystemPort: fx.fileSystem,
    memoryIndexContent: undefined as string | undefined,
    memoryPinnedContent: undefined as string | undefined,
    messageHistory: createMessageHistory(),
    readFileState: new Map(),
    logger: undefined,
    now: () => new Date(clock.now),
  };
}

async function block(fx: ReviewFixture, name: string): Promise<string> {
  const store = fx.store();
  const record = (await store.get(name))!;
  return formatRecalledMemoryBlock(recalledBlockInput(record, buildMemoryView([record], []), { nowMs: Date.now() }));
}

test("a running task reloads its memory context and redacts revoked recalled blocks at its next turn", async () => {
  const fx = await reviewFixture();
  try {
    const tools = memoryTools(fx);
    await tools.call("MemoryRetain", { name: "tokyo-trip", description: "Trip to Tokyo", content: "Offsite at the Shibuya studio." });
    await tools.call("MemoryRetain", { name: "reply-tone", description: "Reply tone", content: "Short, friendly replies." });
    await tools.call("MemoryRetain", { name: "deploy-order", description: "Deploy order", content: "Staging first." });
    const clock = { now: Date.now() };
    const runtime = fakeRuntime(fx, clock);
    runtime.memoryIndexContent = await loadProjectMemoryIndexContent(runtime as never, fx.memoryRoot);
    runtime.messageHistory.addAttachment("relevant_memory", `Recalled automatically.\n${await block(fx, "tokyo-trip")}`);
    runtime.messageHistory.addToolResult("call-1", "MemoryRecall", `<recalled_memories query="tone" count="2">\n${await block(fx, "reply-tone")}\n${await block(fx, "deploy-order")}\n</recalled_memories>`, true);
    assert.equal(await refreshProjectMemoryContext(runtime as never, { justInitialized: true }), "recorded");
    assert.equal(await refreshProjectMemoryContext(runtime as never), "unchanged", "nothing changed: no reload");
    assert.deepEqual([...memoryNamesInContext(runtime as never)].sort(), ["deploy-order", "reply-tone", "tokyo-trip"]);

    // Settings (another store over the same folder) deletes one memory and corrects another.
    await deleteMemories(fx.store(), ["tokyo-trip"]);
    await editMemoryByUser(fx.store(), "reply-tone", { body: "Detailed replies with examples." });
    assert.equal(await refreshProjectMemoryContext(runtime as never), "reloaded");
    assert.doesNotMatch(runtime.memoryIndexContent ?? "", /tokyo-trip/u, "the index reloaded without the deleted memory");
    const history = runtime.messageHistory.borrowReadOnlyRuntimeEntries();
    const texts = history.map((entry) => ("kind" in entry && entry.kind === "attachment" ? entry.content : String((entry as { message: { content: unknown } }).message.content)));
    const joined = texts.join("\n");
    assert.doesNotMatch(joined, /Shibuya/u, "the deleted memory left the live history");
    assert.match(joined, /<recalled_memory_revoked name="tokyo-trip">This memory was deleted, replaced or hidden by the user/u);
    assert.match(joined, /<recalled_memory_revoked name="reply-tone">This memory changed after it was recalled/u);
    assert.doesNotMatch(joined, /Short, friendly replies/u);
    assert.match(joined, /<recalled_memory name="deploy-order"/u, "an unchanged memory stays");
    assert.deepEqual([...memoryNamesInContext(runtime as never)], ["deploy-order"], "automatic recall may bring the current version back");

    // A new local date reloads the labels; memory turned off skips everything.
    clock.now += 86_400_000;
    assert.equal(await refreshProjectMemoryContext(runtime as never), "reloaded");
    runtime.memoryRoot = undefined;
    assert.equal(await refreshProjectMemoryContext(runtime as never), "skipped");
  } finally {
    await fx.cleanup();
  }
});

test("a restored task's hydrated history is checked again even when the revision did not change", async () => {
  const fx = await reviewFixture();
  try {
    await memoryTools(fx).call("MemoryRetain", { name: "old-plan", description: "Old plan", content: "Ship on Friday." });
    const oldBlock = await block(fx, "old-plan");
    await supersedeMemories(fx.store(), { by: "new-plan", names: ["old-plan"] });
    const runtime = fakeRuntime(fx, { now: Date.now() });
    assert.equal(await refreshProjectMemoryContext(runtime as never, { justInitialized: true }), "recorded");
    // A resume replaces the history with what the session store kept (the old tool result).
    runtime.messageHistory = createMessageHistory();
    runtime.messageHistory.addToolResult("call-9", "MemoryRecall", oldBlock, true);
    assert.equal(await refreshProjectMemoryContext(runtime as never), "reloaded");
    const content = (runtime.messageHistory.borrowReadOnlyRuntimeEntries()[0] as { message: { content: string } }).message.content;
    assert.match(content, /<recalled_memory_revoked name="old-plan">/u);
  } finally {
    await fx.cleanup();
  }
});

test("an unreadable state file fails closed: no index, no recall, no writes", async () => {
  const fx = await reviewFixture();
  try {
    const tools = memoryTools(fx);
    await tools.call("MemoryRetain", { name: "secret-topic", description: "Topic", content: "Something the user hid." });
    await writeFile(join(fx.memoryRoot, ".memory-state.json"), "{ not json");
    const runtime = fakeRuntime(fx, { now: Date.now() });
    assert.equal(await loadProjectMemoryIndexContent(runtime as never, fx.memoryRoot), undefined);
    const recalled = await tools.call("MemoryRecall", { query: "topic" });
    assert.equal(recalled.output?.status, "failed");
    assert.match(recalled.output!.text, /not readable/u);
    const saved = await tools.call("MemoryRetain", { name: "other", description: "Other", content: "x" });
    assert.equal(saved.output?.status, "failed");
    assert.equal(await readFile(join(fx.memoryRoot, ".memory-state.json"), "utf8"), "{ not json", "the file was not overwritten");
  } finally {
    await fx.cleanup();
  }
});

test("Settings review lists summaries, time labels and source traces, and applies the user's revisions", async () => {
  const fx = await reviewFixture();
  try {
    const folderId = basename(dirname(fx.memoryRoot));
    const tools = memoryTools(fx, { sessionId: "task-a", approve: true });
    await tools.call("MemoryRetain", { name: "tokyo-trip", description: "Trip to Tokyo", content: "Offsite in Tokyo.", eventStart: "2026-11-02", eventEnd: "2026-11-09", layer: "pinned" });
    await tools.call("MemoryRetain", { name: "indent-spaces", description: "Indentation", content: "Two spaces.", type: "feedback" });
    await tools.call("MemoryRetain", { name: "indent-tabs", description: "Indentation", content: "Tabs.", type: "feedback", supersedes: ["indent-spaces"] });
    const now = () => Date.parse("2026-11-13T09:00:00Z");
    const review = await reviewProjectMemoryFolder({ fileSystem: fx.fileSystem, cliStorageRoot: fx.cliRoot, folderId, now, timeZone: "UTC" });
    const trip = review.memories.find((entry) => entry.name === "tokyo-trip")!;
    assert.equal(review.today, "2026-11-13");
    assert.deepEqual(trip.event, { start: "2026-11-02", end: "2026-11-09", state: "past", label: "past: ended 2026-11-09 (4 days ago)" });
    assert.equal(trip.originTaskId, "task-a");
    assert.equal(trip.author, "model");
    assert.equal(trip.pinned, true);
    assert.deepEqual(review.memories.find((entry) => entry.name === "indent-tabs")!.supersedes, ["indent-spaces"]);
    assert.deepEqual(review.replaced.map((entry) => [entry.name, entry.supersededBy]), [["indent-spaces", "indent-tabs"]]);

    const edited = await reviseProjectMemoryFolder({
      fileSystem: fx.fileSystem,
      cliStorageRoot: fx.cliRoot,
      folderId,
      revision: { action: "edit", name: "tokyo-trip", description: "Tokyo offsite (done)" },
    });
    assert.match(edited.message, /Saved your changes to tokyo-trip/u);
    const tripFile = await readFile(join(fx.memoryRoot, "tokyo-trip.md"), "utf8");
    assert.match(tripFile, /editedBy: user/u);
    assert.match(tripFile, /pinnedBy: user/u, "the user's own edit keeps their pin approval");
    assert.match(await readFile(join(fx.memoryRoot, "MEMORY.md"), "utf8"), /\(tokyo-trip\.md\) — Tokyo offsite \(done\)/u);

    const restored = await reviseProjectMemoryFolder({ fileSystem: fx.fileSystem, cliStorageRoot: fx.cliRoot, folderId, revision: { action: "restore", name: "indent-spaces" } });
    assert.match(restored.message, /Restored indent-spaces/u);
    assert.doesNotMatch(await readFile(join(fx.memoryRoot, "indent-spaces.md"), "utf8"), /supersededBy/u);

    await reviseProjectMemoryFolder({ fileSystem: fx.fileSystem, cliStorageRoot: fx.cliRoot, folderId, revision: { action: "exclude", exclusion: { kind: "task", taskId: "task-a" } } });
    const hidden = await reviewProjectMemoryFolder({ fileSystem: fx.fileSystem, cliStorageRoot: fx.cliRoot, folderId });
    assert.ok(hidden.memories.filter((entry) => entry.originTaskId === "task-a").every((entry) => entry.status === "hidden" && entry.hiddenBy?.kind === "task"));
    const exclusionId = hidden.exclusions.find((exclusion) => exclusion.kind === "task")!.id;
    await reviseProjectMemoryFolder({ fileSystem: fx.fileSystem, cliStorageRoot: fx.cliRoot, folderId, revision: { action: "removeExclusion", exclusionId } });

    const deleted = await reviseProjectMemoryFolder({ fileSystem: fx.fileSystem, cliStorageRoot: fx.cliRoot, folderId, revision: { action: "delete", names: ["tokyo-trip"] } });
    assert.match(deleted.message, /Deleted tokyo-trip permanently/u);
    const after = await reviewProjectMemoryFolder({ fileSystem: fx.fileSystem, cliStorageRoot: fx.cliRoot, folderId });
    assert.ok(!after.memories.some((entry) => entry.name === "tokyo-trip"));
    assert.ok(after.exclusions.some((exclusion) => exclusion.kind === "deleted" && exclusion.label === 'Deleted memory "tokyo-trip"'));
    assert.ok(after.revision > review.revision);
  } finally {
    await fx.cleanup();
  }
});

test("the review refuses anything but a plain project memory folder under the CLI storage root", async () => {
  const fx = await reviewFixture();
  try {
    const input = { fileSystem: fx.fileSystem, cliStorageRoot: fx.cliRoot };
    for (const folderId of ["../memory", "project", ".hidden-0123456789abcdef", "x/y-0123456789abcdef", "missing-0123456789abcdef"]) {
      await assert.rejects(reviewProjectMemoryFolder({ ...input, folderId }), /not a project memory folder|no memory folder/u, folderId);
    }
    const outside = join(fx.base, "outside", "memory");
    await mkdir(outside, { recursive: true });
    const linked = join(fx.cliRoot, "memories", "projects", "linked-0123456789abcdef");
    await symlink(dirname(outside), linked);
    await assert.rejects(reviewProjectMemoryFolder({ ...input, folderId: "linked-0123456789abcdef" }), /link to somewhere else/u);
  } finally {
    await fx.cleanup();
  }
});

test("concurrent state updates in one process keep every exclusion and revision step", async () => {
  const fx = await reviewFixture();
  try {
    const phrases = Array.from({ length: 12 }, (_, index) => `topic number ${index}`);
    await Promise.all(phrases.map((phrase) => addMemoryExclusion(fx.store(), { kind: "phrase", phrase })));
    const state = await fx.store().readState();
    assert.deepEqual(state.exclusions.map((exclusion) => (exclusion.kind === "phrase" ? exclusion.phrase : "")).sort(), [...phrases].sort());
    assert.equal(state.revision, phrases.length);
  } finally {
    await fx.cleanup();
  }
});

test("temporary chats, subagents and memory off have no memory root, so no labels, refresh or review run", () => {
  const base = { memory: { enabled: true, cliStorageRoot: "/tmp/cli" } };
  assert.ok(resolveEnabledProjectMemoryRoot(base as never, "/work/p"));
  assert.equal(resolveEnabledProjectMemoryRoot({ memory: { ...base.memory, enabled: false } } as never, "/work/p"), undefined, "temporary chat / Settings off");
  assert.equal(resolveEnabledProjectMemoryRoot({ ...base, memory: { ...base.memory, taskEnabled: false } } as never, "/work/p"), undefined, "task switch off");
  assert.equal(resolveEnabledProjectMemoryRoot({ ...base, taskType: "subagent" } as never, "/work/p"), undefined, "subagent");
});

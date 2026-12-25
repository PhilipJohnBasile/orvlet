// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/memory-review-corrections.test.ts
// Corrections, contradictions, exclusions and permanent deletion (specs/memory-review-corrections.md)
// through the real memory tools and file store on a temporary folder.
import assert from "node:assert/strict";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { buildMemoryExtractionPrompt } from "../src/memory/extraction.ts";
import { buildMemoryView } from "../src/memory/memory-views.ts";
import { consolidateMemoryStore } from "../src/memory/consolidation-apply.ts";
import { addMemoryExclusion, deleteMemories, removeMemoryExclusion } from "../src/memory/store-revisions.ts";
import { buildProjectMemoryIndexView } from "../src/runtime/helpers/project-memory-index-view.ts";
import { createMessageHistory } from "../src/agent/message-history.ts";
import { recallRelevantMemories } from "../src/runtime/helpers/project-memory-auto-recall.ts";
import { loadPinnedMemoryContent } from "../src/runtime/helpers/project-memory-context.ts";
import { lastChangeId, memoryTools, reviewFixture } from "./memory-review-harness.ts";

test("correcting a preference with supersedes replaces it in every view, and Undo brings it back", async () => {
  const fx = await reviewFixture();
  try {
    const tools = memoryTools(fx);
    await tools.call("MemoryRetain", { name: "indent-spaces", description: "Indentation preference", content: "The user prefers two spaces for indentation.", type: "feedback" });
    const corrected = await tools.call("MemoryRetain", {
      name: "indent-tabs",
      description: "Indentation preference",
      content: "The user prefers tabs for indentation.",
      type: "feedback",
      supersedes: ["indent-spaces"],
    });
    assert.equal(corrected.output?.status, "success", corrected.output?.text);
    assert.match(corrected.output!.text, /replaces indent-spaces/u);
    const change = tools.events.filter((event) => event.type === "memory_changed").at(-1)!;
    assert.equal((change.payload as { summary: string }).summary, "Memory corrected: indent-tabs, indent-spaces");

    const index = await readFile(join(fx.memoryRoot, "MEMORY.md"), "utf8");
    assert.match(index, /indent-tabs\.md/u);
    assert.doesNotMatch(index, /indent-spaces\.md/u);
    const archived = await readFile(join(fx.memoryRoot, "archive", "indent-spaces.md"), "utf8");
    assert.match(archived, /supersededBy: indent-tabs/u);
    assert.match(await readFile(join(fx.memoryRoot, "indent-tabs.md"), "utf8"), /supersedes:\n\s+- indent-spaces/u);
    const recalled = await tools.call("MemoryRecall", { query: "indentation preference" });
    assert.match(recalled.output!.text, /name="indent-tabs"/u);
    assert.doesNotMatch(recalled.output!.text, /two spaces/u, "the corrected preference is not recalled");
    assert.ok((await fx.store().readState()).revision > 0, "running tasks see a new revision");

    // Reversible: Undo restores the old preference and archives the correction.
    await fx.store().undoChange(lastChangeId(tools.events));
    assert.match(await readFile(join(fx.memoryRoot, "indent-spaces.md"), "utf8"), /two spaces/u);
    assert.ok(!(await readdir(fx.memoryRoot)).includes("indent-tabs.md"));
    assert.match(await readFile(join(fx.memoryRoot, "MEMORY.md"), "utf8"), /indent-spaces\.md/u);
  } finally {
    await fx.cleanup();
  }
});

test("possible contradictions are marked in the index, recall and MemoryReflect, naming the newer memory", async () => {
  const fx = await reviewFixture();
  try {
    const clock = { now: Date.UTC(2026, 9, 1) };
    const store = fx.store(fx.memoryRoot, () => clock.now);
    await store.retain({ name: "reply-length-short", description: "Preferred reply length", content: "Keep replies to one short paragraph.", type: "feedback" });
    await new Promise((resolve) => setTimeout(resolve, 20));
    await store.retain({ name: "reply-length-detailed", description: "Preferred reply length", content: "Give detailed replies with examples.", type: "feedback" });
    const index = await readFile(join(fx.memoryRoot, "MEMORY.md"), "utf8");
    const view = await buildProjectMemoryIndexView(fx.fileSystem, fx.memoryRoot, index, clock.now);
    assert.match(view, /\(reply-length-short\.md\) — Preferred reply length \[possibly outdated: see newer reply-length-detailed\]/u);
    assert.doesNotMatch(view, /\(reply-length-detailed\.md\)[^\n]*possibly outdated/u);
    const tools = memoryTools(fx);
    const recalled = await tools.call("MemoryRecall", { query: "reply length" });
    assert.match(recalled.output!.text, /name="reply-length-short"[^>]*contradicted_by="reply-length-detailed"/u);
    assert.match(recalled.output!.text, /Possibly contradicted by the newer memory reply-length-detailed/u);
    const reflect = await tools.call("MemoryReflect", { focus: "conflicts" });
    assert.match(reflect.output!.text, /reply-length-detailed vs reply-length-short \(newer: reply-length-detailed\)|reply-length-short vs reply-length-detailed \(newer: reply-length-detailed\)/u);
    assert.ok(await store.get("reply-length-short"), "nothing was changed automatically");
  } finally {
    await fx.cleanup();
  }
});

test("a phrase exclusion hides memories from every view and refuses writes until the user removes it", async () => {
  const fx = await reviewFixture();
  try {
    const tools = memoryTools(fx);
    await memoryTools(fx, { approve: true }).call("MemoryRetain", {
      name: "health-note",
      description: "Health context",
      content: "The user has back pain and prefers standing meetings.",
      type: "user",
      layer: "pinned",
    });
    assert.match((await loadPinnedMemoryContent({ fileSystemPort: fx.fileSystem }, fx.memoryRoot)) ?? "", /health-note/u, "pinned before the exclusion");
    await tools.call("MemoryRetain", { name: "deploy-order", description: "Deploy order", content: "Staging first, then production.", type: "project" });
    const excluded = await tools.call("MemoryEdit", { action: "exclude", phrase: "Back  pain" });
    assert.equal(excluded.output?.status, "success");
    assert.deepEqual(tools.asked, [], "excluding asks nothing: it only hides");
    const state = await fx.store().readState();
    assert.deepEqual(state.exclusions.map((exclusion) => exclusion.kind === "phrase" && exclusion.phrase), ["Back pain"]);

    const index = await readFile(join(fx.memoryRoot, "MEMORY.md"), "utf8");
    const view = await buildProjectMemoryIndexView(fx.fileSystem, fx.memoryRoot, index, Date.now());
    assert.doesNotMatch(view, /health-note/u);
    assert.match(view, /deploy-order/u);
    const recalled = await tools.call("MemoryRecall", { query: "back pain standing meetings" });
    assert.doesNotMatch(recalled.output!.text, /health-note/u);
    assert.equal(await loadPinnedMemoryContent({ fileSystemPort: fx.fileSystem }, fx.memoryRoot), undefined, "a hidden pinned memory is not loaded");
    const autoRecall = () =>
      recallRelevantMemories(
        {
          config: { memory: { autoRecall: true } },
          memoryRoot: fx.memoryRoot,
          fileSystemPort: fx.fileSystem,
          memoryPinnedContent: undefined,
          messageHistory: createMessageHistory(),
          sessionId: "session",
        } as never,
        { message: "Any advice for my back pain during standing meetings?", external: false, modelOnly: false, privateShell: false, shellOnly: false, traceContext: {} as never },
      );
    assert.equal(await autoRecall(), undefined, "automatic recall skips the hidden memory");
    const refused = await tools.call("MemoryRetain", { name: "posture", description: "Posture", content: "Back pain flares in the afternoon." });
    assert.equal(refused.output?.status, "failed");
    assert.match(refused.output!.text, /asked not to remember anything about "Back pain"/u);
    // A file written around the tools is hidden by the same rule, and is never merged into a shown one.
    await writeFile(join(fx.memoryRoot, "deploy-order-copy.md"), "---\nname: deploy-order-copy\ndescription: Deploy order\nmetadata:\n  type: project\n---\n\nStaging first, then production. Back pain.\n");
    assert.deepEqual((await fx.store().plan()).plan.merges, []);
    const all = await fx.store().list();
    const hidden = buildMemoryView(all, (await fx.store().readState()).exclusions).hidden.map((entry) => entry.record.name).sort();
    assert.deepEqual(hidden, ["deploy-order-copy", "health-note"]);
    const prompt = buildMemoryExtractionPrompt({ manifest: [], messageCount: 2, exclusions: { phrases: 1, deleted: 0 } });
    assert.match(prompt, /The user excluded some topics from memory or deleted some memories/u);
    assert.doesNotMatch(prompt, /Back pain/iu, "the extraction prompt never names an excluded topic");
    assert.doesNotMatch(buildMemoryExtractionPrompt({ manifest: [], messageCount: 2 }), /excluded some topics/u);

    await removeMemoryExclusion(fx.store(), state.exclusions[0]!.id);
    const again = await tools.call("MemoryRecall", { query: "back pain standing meetings" });
    assert.match(again.output!.text, /health-note/u, "removing the exclusion shows the memory again");
    assert.ok((await autoRecall())?.names.includes("health-note"), "and automatic recall finds it again");
  } finally {
    await fx.cleanup();
  }
});

test("a task exclusion hides the task's memories and the text merged from them, and refuses that task's writes", async () => {
  const fx = await reviewFixture();
  try {
    const fromOldTask = memoryTools(fx, { sessionId: "task-old" });
    await fromOldTask.call("MemoryRetain", { name: "vendor-contact", description: "Vendor contact", content: "Contact the vendor through the portal.", type: "reference" });
    await fromOldTask.call("MemoryRetain", { name: "build-cache-a", description: "Build cache", content: "Clear the build cache before release builds. Old task detail: use the night runner.", type: "decision" });
    await memoryTools(fx).call("MemoryRetain", { name: "build-cache-b", description: "Build cache", content: "Clear the build cache before release builds. Old task detail: use the night runner always.", type: "decision", salience: 0.9 });
    const merged = await consolidateMemoryStore(fx.store());
    assert.deepEqual(merged.merged.map((entry) => entry.keep), ["build-cache-b"]);
    const kept = await readFile(join(fx.memoryRoot, "build-cache-b.md"), "utf8");
    assert.match(kept, /Merged from build-cache-a/u);
    assert.match(kept, /mergedFrom:\n\s+- name: build-cache-a\n\s+task: task-old/u);

    await addMemoryExclusion(fx.store(), { kind: "task", taskId: "task-old" });
    const store = fx.store();
    const view = buildMemoryView(await store.list(), (await store.readState()).exclusions);
    assert.deepEqual(view.hidden.map((entry) => entry.record.name), ["vendor-contact"]);
    const shown = view.shown.find((record) => record.name === "build-cache-b")!;
    assert.doesNotMatch(shown.body, /Merged from build-cache-a/u, "text merged from the excluded task is not shown");
    assert.match(shown.body, /Clear the build cache/u);
    const refused = await fromOldTask.call("MemoryRetain", { name: "another", description: "Another note", content: "More from the old task." });
    assert.match(refused.output!.text, /excluded this task as a memory source/u);
  } finally {
    await fx.cleanup();
  }
});

test("deleting a memory removes it and every derived copy, and its content cannot come back", async () => {
  const fx = await reviewFixture();
  try {
    const tools = memoryTools(fx);
    const trip = { name: "tokyo-trip", description: "Trip to Tokyo for the design offsite", content: "The user flies to Tokyo for the design offsite at the Shibuya studio.", type: "project" };
    // Saved before the trip existed: its undo journal never held the trip and must stay.
    await tools.call("MemoryRetain", { name: "deploy-order", description: "Deploy order", content: "Staging first." });
    await tools.call("MemoryRetain", trip);
    await tools.call("MemoryEdit", { action: "forget", name: "tokyo-trip" });
    await tools.call("MemoryRetain", trip);
    await tools.call("MemoryEdit", { action: "forget", name: "tokyo-trip" });
    await tools.call("MemoryRetain", trip);
    assert.deepEqual((await readdir(join(fx.memoryRoot, "archive"))).sort(), ["tokyo-trip-2.md", "tokyo-trip.md"]);
    await writeFile(
      join(fx.memoryRoot, "travel-notes.md"),
      "---\nname: travel-notes\ndescription: Travel notes\nmetadata:\n  type: project\n  mergedFrom:\n    - name: tokyo-trip\n      task: session\n---\n\nBook trains early.\n\nMerged from tokyo-trip (2026-10-01):\nThe Shibuya studio has the offsite.\n",
    );
    await writeFile(
      join(fx.memoryRoot, "archive", "old-travel.md"),
      "---\nname: old-travel\ndescription: Old travel\n---\n\nOld notes.\n\nMerged from travel-notes (2026-10-02):\nBook trains early.\nMerged from tokyo-trip (2026-10-01):\nThe Shibuya studio has the offsite.\n",
    );
    await writeFile(join(fx.memoryRoot, ".memory-vectors.json"), JSON.stringify({ version: 1, identity: "enc", entries: { "tokyo-trip": { hash: "h", vector: [1, 0] }, "deploy-order": { hash: "d", vector: [0, 1] } } }));
    await fx.store().recordRecall(["tokyo-trip", "deploy-order"]);
    const journalsBefore = await readdir(join(fx.memoryRoot, ".memory-undo"));

    // Through the tool, deletion always asks and never offers "always allow".
    const denied = await tools.call("MemoryEdit", { action: "delete", name: "tokyo-trip" });
    assert.equal(denied.result.success, false);
    assert.equal(tools.permissions.length, 1);
    assert.match(tools.permissions[0]!, /^high /u);
    assert.deepEqual(tools.askOptions, ["no-always-allow"]);
    assert.ok((await readdir(fx.memoryRoot)).includes("tokyo-trip.md"), "a denied delete changes nothing");
    const yolo = memoryTools(fx, { mode: "yolo", approve: true });
    const changesBefore = yolo.events.length;
    const deleted = await yolo.call("MemoryEdit", { action: "delete", name: "tokyo-trip" });
    assert.equal(deleted.output?.status, "success", deleted.output?.text);
    assert.deepEqual(yolo.asked, ["MemoryEdit"], "asks even in Full access");
    assert.equal(yolo.events.filter((event) => event.type === "memory_changed").length, changesBefore, "no Undo marker for a deletion");

    const top = await readdir(fx.memoryRoot);
    assert.ok(!top.includes("tokyo-trip.md"));
    assert.deepEqual(await readdir(join(fx.memoryRoot, "archive")), ["old-travel.md"], "both archived copies are gone");
    assert.doesNotMatch(await readFile(join(fx.memoryRoot, "MEMORY.md"), "utf8"), /tokyo-trip/u);
    const vectors = JSON.parse(await readFile(join(fx.memoryRoot, ".memory-vectors.json"), "utf8")) as { entries: Record<string, unknown> };
    assert.deepEqual(Object.keys(vectors.entries), ["deploy-order"]);
    const travel = await readFile(join(fx.memoryRoot, "travel-notes.md"), "utf8");
    assert.doesNotMatch(travel, /Shibuya|tokyo-trip/u, "merged text and its trace are gone");
    assert.match(travel, /Book trains early\./u);
    const oldTravel = await readFile(join(fx.memoryRoot, "archive", "old-travel.md"), "utf8");
    assert.doesNotMatch(oldTravel, /Shibuya/u, "a nested merged section in the archive is gone too");
    assert.match(oldTravel, /Merged from travel-notes/u);
    const journalsAfter = await readdir(join(fx.memoryRoot, ".memory-undo"));
    assert.ok(journalsAfter.length < journalsBefore.length, "journals that held the memory were removed");
    for (const journal of journalsAfter) {
      assert.doesNotMatch(await readFile(join(fx.memoryRoot, ".memory-undo", journal), "utf8"), /Shibuya|tokyo-trip/u);
    }
    assert.ok(journalsAfter.length > 0, "unrelated journals stay");
    const stateText = await readFile(join(fx.memoryRoot, ".memory-state.json"), "utf8");
    assert.doesNotMatch(stateText, /Shibuya|offsite|Tokyo/u, "the deletion keeps hashes, never the text");
    const state = await fx.store().readState();
    assert.equal(state.usage["tokyo-trip"], undefined);
    assert.ok(state.consolidationLog.every((entry) => !entry.names.includes("tokyo-trip")));
    const tombstone = state.exclusions.find((exclusion) => exclusion.kind === "deleted");
    assert.ok(tombstone && tombstone.kind === "deleted" && tombstone.name === "tokyo-trip");

    // Retained conversation text cannot silently bring it back.
    const again = await tools.call("MemoryRetain", { ...trip, name: "tokyo-offsite" });
    assert.equal(again.output?.status, "failed");
    assert.match(again.output!.text, /deleted a memory like this on \d{4}-\d{2}-\d{2}/u);
    assert.doesNotMatch(again.output!.text, /tokyo-trip/u, "the refusal does not name the deleted memory");
    await writeFile(join(fx.memoryRoot, "tokyo-again.md"), "---\nname: tokyo-again\ndescription: Design offsite in Tokyo\n---\n\nThe user flies to Tokyo for the offsite at the Shibuya studio.\n");
    const view = buildMemoryView(await fx.store().list(), state.exclusions);
    assert.ok(view.hidden.some((entry) => entry.record.name === "tokyo-again"), "a paraphrase written around the tools is hidden");
    assert.doesNotMatch(buildMemoryExtractionPrompt({ manifest: [], messageCount: 2, exclusions: { phrases: 0, deleted: 1 } }), /tokyo-trip/u);

    // Running the deletion again is harmless; allowing it again lets it be saved.
    const repeat = await deleteMemories(fx.store(), ["tokyo-trip"]);
    assert.deepEqual(repeat.deleted, []);
    assert.deepEqual(repeat.missing, ["tokyo-trip"]);
    await removeMemoryExclusion(fx.store(), tombstone.id);
    const allowed = await tools.call("MemoryRetain", { ...trip, name: "tokyo-offsite" });
    assert.equal(allowed.output?.status, "success");
  } finally {
    await fx.cleanup();
  }
});

test("exclusions and deletions of one project never touch another project's memory", async () => {
  const fx = await reviewFixture();
  try {
    const trip = { name: "tokyo-trip", description: "Trip to Tokyo", content: "Tokyo offsite at the Shibuya studio in November." };
    await memoryTools(fx).call("MemoryRetain", trip);
    const other = memoryTools(fx, { memoryRoot: fx.otherMemoryRoot });
    await other.call("MemoryRetain", trip);
    await deleteMemories(fx.store(), ["tokyo-trip"]);
    await addMemoryExclusion(fx.store(), { kind: "phrase", phrase: "Shibuya" });
    const recalled = await other.call("MemoryRecall", { query: "Tokyo offsite" });
    assert.match(recalled.output!.text, /name="tokyo-trip"/u, "the other project still recalls its own memory");
    assert.equal((await fx.store(fx.otherMemoryRoot).readState()).exclusions.length, 0);
    const saved = await other.call("MemoryRetain", { name: "tokyo-trip-2", description: "Trip", content: "Shibuya studio offsite in Tokyo." });
    assert.equal(saved.output?.status, "success");
  } finally {
    await fx.cleanup();
  }
});

test("with memory off for the task, delete and exclude touch nothing", async () => {
  const fx = await reviewFixture();
  try {
    await memoryTools(fx).call("MemoryRetain", { name: "keep", description: "Kept", content: "kept body" });
    const off = memoryTools(fx, { memoryRoot: null, approve: true });
    for (const input of [{ action: "delete", name: "keep" }, { action: "exclude", phrase: "kept" }]) {
      const result = await off.call("MemoryEdit", input);
      assert.equal(result.output?.status, "unavailable");
    }
    assert.ok((await readdir(fx.memoryRoot)).includes("keep.md"));
    assert.equal((await fx.store().readState()).exclusions.length, 0);
    await mkdir(join(fx.memoryRoot, "archive"), { recursive: true });
  } finally {
    await fx.cleanup();
  }
});

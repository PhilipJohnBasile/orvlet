// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/memory-sensitive-and-import.test.ts
// specs/memory-sensitive-topics.md (row 1765) and specs/memory-import-export.md (row 1878), through
// the real file memory store, the review facade that Settings uses and the memory tools.
import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import test from "node:test";
import { formatMemoryExport, MEMORY_IMPORT_PROMPT, parseMemoryImport } from "@orvlet/shared/memory-import";
import { memoryTools, reviewFixture } from "./memory-review-harness.ts";
import { classifySensitive, findPersonalIdentifier } from "../src/memory/sensitive.ts";
import { reviewProjectMemoryFolder, reviseProjectMemoryFolder } from "../src/memory/review-facade.ts";
import { MemoryStoreError } from "../src/memory/store.ts";

function folderOf(memoryRoot: string) {
  return basename(dirname(memoryRoot));
}

test("sensitive categories are found by rules and by the writer's own declaration", () => {
  assert.deepEqual(classifySensitive("The user was diagnosed with type 2 diabetes."), ["health"]);
  assert.deepEqual(classifySensitive("Goes to church on Sundays and votes for the Green Party."), ["religion", "politics"]);
  assert.deepEqual(classifySensitive("Prefers tabs over spaces."), []);
  assert.deepEqual(classifySensitive("Prefers short answers.", ["union", "bogus"]), ["union"]);
  assert.deepEqual(classifySensitive("The CI runs a leader election test."), [], "no false positive on an engineering topic");
});

test("government IDs and financial account numbers are recognized, ordinary numbers are not", () => {
  assert.equal(findPersonalIdentifier("SSN 123-45-6789"), "government ID number");
  assert.equal(findPersonalIdentifier("Passport number: X1234567"), "government ID number");
  assert.equal(findPersonalIdentifier("NI number AB 12 34 56 C"), "government ID number");
  assert.equal(findPersonalIdentifier("card 4111 1111 1111 1111"), "financial account number");
  assert.equal(findPersonalIdentifier("IBAN GB82 WEST 1234 5698 7654 32"), "financial account number");
  assert.equal(findPersonalIdentifier("routing number 021000021"), "financial account number");
  assert.equal(findPersonalIdentifier("Build 20261024 took 1234567 ms; port 8080; call 555-123-4567"), undefined);
  assert.equal(findPersonalIdentifier("order 4111 1111 1111 1112"), undefined, "a card-shaped number that fails the checksum");
});

test("by default memory skips sensitive topics, with a reason the model sees", async () => {
  const fx = await reviewFixture();
  try {
    const store = fx.store();
    await assert.rejects(
      store.retain({ name: "diagnosis", description: "Health", content: "The user was diagnosed with diabetes." }),
      (error: unknown) => error instanceof MemoryStoreError && /not saved: it concerns health/u.test(error.message) && /Include sensitive topics/u.test(error.message),
    );
    assert.deepEqual(await readdir(fx.memoryRoot), [], "nothing was written");
    const tools = memoryTools(fx);
    const refused = await tools.call("MemoryRetain", { name: "faith", description: "Faith", content: "The user is Catholic.", type: "user" });
    assert.equal(refused.output?.status, "failed");
    assert.match(refused.output!.text, /not saved/u);
    // The writer's declaration alone is enough, whatever the words.
    const declared = await tools.call("MemoryRetain", { name: "member", description: "Membership", content: "Pays monthly dues to the guild.", sensitive: ["union"] });
    assert.equal(declared.output?.status, "failed");
    assert.equal((await store.list()).length, 0);
  } finally {
    await fx.cleanup();
  }
});

test("with Include sensitive topics on, a sensitive save is stored, flagged and left as a reviewable notice", async () => {
  const fx = await reviewFixture();
  try {
    const folderId = folderOf(fx.memoryRoot);
    const input = { fileSystem: fx.fileSystem, cliStorageRoot: fx.cliRoot, folderId };
    const initial = await reviewProjectMemoryFolder(input);
    assert.equal(initial.includeSensitive, false);
    const on = await reviseProjectMemoryFolder({ ...input, revision: { action: "setIncludeSensitive", enabled: true } });
    assert.match(on.message, /Include sensitive topics is on/u);
    assert.match(on.message, /still never saved/u, "IDs and account numbers stay excluded");

    const tools = memoryTools(fx);
    const saved = await tools.call("MemoryRetain", { name: "diagnosis", description: "Health context", content: "The user has asthma and carries an inhaler.", type: "user" });
    assert.equal(saved.output?.status, "success", saved.output?.text);
    assert.match(saved.output!.text, /sensitive topic \(health\)/u);
    assert.match(await readFile(join(fx.memoryRoot, "diagnosis.md"), "utf8"), /sensitive:\n\s+- health/u);

    const review = await reviewProjectMemoryFolder(input);
    assert.equal(review.includeSensitive, true);
    assert.deepEqual(review.sensitiveNotices.map((notice) => [notice.name, notice.categories]), [["diagnosis", ["health"]]]);
    assert.deepEqual(review.memories.find((memory) => memory.name === "diagnosis")?.sensitive, ["health"]);

    // The user reviews the notice and keeps the memory.
    const noticeId = review.sensitiveNotices[0]!.id;
    const kept = await reviseProjectMemoryFolder({ ...input, revision: { action: "reviewSensitive", ids: [noticeId] } });
    assert.match(kept.message, /Marked 1 sensitive save as reviewed/u);
    assert.deepEqual((await reviewProjectMemoryFolder(input)).sensitiveNotices, []);
    assert.ok(await fx.store().get("diagnosis"), "reviewing does not delete");

    // Government IDs and account numbers are refused even now.
    await assert.rejects(
      fx.store().retain({ name: "ssn", description: "Identity", content: "The user's SSN is 123-45-6789." }),
      /government ID number/u,
    );
    await assert.rejects(fx.store().edit("diagnosis", { body: "Pays with card 4111 1111 1111 1111." }), /financial account number/u);
  } finally {
    await fx.cleanup();
  }
});

test("turning Include sensitive topics off removes the sensitive entries and keeps the rest", async () => {
  const fx = await reviewFixture();
  try {
    const input = { fileSystem: fx.fileSystem, cliStorageRoot: fx.cliRoot, folderId: folderOf(fx.memoryRoot) };
    await reviseProjectMemoryFolder({ ...input, revision: { action: "setIncludeSensitive", enabled: true } });
    const store = fx.store();
    await store.retain({ name: "asthma", description: "Health context", content: "The user has asthma.", type: "user" });
    await store.retain({ name: "church", description: "Faith", content: "The user attends church weekly.", type: "user" });
    await store.retain({ name: "tabs", description: "Indentation", content: "Prefers tabs.", type: "feedback" });
    // A memory saved before this setting existed has no flag; the rules still find it.
    const { writeFile } = await import("node:fs/promises");
    await writeFile(join(fx.memoryRoot, "old-note.md"), "---\nname: old-note\ndescription: Old note\n---\n\nHe has a criminal record from 2010.\n");
    assert.equal((await reviewProjectMemoryFolder(input)).memories.find((memory) => memory.name === "old-note")?.sensitive[0], "criminal");

    const off = await reviseProjectMemoryFolder({ ...input, revision: { action: "setIncludeSensitive", enabled: false } });
    assert.match(off.message, /Removed 3 sensitive memories/u);
    assert.deepEqual((await readdir(fx.memoryRoot)).filter((file) => file.endsWith(".md") && file !== "MEMORY.md"), ["tabs.md"]);
    const after = await reviewProjectMemoryFolder(input);
    assert.equal(after.includeSensitive, false);
    assert.deepEqual(after.sensitiveNotices, []);
    assert.doesNotMatch(await readFile(join(fx.memoryRoot, "MEMORY.md"), "utf8"), /asthma|church|old-note/u, "index lines are gone");
    // And the topic is refused again.
    await assert.rejects(store.retain({ name: "asthma", description: "Health context", content: "The user has asthma." }), /not saved/u);
  } finally {
    await fx.cleanup();
  }
});

test("the import prompt asks for a list and the parser proposes one entry per statement", () => {
  assert.match(MEMORY_IMPORT_PROMPT, /one per line, each starting with "- "/u);
  const parsed = parseMemoryImport(
    [
      "Here is what I remember:",
      "",
      "## About me",
      "- Works as a backend engineer in Berlin",
      "- Prefers short answers",
      "",
      "## Preferences and instructions",
      "1. Always use TypeScript strict mode",
      "",
      "## Projects",
      "- Builds a Rust CLI called foo (since 2025-03)",
      "- Builds a Rust CLI called foo (since 2025-03)",
      "",
      "## Tools",
      "- Uses Linear for tickets",
      "```",
      "- ignored inside a fence",
      "```",
      "- Has asthma",
      "- SSN is 123-45-6789",
      "- password: hunter2hunter2",
    ].join("\n"),
  );
  assert.deepEqual(parsed.proposals.map((proposal) => [proposal.content, proposal.type]), [
    ["Here is what I remember:", "user"],
    ["Works as a backend engineer in Berlin", "user"],
    ["Prefers short answers", "user"],
    ["Always use TypeScript strict mode", "feedback"],
    ["Builds a Rust CLI called foo (since 2025-03)", "project"],
    ["Uses Linear for tickets", "reference"],
    ["Has asthma", "reference"],
    ["SSN is 123-45-6789", "reference"],
    ["password: hunter2hunter2", "reference"],
  ]);
  const flags = (content: string) => parsed.proposals.find((proposal) => proposal.content === content)!.flags.map((flag) => flag.kind);
  assert.deepEqual(flags("Has asthma"), ["sensitive"]);
  assert.deepEqual(flags("SSN is 123-45-6789"), ["identifier"]);
  assert.deepEqual(flags("password: hunter2hunter2"), ["secret"]);
  assert.equal(parsed.truncated, false);
});

test("accepted import entries become memories; refused ones are reported and the rest are saved", async () => {
  const fx = await reviewFixture();
  try {
    const input = { fileSystem: fx.fileSystem, cliStorageRoot: fx.cliRoot, folderId: folderOf(fx.memoryRoot) };
    const result = await reviseProjectMemoryFolder({
      ...input,
      revision: {
        action: "importMemories",
        entries: [
          { description: "Prefers short answers", content: "Prefers short answers", type: "feedback" },
          { description: "Backend engineer", content: "Works as a backend engineer in Berlin", type: "user" },
          { description: "Has asthma", content: "Has asthma" },
          { description: "SSN", content: "SSN is 123-45-6789" },
          { description: "Prefers short answers again", content: "Prefers short answers" },
        ],
      },
    });
    assert.match(result.message, /Saved 2 of 5 imported memories/u);
    assert.match(result.message, /Not saved: "Has asthma": .*sensitive topic/u);
    assert.match(result.message, /Not saved: "SSN": .*government ID number/u);
    assert.match(result.message, /same text already exists/u);
    const stored = await fx.store().list();
    assert.deepEqual(stored.map((record) => [record.name, record.type, record.author]).sort(), [
      ["backend-engineer", "user", "user"],
      ["prefers-short-answers", "feedback", "user"],
    ]);
    // A second import of the same text does not duplicate it.
    const again = await reviseProjectMemoryFolder({ ...input, revision: { action: "importMemories", entries: [{ description: "Backend engineer", content: "Works as a backend engineer in Berlin" }] } });
    assert.match(again.message, /Saved 0 of 1/u);
  } finally {
    await fx.cleanup();
  }
});

test("a project's memory exports as text that the import parser reads back", async () => {
  const fx = await reviewFixture();
  try {
    const store = fx.store(fx.memoryRoot, () => Date.UTC(2026, 9, 24));
    await store.retain({ name: "tabs", description: "Prefers tabs over spaces", content: "Indent with tabs.", type: "feedback" });
    await store.retain({ name: "stack", description: "Uses Postgres 16", content: "The service runs on Postgres 16.", type: "reference" });
    const review = await reviewProjectMemoryFolder({ fileSystem: fx.fileSystem, cliStorageRoot: fx.cliRoot, folderId: folderOf(fx.memoryRoot) });
    const text = formatMemoryExport(review.memories, { projectLabel: "demo", now: new Date(Date.UTC(2026, 9, 24)) });
    assert.match(text, /^# Memory export: demo\nExported 2026-10-24 from Orvlet\. 2 memories\./u);
    assert.match(text, /## Prefers tabs over spaces\n- type: feedback; layer: semantic; updated: \d{4}-\d{2}-\d{2}\n\nIndent with tabs\./u);
    assert.match(text, /## Uses Postgres 16/u);
  } finally {
    await fx.cleanup();
  }
});

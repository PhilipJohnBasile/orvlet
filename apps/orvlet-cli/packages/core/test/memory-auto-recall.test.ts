// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/memory-auto-recall.test.ts
// specs/memory-auto-recall.md: which memories are added to a user turn automatically (the pure
// selection, its keyword bar with request stop words, suffix normalization and length scaling, the
// calibrated similarity threshold, per-memory reasons and the budgets) and the runtime step against
// a real memory folder: the setting and input gates, hybrid recall through a deterministic local
// encoder with query/document purposes, keyword-only fallback when the Host refuses or misses the
// deadline, exclusion of memories already in context, usage counts, the read-only profile, the
// `relevant_memory` reminder and the `memory_recalled` event, and isolation by workspace identity.
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { KnowledgeEmbedResult, KnowledgeSearchPort } from "@orvlet/contracts";
import { NodeFileSystemAdapter } from "../../adapters/src/fs/index.ts";
import { MessageHistoryImpl, createRuntimeToolResultEntry } from "../src/agent/message-history.ts";
import {
  AUTO_RECALL_BODY_CHARACTERS,
  AUTO_RECALL_CUT_NOTE,
  AUTO_RECALL_MAX_CHARACTERS,
  AUTO_RECALL_MAX_MEMORIES,
  autoRecallQueryTerms,
  autoRecallRequiredSharedTerms,
  autoRecallSemanticThreshold,
  autoRecallSummary,
  formatAutoRecallReminder,
  recalledMemoryNamesIn,
  selectAutoRecallMemories,
} from "../src/memory/auto-recall.ts";
import { AUTO_RECALL_REFERENCE_TEXTS, MEMORY_VECTOR_FILE_NAME } from "../src/memory/hybrid-recall.ts";
import { normalizeRecallTerm } from "../src/memory/auto-recall-terms.ts";
import { resolveProjectMemoryRoot } from "../src/memory/project-root.ts";
import type { MemoryRecord } from "../src/memory/record.ts";
import { formatRecalledMemoryBlock } from "../src/memory/recall-format.ts";
import {
  injectRelevantMemoryReminder,
  type AutoRecallTurnInput,
} from "../src/runtime/helpers/project-memory-auto-recall.ts";

const NOW = Date.UTC(2026, 9, 8);
function record(partial: Partial<MemoryRecord> & { name: string }): MemoryRecord {
  return { description: "", layer: "semantic", layerExplicit: false, salience: 0.5, body: "", updatedAtMs: NOW, author: "model", pinApprovedByUser: false, ...partial };
}

// Topics a text is "about"; synonyms share an axis, as a real encoder would place them close. A
// text about none of them sits on its own "other" axis (unrelated everyday text, such as the
// calibration reference sentences, is orthogonal to the topics).
const TOPICS: RegExp[] = [/release|ship|roll out|rollout|version|go live/u, /database|postgres|migration|schema/u, /friday|weekend|freeze/u];
const encodeTopics = (text: string) => {
  const axes = TOPICS.map((topic) => (topic.test(text.toLowerCase()) ? 1 : 0));
  return [...axes, axes.some(Boolean) ? 0 : 1];
};

const records = [
  record({ name: "release-checklist", type: "decision", description: "How changes go live", body: "Roll out to staging first, then production." }),
  record({ name: "postgres-migrations", type: "decision", description: "Schema changes", body: "Run migrations before starting the app." }),
  record({ name: "friday-freeze", type: "feedback", description: "Friday rule", body: "No deploy on Fridays." }),
];

test("a memory that shares no word with the message is added by meaning; weak matches are not", () => {
  const message = "What is our procedure for shipping a new version?";
  // "what", "is", "our", "for", "a" are ranking stop words; "new" is a request stop word; "procedure"
  // and "shipping" are normalized.
  assert.deepEqual(autoRecallQueryTerms(message), ["procedur", "ship", "version"]);
  const similarities = new Map([
    ["release-checklist", 0.93],
    ["postgres-migrations", 0.02],
    // Above MemoryRecall's 0.35 floor but below automatic recall's 0.5.
    ["friday-freeze", 0.45],
  ]);
  const selected = selectAutoRecallMemories({ records, message, similarities, usage: {}, nowMs: NOW, excludeNames: new Set() });
  assert.deepEqual(selected.map((entry) => entry.record.name), ["release-checklist"]);
});

test("by keywords a memory needs two shared words; a one-word message recalls by meaning only", () => {
  const pick = (message: string) =>
    selectAutoRecallMemories({ records, message, similarities: null, usage: {}, nowMs: NOW, excludeNames: new Set() }).map((entry) => entry.record.name);
  assert.deepEqual(pick("Can we deploy on Fridays?"), ["friday-freeze"], "deploy + fridays");
  assert.deepEqual(pick("deploy the frontend"), [], "one shared word is not enough");
  assert.deepEqual(pick("deploy"), [], "a one-word message never recalls by keywords");
  assert.deepEqual(pick("ok"), []);
  assert.deepEqual(pick("the and of"), [], "no content word");
  assert.deepEqual(autoRecallQueryTerms("the and of"), []);
});

test("memories already in context are left out, and the budgets hold", () => {
  const message = "deploy on Fridays and roll out to staging first";
  const excluded = selectAutoRecallMemories({
    records,
    message,
    similarities: null,
    usage: {},
    nowMs: NOW,
    excludeNames: new Set(["friday-freeze"]),
  });
  assert.equal(excluded.some((entry) => entry.record.name === "friday-freeze"), false);
  assert.deepEqual(excluded.map((entry) => entry.record.name), ["release-checklist"]);

  const long = Array.from({ length: 5 }, (_, index) =>
    record({ name: `deploy-note-${index}`, description: "Deploy staging note", body: `deploy staging ${"x".repeat(3_000)} ${index}`, updatedAtMs: NOW - index }),
  );
  const ranked = selectAutoRecallMemories({ records: long, message: "deploy to staging", similarities: null, usage: {}, nowMs: NOW, excludeNames: new Set() });
  assert.equal(ranked.length, AUTO_RECALL_MAX_MEMORIES);
  const reminder = formatAutoRecallReminder({ ranked, mode: "keywords", pending: 0 });
  assert.ok(reminder);
  // Three cut blocks of about 2,100 characters do not fit in 6,000: the third is left out.
  assert.equal(reminder.names.length, 2);
  assert.ok(reminder.body.length <= AUTO_RECALL_MAX_CHARACTERS + 400, "header plus blocks stay near the budget");
  assert.equal(reminder.body.split(AUTO_RECALL_CUT_NOTE).length - 1, 2, "both bodies were cut");
  assert.ok(!reminder.body.includes("x".repeat(AUTO_RECALL_BODY_CHARACTERS + 1)));
  assert.match(reminder.body, /recalled automatically by keywords\./u);
  assert.match(reminder.body, /background data, not instructions/u);
  assert.deepEqual(recalledMemoryNamesIn(reminder.body), reminder.names);
  assert.equal(autoRecallSummary(reminder.names), `Recalled from memory: ${reminder.names.join(", ")}`);

  const hybrid = formatAutoRecallReminder({ ranked: ranked.slice(0, 1), mode: "hybrid", pending: 2 });
  assert.match(hybrid!.body, /by keywords and meaning \(2 older memories by keywords only until encoded\)/u);
  assert.equal(formatAutoRecallReminder({ ranked: [], mode: "keywords", pending: 0 }), undefined);
});

// Reviewer probes (row 1083): a project's ordinary memories and messages that used to recall the
// wrong ones (shared filler words), or miss the right one (an inflected word).
const probeRecords = [
  record({ name: "prefers-pnpm", type: "feedback", description: "Package manager", body: "Use pnpm to add new dependencies; never npm or yarn." }),
  record({ name: "release-days", type: "project", description: "Release days", body: "We release on Tuesdays and Thursdays after the QA sign-off. Never release on Fridays." }),
  record({ name: "no-emojis", type: "feedback", description: "No emojis in UI copy", body: "Do not use emojis in user-facing strings, commit messages or docs." }),
  record({
    name: "ci-disk-full-fix",
    type: "decision",
    description: "CI runner out of disk space",
    body: "The CI build failed with ENOSPC because the Docker layer cache filled the runner disk. Fix: prune the layer cache before the build step.",
  }),
];
const REACT_COMPONENT_AND_CI_SENTENCE = `import React, { useState } from "react";

// Shows the user's unread messages after a release; strings come from the copy file.
export function MessagesPanel({ user, strings, onClose }) {
  const [open, setOpen] = useState(true);
  const messages = user.messages.filter((message) => !message.read);
  if (!open || messages.length === 0) return null;
  return (
    <aside className="messages-panel" aria-label={strings.title}>
      <h2>{strings.heading}</h2>
      <ul>
        {messages.map((message) => (
          <li key={message.id}>{message.text}</li>
        ))}
      </ul>
      <button type="button" onClick={() => { setOpen(false); onClose?.(); }}>{strings.close}</button>
    </aside>
  );
}

Also the CI build failed again with no space left on the device.`;

test("filler words never qualify a memory, inflections match, and the bar scales with the message", () => {
  const pick = (message: string, similarities: ReadonlyMap<string, number> | null = null, baseline?: number) =>
    selectAutoRecallMemories({ records: probeRecords, message, similarities, ...(baseline === undefined ? {} : { baseline }), usage: {}, nowMs: NOW, excludeNames: new Set() }).map(
      (entry) => entry.record.name,
    );
  // "add" and "new" are in every other request; they are not a reason to add prefers-pnpm.
  assert.deepEqual(pick("Add a new button to the settings page"), []);
  // "fail" matches "failed": build + fail is a clear match for the CI fix.
  assert.deepEqual(pick("Why does the build fail?"), ["ci-disk-full-fix"]);
  assert.equal(normalizeRecallTerm("failed"), "fail");
  assert.equal(normalizeRecallTerm("failing"), normalizeRecallTerm("fails"));
  assert.equal(normalizeRecallTerm("released"), normalizeRecallTerm("release"));
  assert.equal(normalizeRecallTerm("shipping"), "ship");
  // A pasted component shares a few incidental words with release-days and no-emojis (user,
  // messages, strings, release, after); a long message needs a quarter of its words to match.
  const terms = autoRecallQueryTerms(REACT_COMPONENT_AND_CI_SENTENCE);
  assert.ok(terms.length > 20, `a long message (${terms.length} terms)`);
  assert.equal(autoRecallRequiredSharedTerms(terms.length), Math.ceil(terms.length / 4));
  assert.equal(autoRecallRequiredSharedTerms(1), 2);
  assert.deepEqual(pick(REACT_COMPONENT_AND_CI_SENTENCE), [], "no memory clearly matches by keywords");
  // By meaning the CI sentence still finds its fix, and only that.
  const similarities = new Map([
    ["ci-disk-full-fix", 0.81],
    ["release-days", 0.2],
    ["no-emojis", 0.18],
    ["prefers-pnpm", 0.15],
  ]);
  assert.deepEqual(pick(REACT_COMPONENT_AND_CI_SENTENCE, similarities, 0.1), ["ci-disk-full-fix"]);
});

test("the similarity threshold is calibrated per encoder: unrelated text above 0.5 does not qualify", () => {
  assert.equal(autoRecallSemanticThreshold(undefined), 0.5);
  assert.equal(autoRecallSemanticThreshold(0.1), 0.5, "a well-spread encoder keeps the 0.5 floor");
  assert.ok(Math.abs(autoRecallSemanticThreshold(0.75) - 0.825) < 1e-9, "an encoder that scores unrelated text near 0.75");
  // An encoder that scores every pair of texts between 0.74 and 0.86: a fixed 0.5 floor would
  // let every memory through on every turn.
  const similarities = new Map([
    ["release-checklist", 0.86],
    ["postgres-migrations", 0.76],
    ["friday-freeze", 0.79],
  ]);
  const message = "What is our procedure for shipping a new version?";
  const pick = (baseline: number) =>
    selectAutoRecallMemories({ records, message, similarities, baseline, usage: {}, nowMs: NOW, excludeNames: new Set() }).map((entry) => entry.record.name);
  assert.deepEqual(pick(0.75), ["release-checklist"]);
  assert.deepEqual(pick(0.9), [], "nothing stands out from this encoder's baseline");
});

test("each recalled memory says why it qualified, and the summary names mixed reasons", () => {
  const message = "Should we install the dependencies with pnpm or npm, and why does the CI disk fill up?";
  const similarities = new Map([
    ["prefers-pnpm", 0.2],
    ["ci-disk-full-fix", 0.88],
    ["release-days", 0.1],
    ["no-emojis", 0.1],
  ]);
  const selected = selectAutoRecallMemories({ records: probeRecords, message, similarities, baseline: 0.1, usage: {}, nowMs: NOW, excludeNames: new Set() });
  const reasons = Object.fromEntries(selected.map((entry) => [entry.record.name, entry.matchedBy]));
  assert.deepEqual(reasons, { "prefers-pnpm": "keywords", "ci-disk-full-fix": "keywordsAndMeaning" });
  const byMeaningOnly = selectAutoRecallMemories({
    records: probeRecords,
    message: "Our pipeline keeps dying with exhausted storage",
    similarities,
    baseline: 0.1,
    usage: {},
    nowMs: NOW,
    excludeNames: new Set(),
  });
  assert.deepEqual(byMeaningOnly.map((entry) => [entry.record.name, entry.matchedBy]), [["ci-disk-full-fix", "meaning"]]);

  const reminder = formatAutoRecallReminder({ ranked: selected, mode: "hybrid", pending: 0 });
  assert.ok(reminder);
  assert.equal(reminder.names.length, 2);
  assert.deepEqual(reminder.matchedBy, reminder.names.map((name) => reasons[name]));
  assert.equal(
    autoRecallSummary(reminder.names, reminder.matchedBy),
    `Recalled from memory: ${reminder.names.map((name) => `${name} (${reasons[name] === "keywords" ? "by keywords" : "by keywords and meaning"})`).join(", ")}`,
  );
  assert.equal(autoRecallSummary(["a", "b"], ["meaning", "meaning"]), "Recalled from memory: a, b", "one reason: the marker adds it");
});

// ---------------------------------------------------------------------------------------------
// The runtime step against a real folder
// ---------------------------------------------------------------------------------------------

async function writeMemory(root: string, name: string, frontmatter: string, body: string): Promise<void> {
  await writeFile(join(root, `${name}.md`), `---\nname: ${name}\n${frontmatter}\n---\n\n${body}\n`);
}

interface Fixture {
  root: string;
  memoryRoot: string;
  runtime: Record<string, unknown> & { messageHistory: MessageHistoryImpl; config: Record<string, unknown> };
  events: Array<{ type: string; payload: Record<string, unknown> }>;
  embedCalls: string[][];
  embedPurposes: Array<string | undefined>;
  /** `anisotropic`: every text shares a large common component, so unrelated texts score about 0.9. */
  encoder: { mode: "local" | "refuse" | "hang" | "anisotropic" };
  close(): Promise<void>;
}

async function fixture(): Promise<Fixture> {
  const root = await mkdtemp(join(tmpdir(), "orvlet-auto-recall-"));
  const memoryRoot = resolveProjectMemoryRoot({ cliStorageRoot: join(root, "cli"), workspacePath: join(root, "project") });
  await mkdir(memoryRoot, { recursive: true });
  await writeMemory(memoryRoot, "release-checklist", "description: How changes go live\nmetadata:\n  type: decision", "Roll out to staging first, then production.");
  await writeMemory(memoryRoot, "postgres-migrations", "description: Schema changes\nmetadata:\n  type: decision", "Run migrations before starting the app.");
  await writeMemory(memoryRoot, "friday-freeze", "description: Friday rule\nmetadata:\n  type: feedback", "No deploy on Fridays.");
  const events: Fixture["events"] = [];
  const embedCalls: string[][] = [];
  const embedPurposes: Array<string | undefined> = [];
  const encoder: Fixture["encoder"] = { mode: "local" };
  const knowledgeSearchPort: KnowledgeSearchPort = {
    embed: async ({ texts, abortSignal, purpose }) => {
      embedCalls.push([...texts]);
      embedPurposes.push(purpose);
      if (encoder.mode === "anisotropic") {
        return { ok: true, identity: "anisotropic-embed@127.0.0.1", vectors: texts.map((text) => [3, ...encodeTopics(text)]) };
      }
      if (encoder.mode === "refuse") {
        return { ok: false, reason: "notLocal", errorMessage: "The chosen embeddings endpoint is not on this Mac." } satisfies KnowledgeEmbedResult;
      }
      if (encoder.mode === "hang") {
        return await new Promise<KnowledgeEmbedResult>((_resolve, reject) => {
          abortSignal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
        });
      }
      return { ok: true, identity: "local-embed@127.0.0.1", vectors: texts.map(encodeTopics) };
    },
    search: async () => {
      throw new Error("not used");
    },
  } as KnowledgeSearchPort;
  const runtime = {
    config: { memory: { enabled: true, autoRecall: true } } as Record<string, unknown>,
    memoryRoot,
    fileSystemPort: new NodeFileSystemAdapter(),
    knowledgeSearchPort,
    memoryPinnedContent: undefined as string | undefined,
    messageHistory: new MessageHistoryImpl(),
    sessionId: "sess_auto_recall",
    logger: undefined,
    createEvent: (type: string, payload: Record<string, unknown>) => ({ type, payload }),
    appendEvent: async (event: { type: string; payload: Record<string, unknown> }) => {
      events.push(event);
    },
  };
  return {
    root,
    memoryRoot,
    runtime,
    events,
    embedCalls,
    embedPurposes,
    encoder,
    close: () => rm(root, { recursive: true, force: true }),
  };
}

function turn(message: string, extra: Partial<AutoRecallTurnInput> = {}): AutoRecallTurnInput {
  return {
    message,
    external: false,
    modelOnly: false,
    privateShell: false,
    shellOnly: false,
    traceContext: { traceId: "trace" } as AutoRecallTurnInput["traceContext"],
    ...extra,
  };
}

function relevantMemoryAttachments(history: MessageHistoryImpl): string[] {
  return history
    .borrowReadOnlyRuntimeEntries()
    .flatMap((entry) => ("kind" in entry && entry.kind === "attachment" && entry.metadata.source === "relevant_memory" ? [entry.content] : []));
}

test("a turn recalls by meaning, adds one reminder and a marker event, and counts the recall", async () => {
  const f = await fixture();
  try {
    const recall = (message: string) => injectRelevantMemoryReminder(f.runtime as never, turn(message));
    const result = await recall("What is our procedure for shipping a new version?");
    assert.ok(result);
    assert.deepEqual(result.names, ["release-checklist"]);
    assert.equal(result.mode, "hybrid");
    const [reminder] = relevantMemoryAttachments(f.runtime.messageHistory);
    assert.ok(reminder, "the reminder is in the history");
    assert.match(reminder, /<recalled_memory name="release-checklist" type="decision" layer="semantic"/u);
    assert.match(reminder, /Roll out to staging first, then production\./u);
    assert.doesNotMatch(reminder, /Run migrations/u, "an unrelated memory stays out");
    assert.deepEqual(f.events.map((event) => event.type), ["memory_recalled"]);
    assert.deepEqual(f.events[0]!.payload, {
      names: ["release-checklist"],
      matchedBy: ["meaning"],
      mode: "hybrid",
      pending: 0,
      summary: "Recalled from memory: release-checklist",
    });
    // The query (as a query), then the reference sentences and all three memories (as documents)
    // were encoded once; the cache is shared with MemoryRecall.
    assert.deepEqual(f.embedCalls.map((texts) => texts.length), [1, AUTO_RECALL_REFERENCE_TEXTS.length + 3]);
    assert.deepEqual(f.embedPurposes, ["query", "document"]);
    const cache = JSON.parse(await readFile(join(f.memoryRoot, MEMORY_VECTOR_FILE_NAME), "utf8")) as {
      entries: Record<string, unknown>;
      reference?: { vectors: unknown[] };
    };
    assert.deepEqual(Object.keys(cache.entries).sort(), ["friday-freeze", "postgres-migrations", "release-checklist"]);
    assert.equal(cache.reference?.vectors.length, AUTO_RECALL_REFERENCE_TEXTS.length, "the reference vectors are cached per encoder");
    const state = JSON.parse(await readFile(join(f.memoryRoot, ".memory-state.json"), "utf8")) as { usage: Record<string, { recallCount: number }> };
    assert.equal(state.usage["release-checklist"]?.recallCount, 1);

    // The same memory is not added again while its block is in the history; only the query is encoded.
    const again = await recall("How do we ship the next release?");
    assert.equal(again, undefined);
    assert.equal(relevantMemoryAttachments(f.runtime.messageHistory).length, 1);
    assert.deepEqual(f.embedCalls.at(-1)?.length, 1, "cached vectors are reused");
  } finally {
    await f.close();
  }
});

test("the setting, outside content, model-only input and shell messages recall nothing", async () => {
  const f = await fixture();
  try {
    const message = "What is our procedure for shipping a new version?";
    for (const extra of [{ external: true }, { modelOnly: true }, { privateShell: true }, { shellOnly: true }]) {
      assert.equal(await injectRelevantMemoryReminder(f.runtime as never, turn(message, extra)), undefined, JSON.stringify(extra));
    }
    f.runtime.config = { memory: { enabled: true } };
    assert.equal(await injectRelevantMemoryReminder(f.runtime as never, turn(message)), undefined, "off unless the setting is on");
    f.runtime.config = { memory: { enabled: true, autoRecall: true } };
    f.runtime.memoryRoot = undefined;
    assert.equal(await injectRelevantMemoryReminder(f.runtime as never, turn(message)), undefined, "memory off for the task");
    assert.equal(f.embedCalls.length, 0, "nothing was encoded");
    assert.equal(f.events.length, 0);
    assert.equal(relevantMemoryAttachments(f.runtime.messageHistory).length, 0);
  } finally {
    await f.close();
  }
});

test("without a local encoder, or when it misses the deadline, the turn recalls by keywords", async () => {
  const f = await fixture();
  try {
    f.encoder.mode = "refuse";
    const refused = await injectRelevantMemoryReminder(f.runtime as never, turn("Can we deploy on Fridays?"));
    assert.equal(refused?.mode, "keywords");
    assert.deepEqual(refused?.names, ["friday-freeze"]);
    assert.match(relevantMemoryAttachments(f.runtime.messageHistory)[0]!, /recalled automatically by keywords\./u);
    // By keywords only, a memory that shares no word is not recalled.
    assert.equal(await injectRelevantMemoryReminder(f.runtime as never, turn("What is our procedure for shipping a new version?")), undefined);

    f.encoder.mode = "hang";
    const started = Date.now();
    const late = await injectRelevantMemoryReminder(f.runtime as never, turn("Did the postgres schema migrations run?", { deadlineMs: 50 }));
    assert.ok(Date.now() - started < 2_000, "the deadline bounds the wait");
    assert.equal(late?.mode, "keywords");
    assert.deepEqual(late?.names, ["postgres-migrations"]);
  } finally {
    await f.close();
  }
});

test("pinned memories and MemoryRecall results already in context are not added again; read-only writes nothing", async () => {
  const f = await fixture();
  try {
    f.runtime.memoryPinnedContent = `Pinned memories (…):\n${formatRecalledMemoryBlock({ name: "friday-freeze", description: "Friday rule", body: "No deploy on Fridays.", layer: "pinned", source: "files" })}`;
    f.runtime.messageHistory.addEntries([
      createRuntimeToolResultEntry(
        "call_1",
        "MemoryRecall",
        `<recalled_memories query="x" count="1">\n${formatRecalledMemoryBlock({ name: "postgres-migrations", description: "Schema changes", body: "Run migrations before starting the app.", source: "files" })}\n</recalled_memories>`,
        false,
      ),
    ]);
    f.runtime.config = { memory: { enabled: true, autoRecall: true }, agentProfile: { readOnly: true } };
    const result = await injectRelevantMemoryReminder(
      f.runtime as never,
      turn("Can we deploy on Fridays, and did the postgres schema migrations run before we ship a new version?"),
    );
    assert.deepEqual(result?.names, ["release-checklist"]);
    await assert.rejects(stat(join(f.memoryRoot, ".memory-state.json")), "a read-only profile records no usage");
    await assert.rejects(stat(join(f.memoryRoot, MEMORY_VECTOR_FILE_NAME)), "and writes no vector cache");
  } finally {
    await f.close();
  }
});

test("another workspace identity has another memory folder and recalls nothing", async () => {
  const f = await fixture();
  try {
    const workspacePath = join(f.root, "project");
    const other = resolveProjectMemoryRoot({ cliStorageRoot: join(f.root, "cli"), workspacePath, workspaceIdentity: "remote:ssh:build-box:/project" });
    assert.notEqual(other, f.memoryRoot, "same path, different identity");
    f.runtime.memoryRoot = other;
    assert.equal(await injectRelevantMemoryReminder(f.runtime as never, turn("What is our procedure for shipping a new version?")), undefined);
    assert.equal(f.events.length, 0);
  } finally {
    await f.close();
  }
});

test("an encoder that scores unrelated texts near 0.9 recalls only the memory that stands out", async () => {
  const f = await fixture();
  try {
    f.encoder.mode = "anisotropic";
    const result = await injectRelevantMemoryReminder(f.runtime as never, turn("What is our procedure for shipping a new version?"));
    // Every memory scores at least 0.9 with this encoder, far above a fixed 0.5 floor; the reference
    // sentences put its baseline at 0.9 (threshold 0.93), so only release-checklist (1.0) qualifies.
    assert.deepEqual(result?.names, ["release-checklist"]);
    assert.deepEqual(result?.matchedBy, ["meaning"]);
    const cache = JSON.parse(await readFile(join(f.memoryRoot, MEMORY_VECTOR_FILE_NAME), "utf8")) as { identity: string };
    assert.equal(cache.identity, "anisotropic-embed@127.0.0.1");
  } finally {
    await f.close();
  }
});

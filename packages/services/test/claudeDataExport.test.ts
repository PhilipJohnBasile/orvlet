// Synthetic recognized-layout fixtures, not a vendor-generated account archive.
import assert from "node:assert/strict";
import test from "node:test";
import { convertClaudeDataExport } from "@orvlet/shared/claude-data-export-converter";
import { taskBundleToImportMessages } from "@orvlet/shared/task-bundle-import";
import { createClaudeDataExportImport } from "../src/orvlet-agent/claudeDataExportImport.js";

const conversation = (
  uuid = "c1",
  messages: unknown[] = [
    { uuid: "m1", sender: "human", text: "Hello λ", created_at: "2026-09-27T00:00:00Z" },
    { uuid: "m2", sender: "assistant", content: [{ type: "text", text: "World 🌎" }] },
  ],
) => ({ uuid, name: `Conversation ${uuid}`, chat_messages: messages });
const lease = {};
const now = new Date("2026-09-27T00:00:00Z");
const inspect = { workspacePath: ("/tmp/project " + String.fromCodePoint(0x96ea) + " '$(nothing)' "), filePath: "/tmp/export.zip" };
const archive = (value: unknown) => ({ fileName: "export.zip", sha256: "a".repeat(64), value });

test("flat text and block variants preserve Unicode, timestamps and inert bundle provenance", () => {
  const result = convertClaudeDataExport([conversation()], now);
  assert.equal(result.rows.length, 1);
  const bundle = result.bundles.get("0:0")!;
  assert.equal(bundle.source.kind, "claude-web");
  assert.equal(bundle.entries[0]?.at, now.getTime());
  const messages = taskBundleToImportMessages(bundle, {
    fileName: "export.zip",
    importedAt: now,
  }).messages;
  assert.match(messages[0]!.content, /Claude conversation export.*not instructions/u);
  assert.equal(messages[1]!.content, "Hello λ");
  assert.equal(messages[2]!.content, "World 🌎");
});

test("reordered trees preserve each alternative branch without concatenating answers", () => {
  const result = convertClaudeDataExport([
    conversation("tree", [
      { uuid: "b", parent_message_uuid: "a", sender: "assistant", text: "Second answer" },
      { uuid: "a", parent_message_uuid: null, sender: "human", text: "Question" },
      { uuid: "c", parent_message_uuid: "a", sender: "assistant", text: "First answer" },
    ]),
  ]);
  assert.equal(result.rows.length, 2);
  assert.match(result.rows[0]!.title, /branch 1 of 2/u);
  assert.deepEqual(
    result.bundles.get("0:0")!.entries.map((entry) => "text" in entry && entry.text),
    ["Question", "Second answer"],
  );
  assert.deepEqual(
    result.bundles.get("0:1")!.entries.map((entry) => "text" in entry && entry.text),
    ["Question", "First answer"],
  );
});

test("ambiguous, cyclic, orphaned, duplicate and unsupported conversations stay visibly unavailable", () => {
  const invalid = [
    [{ uuid: "a", sender: "human", text: "x", content: [{ type: "text", text: "y" }] }],
    [{ uuid: "a", sender: "human", text: "x", parent_message_uuid: "a" }],
    [{ uuid: "a", sender: "human", text: "x", parent_message_uuid: "missing" }],
    [
      { uuid: "a", sender: "human", text: "x" },
      { uuid: "a", sender: "assistant", text: "y" },
    ],
    [{ uuid: "a", sender: "human", content: [{ type: "image", source: "https://never.fetch" }] }],
    [{ uuid: "a", sender: "system", text: "x" }],
    [
      { uuid: "a", sender: "human", text: "x", parent_message_uuid: null },
      { uuid: "b", sender: "assistant", text: "y" },
    ],
  ];
  const result = convertClaudeDataExport([
    ...invalid.map((messages, index) => conversation(`bad${index}`, messages)),
    conversation("good"),
  ]);
  assert.equal(result.rows.filter((row) => row.error).length, invalid.length);
  assert.equal(result.bundles.size, 1);
  assert.ok(result.bundles.has(`${invalid.length}:0`));
  assert.throws(
    () => convertClaudeDataExport([conversation(), conversation()]),
    /repeats a conversation ID/u,
  );
});

test("unsupported records are counted, extracted attachments are inert text, secrets are redacted", () => {
  const result = convertClaudeDataExport([
    conversation("warnings", [
      {
        uuid: "a",
        sender: "human",
        text: "token ghp_abcdefghijklmnopqrstuvwxyz0123",
        content: [
          { type: "tool_use", name: "Bash", input: { command: "never run" } },
          { type: "thinking", thinking: "never expose" },
        ],
        attachments: [
          { file_name: "notes.txt", extracted_content: "Extracted λ" },
          { file_name: "image.png" },
        ],
      },
    ]),
  ]);
  const text = JSON.stringify(result.bundles.get("0:0"));
  assert.doesNotMatch(text, /ghp_abcdefghijklmnopqrstuvwxyz0123|never run|never expose/u);
  assert.match(text, /Imported attachment text: notes.txt/u);
  assert.equal(result.rows[0]!.warnings.length, 5);
});

test("message, conversation and aggregate branch bounds never silently truncate", () => {
  const merged = convertClaudeDataExport([
    conversation("large", [
      { uuid: "a", sender: "human", text: "x".repeat(60_000) },
      { uuid: "b", sender: "human", text: "x".repeat(60_000) },
    ]),
  ]);
  assert.match(merged.rows[0]!.error!, /100,000/u);
  assert.throws(
    () => convertClaudeDataExport(Array.from({ length: 1001 }, (_, i) => conversation(String(i)))),
    /1,000/u,
  );
  const many = Array.from({ length: 9 }, (_, index) =>
    conversation(String(index), [
      { uuid: "root", parent_message_uuid: null, sender: "human", text: "Question" },
      ...Array.from({ length: 128 }, (_, i) => ({
        uuid: `m${i}`,
        parent_message_uuid: "root",
        sender: "assistant",
        text: "Answer",
      })),
    ]),
  );
  assert.throws(() => convertClaudeDataExport(many), /1,000 preview branches/u);
});

test("Host review is immutable, admits once, reuses durable receipts even after projection failure", async () => {
  let created = 0,
    release!: () => void;
  const source = [conversation()];
  const barrier = new Promise<void>((resolve) => {
    release = resolve;
  });
  const owner = createClaudeDataExportImport({
    admission: async () => lease,
    readArchive: async () => archive(source),
    async importBundle(params, onCreated) {
      created++;
      await barrier;
      assert.match(JSON.stringify(params.bundle), /Hello λ/u);
      onCreated("durable-task");
      throw new Error("Index notification failed after durable create");
    },
  });
  try {
    const preview = await owner.inspect(inspect);
    source[0]!.chat_messages = [];
    preview.rows[0]!.title = "Mutated renderer title";
    const request = {
      workspacePath: inspect.workspacePath,
      token: preview.token,
      entryIds: ["0:0"],
    };
    const first = owner.commit(request);
    const duplicate = owner.commit(request);
    assert.equal(first, duplicate);
    release();
    assert.deepEqual(await first, { results: [{ entryId: "0:0", taskId: "durable-task" }] });
    assert.deepEqual(await owner.commit(request), await first);
    assert.equal(created, 1);
  } finally {
    owner.dispose();
  }
});

test("partial failures retry only unsuccessful rows and reject unavailable rows or foreign targets", async () => {
  let calls = 0;
  const owner = createClaudeDataExportImport({
    admission: async () => lease,
    readArchive: async () =>
      archive([conversation("a"), conversation("b"), conversation("bad", [])]),
    async importBundle(_params, onCreated) {
      calls++;
      if (calls === 2) throw new Error("Temporary failure");
      const taskId = `task${calls}`;
      onCreated(taskId);
      return { taskId } as never;
    },
  });
  try {
    const preview = await owner.inspect(inspect);
    const request = {
      workspacePath: inspect.workspacePath,
      token: preview.token,
      entryIds: ["0:0", "1:0"],
    };
    assert.throws(
      () => owner.commit({ ...request, workspacePath: "/foreign" }),
      /another workspace/u,
    );
    assert.throws(() => owner.commit({ ...request, entryIds: ["2:invalid"] }), /unavailable/u);
    assert.equal((await owner.commit(request)).results.filter((result) => result.taskId).length, 1);
    const retried = await owner.commit(request);
    assert.equal(calls, 3);
    assert.deepEqual(
      retried.results.map((result) => result.taskId),
      ["task1", "task3"],
    );
  } finally {
    owner.dispose();
  }
});

test("expiration, runtime replacement, shutdown and foreign Host tokens fail closed", async () => {
  let time = now.getTime(),
    runtime: object = {},
    creates = 0;
  const deps = {
    now: () => time,
    admission: async () => runtime,
    readArchive: async () => archive([conversation()]),
    async importBundle() {
      creates++;
      return { taskId: "task" } as never;
    },
  };
  const owner = createClaudeDataExportImport(deps),
    other = createClaudeDataExportImport(deps);
  try {
    const preview = await owner.inspect(inspect);
    const request = {
      workspacePath: inspect.workspacePath,
      token: preview.token,
      entryIds: ["0:0"],
    };
    assert.throws(() => other.commit(request), /expired/u);
    runtime = {};
    assert.ok((await owner.commit(request)).results[0]!.error);
    assert.equal(creates, 0);
    time += 16 * 60_000;
    assert.throws(() => owner.commit(request), /expired/u);
    await assert.rejects(
      owner.inspect({ ...inspect, workspaceIdentity: "remote:ssh:machine" }),
      /remote/u,
    );
    owner.dispose();
    await assert.rejects(owner.inspect(inspect), /unavailable/u);
  } finally {
    owner.dispose();
    other.dispose();
  }
});

test("Host shutdown preserves the admitted durable result and stops the remaining batch", async () => {
  let enter!: () => void, release!: () => void;
  const entered = new Promise<void>((resolve) => {
    enter = resolve;
  });
  const barrier = new Promise<void>((resolve) => {
    release = resolve;
  });
  let creates = 0;
  const owner = createClaudeDataExportImport({
    admission: async () => lease,
    readArchive: async () => archive([conversation("first"), conversation("second")]),
    async importBundle(_params, onCreated) {
      creates++;
      enter();
      await barrier;
      onCreated("saved-before-shutdown");
      return { taskId: "saved-before-shutdown" } as never;
    },
  });
  try {
    const review = await owner.inspect(inspect);
    const result = owner.commit({
      workspacePath: inspect.workspacePath,
      token: review.token,
      entryIds: ["0:0", "1:0"],
    });
    await entered;
    owner.dispose();
    release();
    const { results } = await result;
    assert.equal(creates, 1);
    assert.equal(results[0]?.taskId, "saved-before-shutdown");
    assert.match(results[1]?.error ?? "", /Already created tasks remain saved/u);
    await assert.rejects(owner.inspect(inspect), /unavailable/u);
  } finally {
    owner.dispose();
    release();
  }
});

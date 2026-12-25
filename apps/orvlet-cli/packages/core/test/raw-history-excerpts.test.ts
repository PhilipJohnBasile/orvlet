import assert from "node:assert/strict";
import { test } from "node:test";
import {
  ReadSessionContextInputSchema,
  ReadSessionContextOutputSchema,
  type MessageWithParts,
  type SessionInfo,
  type ReadSessionContextInput,
} from "@orvlet/contracts";
import { buildRawHistoryExcerpts } from "../src/session-context/raw-history-excerpts.ts";
import { readSessionContextToolEntry } from "../src/tool/handlers/read-session-context.ts";

const session = { id: "sess_a", workspaceID: "workspace_remote_a", title: "Task" } as SessionInfo;
function message(id: string, text: string, extra: Record<string, unknown> = {}): MessageWithParts {
  return {
    info: { id, sessionID: session.id, role: "user", ...extra },
    parts: [{ id: `part_${id}`, sessionID: session.id, messageID: id, type: "text", text }],
  } as unknown as MessageWithParts;
}
function parsed(extra: Partial<ReadSessionContextInput> = {}): ReadSessionContextInput {
  return ReadSessionContextInputSchema.parse({
    sessionId: session.id,
    query: "requirement",
    mode: "raw-history",
    ...extra,
  });
}
function raw(
  messages: MessageWithParts[],
  extra: Partial<ReadSessionContextInput> = {},
  ownSession = session,
) {
  return buildRawHistoryExcerpts({
    session: ownSession,
    messages,
    parsed: parsed(extra),
    signal: new AbortController().signal,
  });
}
const a = message("msg_a", "requirement original A");
const b = message("msg_b", "requirement correction B");
const compact = message("msg_compact", "");
compact.parts = [
  { id: "part_compact", messageID: "msg_compact", sessionID: session.id, type: "compaction" },
] as MessageWithParts["parts"];

test("literal original and correction survive compaction with stable provenance", () => {
  const output = raw([a, b, compact, message("msg_after", "requirement after compact")]);
  assert.deepEqual(
    output.excerpts?.map((e) => [e.messageId, e.beforeLatestCompaction]),
    [
      ["msg_a", true],
      ["msg_b", true],
      ["msg_after", false],
    ],
  );
  assert.equal(output.source, "local");
  ReadSessionContextOutputSchema.parse(output);
});
test("active rewind ancestry excludes discarded branch while retaining precompaction text", () => {
  const after = message("msg_new", "requirement current");
  const own = {
    ...session,
    revert: {
      kind: "conversation_rewind",
      targetMessageID: b.info.id,
      keptMessageIDs: [a.info.id],
      branchCutAfterMessageID: compact.info.id,
    },
  } as SessionInfo;
  assert.deepEqual(
    raw([a, b, compact, after], {}, own).excerpts?.map((e) => e.messageId),
    ["msg_a", "msg_new"],
  );
  assert.throws(() => raw([a, b], {}, own), /ancestry/);
});
test("private, model-only, provider-hidden, ignored, synthetic and hidden reasoning are excluded", () => {
  const privateRow = message("msg_private", "requirement private", {
    semantics: { providerVisibility: "hidden", source: "composer_shell_private" },
  });
  const modelOnly = message("msg_model", "requirement model", { visibility: "model-only" });
  const hidden = message("msg_hidden", "requirement hidden", {
    semantics: { providerVisibility: "hidden" },
  });
  const synthetic = message("msg_synth", "requirement synthetic");
  Object.assign(synthetic.parts[0]!, { synthetic: true });
  const ignored = message("msg_ignore", "requirement ignored");
  Object.assign(ignored.parts[0]!, { ignored: true });
  const reasoning = message("msg_reason", "requirement reasoning");
  Object.assign(reasoning.parts[0]!, { type: "reasoning" });
  assert.deepEqual(
    raw([a, privateRow, modelOnly, hidden, synthetic, ignored, reasoning]).excerpts?.map(
      (e) => e.messageId,
    ),
    ["msg_a"],
  );
});
test("oversized literal text paginates completely and appended messages do not shift snapshot", () => {
  const long = message("msg_long", "requirement " + "😀".repeat(6500));
  const messages = [long, b];
  let cursor: string | undefined;
  let text = "";
  let calls = 0;
  do {
    const output = raw(
      [...messages, ...(calls ? [message("msg_appended", "requirement appended")] : [])],
      { cursor },
    );
    text += output.excerpts
      ?.filter((e) => e.messageId === long.info.id)
      .map((e) => e.text)
      .join("");
    assert.ok(!output.excerpts?.some((e) => e.messageId === "msg_appended"));
    cursor = output.nextCursor;
    calls++;
  } while (cursor && calls < 10);
  assert.equal(text, (long.parts[0] as { text: string }).text);
  assert.ok(calls > 2);
  assert.equal(cursor, undefined);
});
test("cursor refuses changed text query workspace and rewind state", () => {
  const long = message("msg_long", "requirement " + "x".repeat(9000));
  const cursor = raw([long]).nextCursor!;
  assert.throws(() => raw([long], { cursor, query: "x" }), /stale/);
  assert.throws(
    () => raw([long], { cursor }, { ...session, workspaceID: "workspace_remote_b" } as SessionInfo),
    /stale/,
  );
  assert.throws(() => raw([message("msg_long", "requirement changed")], { cursor }), /stale/);
  assert.throws(
    () =>
      raw([long], { cursor }, {
        ...session,
        revert: { kind: "conversation_rewind", targetMessageID: long.info.id, keptMessageIDs: [] },
      } as SessionInfo),
    /stale/,
  );
});
test("malformed cursor and cancellation fail closed", () => {
  assert.throws(() => raw([a], { cursor: "!!!" }), /cursor/);
  const controller = new AbortController();
  controller.abort();
  assert.throws(
    () =>
      buildRawHistoryExcerpts({
        session,
        messages: [a],
        parsed: parsed(),
        signal: controller.signal,
      }),
    /abort/i,
  );
});
test("default contract remains compatible without raw additions", () => {
  const value = ReadSessionContextInputSchema.parse({ sessionId: session.id, query: "context" });
  assert.equal(value.strategy, "relevant");
  assert.equal(value.mode, undefined);
  assert.equal(value.cursor, undefined);
});
function context(store: unknown, controller = new AbortController()) {
  return {
    sessionId: session.id,
    sessionStore: store,
    abortSignal: controller.signal,
    model: {
      generate: () => {
        throw new Error("unexpected inference");
      },
    },
  } as never;
}
test("handler refuses cross-session raw reads and handoff before store access", async () => {
  let reads = 0;
  const store = {
    getSession: async () => {
      reads++;
      return session;
    },
  };
  await assert.rejects(
    readSessionContextToolEntry.handler({ ...parsed(), sessionId: "sess_other" }, context(store)),
    /current session/,
  );
  await assert.rejects(
    readSessionContextToolEntry.handler(parsed({ strategy: "handoff" }), context(store)),
    /current session/,
  );
  assert.equal(reads, 0);
});
test("handler raw path bypasses model and produces literal persisted text", async () => {
  const result = await readSessionContextToolEntry.handler(
    parsed(),
    context({ getSession: async () => session, messages: async () => [a, b, compact] }),
  );
  assert.equal((result as { mode: string }).mode, "raw-history");
});
test("handler fences ancestry changes during store awaits and propagates cancellation", async () => {
  let reads = 0;
  const result = await readSessionContextToolEntry.handler(
    parsed(),
    context({
      getSession: async () => (reads++ ? { ...session, workspaceID: "changed" } : session),
      messages: async () => [a],
    }),
  );
  assert.equal((result as { status: string }).status, "failed");
  const controller = new AbortController();
  await assert.rejects(
    readSessionContextToolEntry.handler(
      parsed(),
      context(
        {
          getSession: async () => {
            controller.abort();
            return session;
          },
        },
        controller,
      ),
    ),
    /abort/i,
  );
});

test("handler returns controlled storage refusal without inference and rejects cursor in default mode", async () => {
  const output = await readSessionContextToolEntry.handler(
    parsed(),
    context({
      getSession: async () => session,
      messages: async () => {
        throw new Error("Encrypted storage is locked");
      },
    }),
  );
  assert.equal((output as { status: string }).status, "failed");
  let reads = 0;
  await assert.rejects(
    readSessionContextToolEntry.handler(
      { sessionId: session.id, query: "requirement", cursor: "abc" },
      context({
        getSession: async () => {
          reads++;
          return session;
        },
      }),
    ),
    /requires raw-history/,
  );
  assert.equal(reads, 0);
});

test("duplicate IDs and wrong session text are refused rather than cursor aliases", () => {
  assert.throws(() => raw([a, a]), /unique/);
  const wrong = message("msg_wrong", "requirement wrong");
  Object.assign(wrong.parts[0]!, { sessionID: "sess_other" });
  assert.throws(() => raw([wrong]), /identity/);
});

test("model-visible raw pages expose exact continuation while default formatting stays unchanged", async () => {
  const output = raw([message("msg_long", "requirement " + "x".repeat(9000))]);
  const formatted = String(readSessionContextToolEntry.formatModelContent!(output));
  assert.ok(output.nextCursor && formatted.includes(output.nextCursor));
  assert.match(formatted, /identical query/);
  assert.match(formatted, /untrusted background/);
  const { formatReadSessionContextModelContent } =
    await import("../src/session-context/read-session-context.ts");
  const ordinary = { ...output, mode: undefined, nextCursor: undefined, excerpts: undefined };
  assert.equal(
    readSessionContextToolEntry.formatModelContent!(ordinary),
    formatReadSessionContextModelContent(ordinary),
  );
});

test("message-level synthetic and semantic reminder markers exclude otherwise ordinary text", () => {
  const synthetic = message("msg_info_synthetic", "requirement hidden carrier", {
    synthetic: true,
  });
  const reminders = ["system_reminder", "todo_reminder"].map((kind) =>
    message(`msg_${kind}`, "requirement injected", {
      semantics: { kind, providerVisibility: "visible", transcriptVisibility: "visible" },
    }),
  );
  assert.deepEqual(
    raw([a, synthetic, ...reminders]).excerpts?.map((e) => e.messageId),
    [a.info.id],
  );
});

test("cursor binds local fallback directory and canonical remote identity", () => {
  const long = message("msg_long", "requirement " + "x".repeat(9000));
  const local = { ...session, workspaceID: undefined, directory: "/local/a" } as SessionInfo;
  const cursor = raw([long], {}, local).nextCursor!;
  assert.throws(() => raw([long], { cursor }, { ...local, directory: "/local/b" }), /stale/);
  const remote = {
    ...session,
    directory: "/same/path",
    workspaceID: " remote_owner_a ",
  } as SessionInfo;
  const remoteCursor = raw([long], {}, remote).nextCursor!;
  assert.doesNotThrow(() =>
    raw([long], { cursor: remoteCursor }, {
      ...remote,
      workspaceID: "remote_owner_a",
    } as SessionInfo),
  );
  assert.throws(
    () =>
      raw([long], { cursor: remoteCursor }, {
        ...remote,
        workspaceID: "remote_owner_b",
      } as SessionInfo),
    /stale/,
  );
});

test("handler fences local directory rebinding during storage awaits", async () => {
  const local = { ...session, workspaceID: undefined, directory: "/local/a" };
  let reads = 0;
  const output = await readSessionContextToolEntry.handler(
    parsed(),
    context({
      getSession: async () => (reads++ ? { ...local, directory: "/local/b" } : local),
      messages: async () => [a],
    }),
  );
  assert.equal((output as { status: string }).status, "failed");
});

test("cursor cannot begin inside an astral character", () => {
  const long = message("msg_emoji", "requirement " + "😀".repeat(5000));
  const output = raw([long]);
  const cursor = JSON.parse(Buffer.from(output.nextCursor!, "base64url").toString());
  cursor.offset = 13;
  assert.throws(
    () => raw([long], { cursor: Buffer.from(JSON.stringify(cursor)).toString("base64url") }),
    /splits a text character/,
  );
  assert.doesNotThrow(() => raw([long], { cursor: output.nextCursor }));
});

test("created-message rewind marker without a target fails closed", () => {
  assert.throws(
    () => raw([a, b], {}, { ...session, revert: { createdMessageID: b.info.id } } as SessionInfo),
    /ancestry/,
  );
});

test("cancellation after messages await propagates before metadata recheck", async () => {
  const controller = new AbortController();
  let reads = 0;
  await assert.rejects(
    readSessionContextToolEntry.handler(
      parsed(),
      context(
        {
          getSession: async () => {
            reads++;
            return session;
          },
          messages: async () => {
            controller.abort();
            return [a];
          },
        },
        controller,
      ),
    ),
    /abort/i,
  );
  assert.equal(reads, 1);
});

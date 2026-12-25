// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/cli/test/cursor-import-desktop-resume.row1395.test.ts
// specs/imported-agent-chat-sync-v153-row-1395.md, "Selected Cursor refresh at resume": the desktop
// path. The built `orvlet app-server --stdio` (what the desktop Host runs) resumes a task imported
// from a selected Cursor conversation in an isolated home with a synthetic Cursor database: new
// source entries arrive once (a second resume adds nothing), and an edited earlier source entry is
// refused with the saved task preserved. Cursor's database is never written by Orvlet.
import assert from "node:assert/strict";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { openStartupSqliteSessionStore } from "../../adapters/src/storage/session-store/sqlite-session-store.ts";
import { importOrvletTaskBundle } from "../../bootstrap/src/cli-task-store.ts";
import { readCursorConversation, resolveCursorChatDatabasePath } from "../src/cursor-chat-database.v153-row-1395.ts";
import { CLI_BUNDLE, createIsolatedHome } from "./headless-harness.ts";

const skip = existsSync(CLI_BUNDLE) ? false : "needs the built CLI";

type Message = { id?: number; method?: string; result?: unknown; error?: { message?: string } };

function startAgent(cwd: string, env: NodeJS.ProcessEnv) {
  const child: ChildProcessWithoutNullStreams = spawn(process.execPath, [CLI_BUNDLE, "app-server", "--stdio"], { cwd, env, stdio: ["pipe", "pipe", "pipe"] });
  const waiting = new Map<number, (message: Message) => void>();
  const frames: Array<Record<string, unknown>> = [];
  let buffer = "";
  let next = 1;
  child.stdout.on("data", (chunk: Buffer) => {
    buffer += chunk.toString("utf8");
    let index: number;
    while ((index = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      if (!line.startsWith("{")) continue;
      const message = JSON.parse(line) as Message & { params?: Record<string, unknown> };
      if (message.method === "v4/conversation/frame") {
        frames.push(message.params ?? {});
        continue;
      }
      // Requests from the agent to its Host: answered empty, like a Host without those features.
      if (typeof message.method === "string" && message.id !== undefined) {
        child.stdin.write(`${JSON.stringify({ id: message.id, result: message.method === "session/requestRuntimePreferences" ? { nativeSearchEnhancementsEnabled: false } : {} })}\n`);
        continue;
      }
      if (message.id !== undefined && !message.method) {
        waiting.get(message.id)?.(message);
        waiting.delete(message.id);
      }
    }
  });
  child.stderr.resume();
  return {
    /** The latest snapshot of a conversation topic from its frames. */
    snapshot(sessionId: string): Record<string, unknown> | undefined {
      let value: Record<string, unknown> | undefined;
      for (const wire of frames) {
        if (wire.topic !== `conversation/${sessionId}`) continue;
        const payload = (wire as { frame?: { payload?: { kind?: string; snapshot?: Record<string, unknown> } } }).frame?.payload;
        if (payload?.kind === "snapshot" && payload.snapshot) value = payload.snapshot;
      }
      return value;
    },
    call(method: string, params: unknown, timeoutMs = 60_000): Promise<Message> {
      const id = next++;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`${method} timed out`)), timeoutMs);
        waiting.set(id, (message) => {
          clearTimeout(timer);
          resolve(message);
        });
        child.stdin.write(`${JSON.stringify({ id, method, params })}\n`);
      });
    },
    async stop() {
      child.stdin.end();
      const exited = new Promise((done) => child.once("exit", done));
      const timer = setTimeout(() => child.kill("SIGKILL"), 10_000);
      await exited;
      clearTimeout(timer);
    },
  };
}

function texts(snapshot: unknown): string[] {
  const messages = (snapshot as { messages?: Array<{ parts?: Array<{ type?: string; text?: string }> }> }).messages ?? [];
  return messages.flatMap((message) => (message.parts ?? []).filter((part) => part.type === "text").map((part) => part.text ?? ""));
}

test("desktop resume refreshes the selected Cursor conversation once, and refuses an edited history", { skip, timeout: 240_000 }, async () => {
  // No model is contacted: resume only reads stored history.
  const home = await createIsolatedHome(9);
  const cursorPath = resolveCursorChatDatabasePath(home.home)!;
  await mkdir(dirname(cursorPath), { recursive: true });
  const cursor = new DatabaseSync(cursorPath);
  try {
    cursor.exec("create table cursorDiskKV (key text primary key, value text not null)");
    const write = (lines: string[]) =>
      cursor.prepare("insert or replace into cursorDiskKV values (?, ?)").run(
        "composerData:selected",
        JSON.stringify({ composerId: "selected", name: "Selected", conversation: lines.map((text, i) => ({ type: i % 2 === 0 ? 1 : 2, text })) }),
      );
    write(["source user", "source answer"]);
    const read = await readCursorConversation("selected", { homeDirectory: home.home });
    assert.ok(read.ok);
    const env = { ...home.env, ORVLET_LOCAL_RUNTIME_DETECTION: "off" };
    const created = await importOrvletTaskBundle({
      env,
      directory: home.workspace,
      bundle: read.bundle,
      fileName: "Cursor conversation selected",
      cursorSource: { composerId: "selected", owner: home.home },
    } as never);
    const sessionId = (created as { sessionId: string }).sessionId;

    // The user continues in Cursor.
    write(["source user", "source answer", "new source question", "new source answer"]);
    const first = startAgent(home.workspace, env);
    let resumed: Message;
    try {
      resumed = await first.call("session/resume", { sessionId });
    } finally {
      await first.stop();
    }
    assert.equal(resumed.error, undefined, JSON.stringify(resumed.error));
    const afterFirst = texts(resumed.result);
    assert.ok(afterFirst.includes("new source question") && afterFirst.includes("new source answer"), JSON.stringify(afterFirst));
    assert.equal(afterFirst.filter((text) => text === "source user").length, 1);

    // Resumed again with no source change: nothing is added.
    const second = startAgent(home.workspace, env);
    let again: Message;
    try {
      again = await second.call("session/resume", { sessionId });
    } finally {
      await second.stop();
    }
    assert.deepEqual(texts(again.result), afterFirst, "no duplicates");

    // An earlier Cursor entry was edited: refused, the saved task is unchanged, resume still works.
    write(["source user EDITED", "source answer", "new source question", "new source answer", "later"]);
    const third = startAgent(home.workspace, env);
    let edited: Message;
    try {
      edited = await third.call("session/resume", { sessionId });
    } finally {
      await third.stop();
    }
    assert.equal(edited.error, undefined);
    assert.deepEqual(texts(edited.result), afterFirst, "the saved task is preserved");
  } finally {
    cursor.close();
    await home.cleanup();
  }
});

/** Opens the task the way the desktop does: a v4 conversation subscribe of the stored session. */
async function subscribe(agent: ReturnType<typeof startAgent>, sessionId: string): Promise<Record<string, unknown>> {
  const subscribed = await agent.call("v4/conversation/subscribe", {
    topic: `conversation/${sessionId}`,
    connectionId: `test-connection-${randomUUID()}`,
    clientMode: "desktop-continuous",
  });
  assert.equal(subscribed.error, undefined, JSON.stringify(subscribed.error));
  const deadline = Date.now() + 30_000;
  while (!agent.snapshot(sessionId)) {
    if (Date.now() > deadline) throw new Error("no conversation snapshot");
    await new Promise((done) => setTimeout(done, 50));
  }
  return agent.snapshot(sessionId)!;
}

test("desktop v4 subscribe refreshes the import, and a refusal shows the sync-stopped banner state", { skip, timeout: 240_000 }, async () => {
  const home = await createIsolatedHome(9);
  const cursorPath = resolveCursorChatDatabasePath(home.home)!;
  await mkdir(dirname(cursorPath), { recursive: true });
  const cursor = new DatabaseSync(cursorPath);
  const env = { ...home.env, ORVLET_LOCAL_RUNTIME_DETECTION: "off" };
  const storedTexts = async (sessionId: string) => {
    const store = openStartupSqliteSessionStore({ dbPath: env.ORVLET_SESSION_DB_PATH! });
    try {
      const messages = await store.messages({ sessionID: sessionId as never });
      return messages.flatMap((message) => message.parts.filter((part) => part.type === "text").map((part) => (part as { text: string }).text));
    } finally {
      store.close();
    }
  };
  try {
    cursor.exec("create table cursorDiskKV (key text primary key, value text not null)");
    const write = (lines: string[]) =>
      cursor.prepare("insert or replace into cursorDiskKV values (?, ?)").run(
        "composerData:selected",
        JSON.stringify({ composerId: "selected", name: "Selected", conversation: lines.map((text, i) => ({ type: i % 2 === 0 ? 1 : 2, text })) }),
      );
    write(["source user", "source answer"]);
    const read = await readCursorConversation("selected", { homeDirectory: home.home });
    assert.ok(read.ok);
    const created = await importOrvletTaskBundle({
      env,
      directory: home.workspace,
      bundle: read.bundle,
      fileName: "Cursor conversation selected",
      cursorSource: { composerId: "selected", owner: home.home },
    } as never);
    const sessionId = (created as { sessionId: string }).sessionId;

    write(["source user", "source answer", "v4 question", "v4 answer"]);
    const first = startAgent(home.workspace, env);
    let opened: Record<string, unknown>;
    try {
      opened = await subscribe(first, sessionId);
    } finally {
      await first.stop();
    }
    assert.equal(opened.importSync, undefined, "no banner while sync works");
    const afterRefresh = await storedTexts(sessionId);
    assert.ok(afterRefresh.includes("v4 question") && afterRefresh.includes("v4 answer"), JSON.stringify(afterRefresh));

    // The user edits an earlier Cursor message: sync stops, and the desktop is told.
    write(["source user EDITED", "source answer", "v4 question", "v4 answer", "later"]);
    const second = startAgent(home.workspace, env);
    let refused: Record<string, unknown>;
    try {
      refused = await subscribe(second, sessionId);
    } finally {
      await second.stop();
    }
    const banner = refused.importSync as { source: string; message: string } | undefined;
    assert.equal(banner?.source, "cursor");
    assert.match(banner?.message ?? "", /Earlier Cursor history changed/u);
    assert.deepEqual(await storedTexts(sessionId), afterRefresh, "the saved task is preserved");

    // The source is back to a clean extension of what was imported: sync resumes and the banner goes.
    write(["source user", "source answer", "v4 question", "v4 answer", "after fix"]);
    const third = startAgent(home.workspace, env);
    let resumed: Record<string, unknown>;
    try {
      resumed = await subscribe(third, sessionId);
    } finally {
      await third.stop();
    }
    assert.equal(resumed.importSync, undefined);
    assert.ok((await storedTexts(sessionId)).includes("after fix"));
  } finally {
    cursor.close();
    await home.cleanup();
  }
});

// Copyright 2026 The Orvlet contributors
// SPDX-License-Identifier: Apache-2.0
//
// Run with: pnpm exec tsx --test sdk/node/test/session-store-row1656.test.ts (from the repository
// root; needs the built CLI bundle). specs/sdk-session-storage.md (row 1656): an SDK program keeps
// its sessions in its own store; a second client (a new agent process) resumes them from there.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import test, { after, before } from "node:test";
import {
  CLI_BUNDLE,
  cliBundleAvailable,
  createTestHome,
  startFakeModel,
  type FakeModel,
  type TestHome,
} from "../../../tests/support/headlessServer.ts";
import { jsonFileSessionStore, OrvletAcpClient, OrvletAcpError, type OrvletSessionStore } from "../src/index.ts";

const skip = !cliBundleAvailable;
let model: FakeModel;
let home: TestHome;

before(async () => {
  if (skip) return;
  model = await startFakeModel([]);
  home = await createTestHome(model.port, "orvlet-sdk-store-");
});

after(async () => {
  if (skip) return;
  await model?.close();
  await home?.cleanup();
});

/** Whether a session id appears in a SQLite database file or its write-ahead log. */
async function databaseMentions(path: string, sessionId: string): Promise<boolean> {
  for (const file of [path, `${path}-wal`]) {
    if (existsSync(file) && (await readFile(file)).includes(Buffer.from(sessionId))) return true;
  }
  return false;
}

/** Files in Orvlet's data folder named after the session (model input/output records, folders). */
async function sessionSideFiles(sessionId: string): Promise<string[]> {
  const root = join(home.home, ".orvlet");
  return (await readdir(root, { recursive: true })).map(String).filter((name) => name.includes(sessionId));
}

function start(options: Parameters<typeof OrvletAcpClient.start>[0]) {
  return OrvletAcpClient.start({ command: [process.execPath, CLI_BUNDLE], env: home.env, cwd: home.workspace, ...options });
}

test("a two-turn session is saved to the program's own files and resumed by a new agent process", { skip, timeout: 240_000 }, async () => {
  const storeDir = join(home.home, "my-app-sessions");
  const store = jsonFileSessionStore(storeDir);
  const defaultDb = home.env.ORVLET_SESSION_DB_PATH!;
  const saves: string[] = [];
  const counting: OrvletSessionStore = {
    load: (id) => store.load(id),
    save: async (snapshot) => {
      saves.push(snapshot.sessionId);
      await store.save(snapshot);
    },
  };

  const first = await start({ sessionStore: counting });
  let sessionId: string;
  try {
    ({ sessionId } = await first.newSession({ cwd: home.workspace }));
    model.script.push({ text: ["Answer one."] }, { text: ["Answer two."] });
    assert.equal((await first.prompt(sessionId, "Question one")).text, "Answer one.");
    assert.equal((await first.prompt(sessionId, "Question two")).text, "Answer two.");
  } finally {
    await first.close();
  }
  assert.deepEqual(saves, [sessionId, sessionId], "every finished turn is saved");
  const files = await readdir(storeDir);
  assert.deepEqual(files, [`${sessionId}.json`]);
  const saved = JSON.parse(await readFile(join(storeDir, files[0]!), "utf8")) as { messages: unknown[] };
  for (const text of ["Question one", "Answer one.", "Question two", "Answer two."]) {
    assert.ok(JSON.stringify(saved).includes(text), text);
  }
  assert.equal(await databaseMentions(defaultDb, sessionId), false, "Orvlet's data folder has no record of it");
  assert.deepEqual(await sessionSideFiles(sessionId), [], "the agent removed the session's model input/output records on exit");
  const scratch = (await readdir(process.env.TMPDIR ?? "/tmp")).filter((name) => name.startsWith("orvlet-sdk-sessions-"));

  const second = await start({ sessionStore: store });
  try {
    const replayed: string[] = [];
    await second.loadSession(sessionId, home.workspace, (update) => {
      if (update.sessionUpdate === "agent_message_chunk") replayed.push(String((update.content as { text?: unknown }).text ?? ""));
    });
    assert.equal(replayed.join(""), "Answer one.Answer two.");
    model.script.push({ text: ["Answer three."] });
    const before = model.turnRequests.length;
    assert.equal((await second.prompt(sessionId, "Question three")).text, "Answer three.");
    const request = JSON.stringify(model.turnRequests[before]);
    assert.ok(request.includes("Question one") && request.includes("Answer two."), "the resumed turn sees the history");
  } finally {
    await second.close();
  }
  assert.ok(JSON.stringify(await store.load(sessionId)).includes("Answer three."));
  assert.equal(await databaseMentions(defaultDb, sessionId), false);
  assert.deepEqual(await sessionSideFiles(sessionId), []);
  // Each client removed its scratch folder.
  const after = (await readdir(process.env.TMPDIR ?? "/tmp")).filter((name) => name.startsWith("orvlet-sdk-sessions-"));
  assert.ok(after.length <= scratch.length, `scratch folders left: ${after.join(", ")}`);
});

test("an unknown session is not found; a failing adapter rejects the turn's save", { skip, timeout: 120_000 }, async () => {
  const failing: OrvletSessionStore = {
    load: async () => null,
    save: async () => {
      throw new Error("The database is offline.");
    },
  };
  const client = await start({ sessionStore: failing });
  try {
    await assert.rejects(client.resumeSession("sess_unknown-session", home.workspace), (error: unknown) => error instanceof OrvletAcpError && error.code === -32002);
    const { sessionId } = await client.newSession({ cwd: home.workspace });
    model.script.push({ text: ["Saved?"] });
    await assert.rejects(client.prompt(sessionId, "Hello"), /The database is offline\./u);
  } finally {
    await client.close();
  }
});

test("sessionDatabase keeps the agent's SQLite database at the chosen path", { skip, timeout: 120_000 }, async () => {
  await assert.rejects(start({ sessionDatabase: "relative.db" }), /absolute path/u);
  await assert.rejects(start({ sessionDatabase: join(home.home, "x.db"), sessionStore: jsonFileSessionStore(join(home.home, "y")) }), /either/u);
  const path = join(home.home, "embedded", "sessions.db");
  const client = await start({ sessionDatabase: path });
  let sessionId: string;
  try {
    ({ sessionId } = await client.newSession({ cwd: home.workspace }));
    model.script.push({ text: ["Stored here."] });
    await client.prompt(sessionId, "Store this");
  } finally {
    await client.close();
  }
  assert.ok(await databaseMentions(path, sessionId));
  assert.equal(await databaseMentions(home.env.ORVLET_SESSION_DB_PATH!, sessionId), false);
});

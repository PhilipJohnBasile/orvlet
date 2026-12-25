// Copyright 2026 The Orvlet contributors
// SPDX-License-Identifier: Apache-2.0
//
// Real local-model gate of specs/sdk-session-storage.md (row 1656). Opt-in:
//   ORVLET_REAL_MODEL_ENDPOINT=http://127.0.0.1:11434/v1 ORVLET_REAL_MODEL_ID=orvlet-test-llama1b \
//   pnpm exec tsx --test sdk/node/test/session-store-real-model-row1656.test.ts
// (needs the built CLI bundle). A real two-turn session with a real local model is saved through a
// custom adapter in this process, resumed by a new `orvlet acp` process, and Orvlet's own session
// database never records it.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { CLI_BUNDLE, cliBundleAvailable } from "../../../tests/support/headlessServer.ts";
import { createRealModelHome, realModelAvailable, startRecordingProxy, summarize, writeRealReceipt } from "../../../tests/support/realLocalModel.ts";
import { jsonFileSessionStore, OrvletAcpClient, type OrvletSessionStore } from "../src/index.ts";

const MODEL = process.env.ORVLET_REAL_MODEL_ID ?? "orvlet-test-llama1b";
const skip = !cliBundleAvailable || !realModelAvailable;

async function databaseMentions(path: string, sessionId: string): Promise<boolean> {
  for (const file of [path, `${path}-wal`]) {
    if (existsSync(file) && (await readFile(file)).includes(Buffer.from(sessionId))) return true;
  }
  return false;
}

/**
 * Files under Orvlet's data folder that hold the session: any file named after it, any non-log file
 * mentioning its id, and any file (logs included) holding the conversation text.
 */
async function scanDataFolder(root: string, sessionId: string, conversation: string[]) {
  const leaked: string[] = [];
  const logsMentioningId: string[] = [];
  const names = existsSync(root) ? await readdir(root, { recursive: true }) : [];
  for (const name of names.map(String)) {
    if (name.includes(sessionId)) {
      leaked.push(name);
      continue;
    }
    let content: Buffer;
    try {
      content = await readFile(join(root, name));
    } catch {
      continue; // a folder
    }
    if (conversation.some((text) => content.includes(Buffer.from(text)))) leaked.push(name);
    else if (content.includes(Buffer.from(sessionId))) (name.startsWith("cli/log/") ? logsMentioningId : leaked).push(name);
  }
  return { leaked, logsMentioningId };
}

test("a real two-turn local-model session is saved by a custom adapter and resumed in a new process", { skip, timeout: 900_000 }, async () => {
  const proxy = await startRecordingProxy();
  const home = await createRealModelHome(proxy.port, { modelIds: [MODEL], prefix: "orvlet-sdk-store-real-" });
  try {
    const storeDir = join(home.home, "my-app-sessions");
    const files = jsonFileSessionStore(storeDir);
    const saves: string[] = [];
    // The custom adapter: the program's own JSON files, counting every save.
    const adapter: OrvletSessionStore = {
      load: (id) => files.load(id),
      save: async (snapshot) => {
        saves.push(snapshot.sessionId);
        await files.save(snapshot);
      },
    };
    const start = (sessionStore: OrvletSessionStore) =>
      OrvletAcpClient.start({ command: [process.execPath, CLI_BUNDLE], env: home.env, cwd: home.workspace, sessionStore });
    const turns: Array<{ process: string; prompt: string; text: string }> = [];

    const first = await start(adapter);
    let sessionId: string;
    try {
      ({ sessionId } = await first.newSession({ cwd: home.workspace }));
      for (const prompt of [
        "My project codeword is PLUM-42. Reply with one short sentence confirming it. Do not use tools.",
        "What is my project codeword? Answer with the codeword only. Do not use tools.",
      ]) {
        const { text } = await first.prompt(sessionId, prompt);
        turns.push({ process: "first", prompt, text });
      }
    } finally {
      await first.close();
    }
    assert.deepEqual(saves, [sessionId, sessionId], "each finished turn is saved through the adapter");
    assert.match(turns[1]!.text, /PLUM-42/u, "the real model answered the second turn from the first");
    assert.deepEqual(await readdir(storeDir), [`${sessionId}.json`]);
    const defaultDb = home.env.ORVLET_SESSION_DB_PATH!;
    assert.equal(await databaseMentions(defaultDb, sessionId), false, "Orvlet's data folder has no record after the first process");

    const second = await start(adapter);
    const replayed: string[] = [];
    try {
      await second.loadSession(sessionId, home.workspace, (update) => {
        if (update.sessionUpdate === "agent_message_chunk") replayed.push(String((update.content as { text?: unknown }).text ?? ""));
      });
      const prompt = "Repeat my project codeword once more, codeword only. Do not use tools.";
      const before = proxy.exchanges.length;
      const { text } = await second.prompt(sessionId, prompt);
      turns.push({ process: "second", prompt, text });
      const resumedRequest = proxy.exchanges.slice(before).find((exchange) => exchange.offersTools);
      assert.ok(resumedRequest && JSON.stringify(resumedRequest.body).includes("PLUM-42"), "the resumed turn sent the saved history to the model");
      assert.match(text, /PLUM-42/u, "the real model answered from the resumed history");
    } finally {
      await second.close();
    }
    assert.equal(replayed.join(""), turns[0]!.text + turns[1]!.text, "loadSession replayed the saved answers");
    assert.ok(JSON.stringify(await files.load(sessionId)).includes(turns[2]!.text.trim()));
    assert.equal(await databaseMentions(defaultDb, sessionId), false, "Orvlet's data folder has no record after the second process");
    const { leaked, logsMentioningId } = await scanDataFolder(join(home.home, ".orvlet"), sessionId, ["PLUM-42", ...turns.map((turn) => turn.prompt)]);
    assert.deepEqual(leaked, [], "no file in Orvlet's data folder holds the session or its conversation");

    console.log(
      await writeRealReceipt("1656-real-model.json", {
        row: 1656,
        model: MODEL,
        endpoint: "Ollama OpenAI-compatible API on 127.0.0.1 (through a loopback recording proxy)",
        sessionId,
        adapterSaves: saves.length,
        storeFiles: await readdir(storeDir),
        turns,
        replayedOnLoad: replayed.join(""),
        orvletDataFolderMentions: leaked,
        // Diagnostic log lines may name the session id; they carry no conversation text (checked).
        logsMentioningSessionIdOnly: logsMentioningId,
        sessionDbMentionsSession: false,
        exchanges: proxy.exchanges.map(summarize),
      }),
    );
  } finally {
    await proxy.close();
    await home.cleanup();
  }
});

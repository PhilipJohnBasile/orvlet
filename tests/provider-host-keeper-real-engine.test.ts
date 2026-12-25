// Run with: ORVLET_ENGINE_TEST_BINARY=<built orvlet-engine> ORVLET_ENGINE_TEST_MODEL_HOME=<home whose
// Hugging Face cache holds mlx-community/Qwen3-0.6B-4bit> pnpm exec tsx --test tests/provider-host-keeper-real-engine.test.ts
// specs/persistent-provider-hosts.md, "Verification": the real engine kept by the real keeper. Load a
// model and answer, detach (Orvlet quits with the setting on), reattach from the record (a new Main),
// and answer again from the same engine process without loading the model again; End all leaves
// nothing behind. Skipped without a built engine and a local model; never downloads anything.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import {
  endAllProviderHosts,
  reattachProviderHost,
  startProviderHost,
} from "../packages/desktop/src/main/providerHost/providerHostClient.ts";
import { processIsAlive } from "../packages/desktop/src/main/providerHost/providerHostRecord.ts";

const KEEPER_ENTRY = resolve("packages/desktop/src/main/providerHost/providerHostKeeperEntry.ts");
const engineBinary = process.env.ORVLET_ENGINE_TEST_BINARY;
const modelHome = process.env.ORVLET_ENGINE_TEST_MODEL_HOME;
const MODEL = process.env.ORVLET_ENGINE_TEST_MODEL ?? "mlx-community/Qwen3-0.6B-4bit";
const logger = { info: () => {}, warn: () => {} };

async function chat(port: number, token: string, content: string): Promise<{ text: string; model: string }> {
  const response = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({
      model: MODEL,
      messages: [{ role: "user", content }],
      max_tokens: 32,
      temperature: 0,
      chat_template_kwargs: { enable_thinking: false },
    }),
  });
  const body = (await response.json()) as { model?: string; choices?: Array<{ message?: { content?: string } }> };
  assert.equal(response.status, 200, JSON.stringify(body).slice(0, 400));
  return { text: body.choices?.[0]?.message?.content ?? "", model: body.model ?? "" };
}

test(
  "a real engine survives a detach, is reattached and continues answering with its loaded model",
  { skip: engineBinary && modelHome ? false : "set ORVLET_ENGINE_TEST_BINARY and ORVLET_ENGINE_TEST_MODEL_HOME", timeout: 300_000 },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), "orvlet-keeper-real-"));
    const folder = join(root, "run");
    const pids = new Set<number>();
    t.after(async () => {
      await endAllProviderHosts({ folder, logger }).catch(() => 0);
      for (const pid of pids) if (processIsAlive(pid)) process.kill(pid, "SIGKILL");
      await rm(root, { recursive: true, force: true });
    });
    const engineToken = randomBytes(32).toString("hex");
    const kept = await startProviderHost({
      command: { file: process.execPath, args: ["--import", "tsx", KEEPER_ENTRY], env: { ...process.env } },
      folder,
      executablePath: engineBinary!,
      engineToken,
      engineOptions: { idleUnloadSeconds: 900, promptReuse: true, home: modelHome! },
      idleMinutes: 10,
      logger,
      startTimeoutMs: 60_000,
    });
    pids.add(kept.pid);
    pids.add(kept.keeperPid);
    await kept.request("load", { model: MODEL });
    const first = await chat(kept.port, kept.accessToken, "Reply with the single word: ready");
    assert.ok(first.text.trim().length > 0, "the loaded model answered");

    // Orvlet quits with "Keep the Orvlet Engine running after Orvlet quits" on.
    await kept.detach();
    assert.equal(processIsAlive(kept.pid), true, "the engine keeps running without Main");
    assert.equal(processIsAlive(kept.keeperPid), true);

    // A new Main starts and reattaches from the record.
    const again = await reattachProviderHost({ folder, logger });
    assert.ok(again, "reattached");
    assert.equal(again.pid, kept.pid, "the same engine process");
    assert.equal(again.port, kept.port);
    const status = (await again.request("status", {})) as { state?: string; loadedModel?: string; model?: string };
    assert.match(JSON.stringify(status), new RegExp(MODEL.split("/").pop()!.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")), "the model is still loaded");
    const second = await chat(again.port, again.accessToken, "Reply with the single word: again");
    assert.ok(second.text.trim().length > 0, "the reattached engine continues a turn");

    // End all from Settings: the attached Main asks its keeper to end (the product path).
    await again.stop();
    const deadline = Date.now() + 30_000;
    while ((processIsAlive(kept.pid) || processIsAlive(kept.keeperPid)) && Date.now() < deadline) {
      await new Promise((done) => setTimeout(done, 100));
    }
    assert.equal(processIsAlive(kept.pid), false, "no engine left behind");
    assert.equal(processIsAlive(kept.keeperPid), false, "no keeper left behind");
  },
);

test(
  "End all from a second Main ends the real engine while another Main is attached",
  { skip: engineBinary && modelHome ? false : "set ORVLET_ENGINE_TEST_BINARY and ORVLET_ENGINE_TEST_MODEL_HOME", timeout: 120_000 },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), "orvlet-keeper-real2-"));
    const folder = join(root, "run");
    const pids = new Set<number>();
    t.after(async () => {
      for (const pid of pids) if (processIsAlive(pid)) process.kill(pid, "SIGKILL");
      await rm(root, { recursive: true, force: true });
    });
    const kept = await startProviderHost({
      command: { file: process.execPath, args: ["--import", "tsx", KEEPER_ENTRY], env: { ...process.env } },
      folder,
      executablePath: engineBinary!,
      engineToken: randomBytes(32).toString("hex"),
      engineOptions: { idleUnloadSeconds: 900, promptReuse: true, home: modelHome! },
      idleMinutes: 10,
      logger,
      startTimeoutMs: 60_000,
    });
    pids.add(kept.pid);
    pids.add(kept.keeperPid);
    // `kept` stays attached; a second Main ends everything.
    assert.equal(await endAllProviderHosts({ folder, logger }), 1);
    const deadline = Date.now() + 15_000;
    while ((processIsAlive(kept.pid) || processIsAlive(kept.keeperPid)) && Date.now() < deadline) {
      await new Promise((done) => setTimeout(done, 100));
    }
    assert.equal(processIsAlive(kept.pid), false, "no engine left behind");
    assert.equal(processIsAlive(kept.keeperPid), false, "no keeper left behind");
  },
);
